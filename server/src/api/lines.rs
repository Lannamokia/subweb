//! Subtitle line CRUD, batch mutations and duplicate-empty.

use axum::Json;
use axum::extract::{Path, Query, State};
use axum::http::HeaderMap;
use serde::Deserialize;
use serde_json::{Value, json};

use crate::auth::{CurrentUser, require_csrf};
use crate::error::AppError;
use crate::models::{ApplyRequest, LinePatch, Mutation, Role, SubtitleLine};
use crate::service::operations::{ApplyFailure, apply_and_notify};
use crate::service::{load_lines, load_meta, load_styles, row_to_line};
use crate::state::AppState;

fn operation_id(id: Option<String>) -> String {
    id.filter(|id| !id.trim().is_empty())
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string())
}

fn map_failure(failure: ApplyFailure) -> AppError {
    match failure {
        ApplyFailure::Conflict(conflicts) => AppError::Conflict(format!(
            "row version conflict on {} line(s)",
            conflicts.len()
        )),
        ApplyFailure::App(error) => error,
    }
}

async fn fetch_line(
    state: &AppState,
    project_id: &str,
    line_id: &str,
) -> Result<Option<SubtitleLine>, AppError> {
    let row = crate::db_query!(
        "SELECT id, comment, layer, start_ms, end_ms, style, actor, margin_l, margin_r, \
         margin_v, effect, text, version, updated_by, updated_at \
         FROM subtitle_lines WHERE project_id = ? AND id = ?",
    )
    .bind(project_id)
    .bind(line_id)
    .fetch_optional(&state.db.pool)
    .await?;
    row.as_ref().map(row_to_line).transpose()
}

/// List lines.
///
/// # Errors
///
/// Returns forbidden for non-members.
pub(crate) async fn list(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(project_id): Path<String>,
) -> Result<Json<Vec<SubtitleLine>>, AppError> {
    crate::auth::require_project(&state, &user, &project_id, Role::Viewer).await?;
    Ok(Json(load_lines(&state.db.pool, &project_id).await?))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CreateLineBody {
    after_id: Option<String>,
    line: SubtitleLine,
}

#[derive(Deserialize)]
#[serde(untagged)]
pub(crate) enum CreateBody {
    Wrapped(CreateLineBody),
    Plain(SubtitleLine),
}

/// Create one line.
///
/// # Errors
///
/// Returns validation, permission or database errors.
pub(crate) async fn create(
    State(state): State<AppState>,
    user: CurrentUser,
    headers: HeaderMap,
    Path(project_id): Path<String>,
    Json(body): Json<CreateBody>,
) -> Result<Json<Value>, AppError> {
    require_csrf(&headers, &user)?;
    crate::auth::require_project(&state, &user, &project_id, Role::Editor).await?;
    let (after_id, mut line) = match body {
        CreateBody::Wrapped(body) => (body.after_id, body.line),
        CreateBody::Plain(line) => (None, line),
    };
    if line.id.trim().is_empty() {
        line.id = uuid::Uuid::new_v4().to_string();
    }
    line.version = 1;
    let request = ApplyRequest {
        operation_id: operation_id(None),
        client_id: None,
        base_revision: None,
        mutations: vec![Mutation::InsertLines {
            after_id,
            lines: vec![line.clone()],
        }],
        meta: None,
        strict_versions: false,
        expected_versions: std::collections::BTreeMap::new(),
    };
    let applied = apply_and_notify(&state, &user, &project_id, request)
        .await
        .map_err(map_failure)?;
    let stored = fetch_line(&state, &project_id, &line.id)
        .await?
        .ok_or_else(|| AppError::Internal("line was not inserted".to_owned()))?;
    Ok(Json(json!({
        "ok": true,
        "revision": applied.revision,
        "line": stored,
    })))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UpdateBody {
    base_version: i64,
    patch: LinePatch,
}

/// Patch one line with optimistic concurrency.
///
/// # Errors
///
/// Returns conflict when `baseVersion` is stale.
pub(crate) async fn update(
    State(state): State<AppState>,
    user: CurrentUser,
    headers: HeaderMap,
    Path((project_id, line_id)): Path<(String, String)>,
    Json(body): Json<UpdateBody>,
) -> Result<Json<Value>, AppError> {
    require_csrf(&headers, &user)?;
    crate::auth::require_project(&state, &user, &project_id, Role::Editor).await?;
    let request = ApplyRequest {
        operation_id: operation_id(None),
        client_id: None,
        base_revision: None,
        mutations: vec![Mutation::UpdateLines {
            updates: vec![crate::models::LineUpdate {
                id: line_id.clone(),
                base_version: body.base_version,
                patch: body.patch,
            }],
        }],
        meta: None,
        strict_versions: false,
        expected_versions: std::collections::BTreeMap::new(),
    };
    let applied = apply_and_notify(&state, &user, &project_id, request)
        .await
        .map_err(map_failure)?;
    Ok(Json(json!({ "ok": true, "revision": applied.revision })))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DeleteQuery {
    base_version: Option<i64>,
}

/// Delete one line.
///
/// # Errors
///
/// Returns conflict when the optional version is stale.
pub(crate) async fn delete(
    State(state): State<AppState>,
    user: CurrentUser,
    headers: HeaderMap,
    Path((project_id, line_id)): Path<(String, String)>,
    Query(query): Query<DeleteQuery>,
) -> Result<Json<Value>, AppError> {
    require_csrf(&headers, &user)?;
    crate::auth::require_project(&state, &user, &project_id, Role::Editor).await?;
    let line = fetch_line(&state, &project_id, &line_id)
        .await?
        .ok_or_else(|| AppError::NotFound("line".to_owned()))?;
    if let Some(base_version) = query.base_version {
        if base_version != line.version {
            return Err(AppError::Conflict("row version conflict".to_owned()));
        }
    }
    let request = ApplyRequest {
        operation_id: operation_id(None),
        client_id: None,
        base_revision: None,
        mutations: vec![Mutation::DeleteLines { lines: vec![line] }],
        meta: None,
        strict_versions: false,
        expected_versions: std::collections::BTreeMap::new(),
    };
    let applied = apply_and_notify(&state, &user, &project_id, request)
        .await
        .map_err(map_failure)?;
    Ok(Json(json!({ "ok": true, "revision": applied.revision })))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BatchBody {
    operation_id: Option<String>,
    mutations: Vec<Mutation>,
}

/// Apply a batch of arbitrary mutations.
///
/// # Errors
///
/// Returns conflicts or validation errors from the operation service.
pub(crate) async fn batch(
    State(state): State<AppState>,
    user: CurrentUser,
    headers: HeaderMap,
    Path(project_id): Path<String>,
    Json(body): Json<BatchBody>,
) -> Result<Json<Value>, AppError> {
    require_csrf(&headers, &user)?;
    let request = ApplyRequest {
        operation_id: operation_id(body.operation_id),
        client_id: None,
        base_revision: None,
        mutations: body.mutations,
        meta: None,
        strict_versions: false,
        expected_versions: std::collections::BTreeMap::new(),
    };
    let applied = apply_and_notify(&state, &user, &project_id, request)
        .await
        .map_err(map_failure)?;
    Ok(Json(json!({ "ok": true, "revision": applied.revision })))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DuplicateBody {
    #[serde(default = "default_role")]
    style_role: String,
}

fn default_role() -> String {
    "chinese".to_owned()
}

/// Duplicate a single line as an empty axis with a default style.
///
/// # Errors
///
/// Returns invalid when the source line or configured style is missing.
pub(crate) async fn duplicate_empty(
    State(state): State<AppState>,
    user: CurrentUser,
    headers: HeaderMap,
    Path((project_id, line_id)): Path<(String, String)>,
    Json(body): Json<DuplicateBody>,
) -> Result<Json<Value>, AppError> {
    require_csrf(&headers, &user)?;
    crate::auth::require_project(&state, &user, &project_id, Role::Editor).await?;
    let source = fetch_line(&state, &project_id, &line_id)
        .await?
        .ok_or_else(|| AppError::NotFound("line".to_owned()))?;
    let meta = load_meta(&state.db.pool, &project_id)
        .await?
        .ok_or_else(|| AppError::NotFound("project".to_owned()))?;
    let styles = load_styles(&state.db.pool, &project_id).await?;
    let style = match body.style_role.as_str() {
        "chinese" => meta.chinese_style,
        "foreign" => meta.foreign_style,
        other => {
            return Err(AppError::Invalid(format!(
                "styleRole must be chinese or foreign, got {other:?}"
            )));
        }
    };
    if !styles.iter().any(|existing| existing.name == style) {
        return Err(AppError::Invalid(format!(
            "configured default style {style:?} does not exist"
        )));
    }
    let new_line = SubtitleLine {
        id: uuid::Uuid::new_v4().to_string(),
        comment: source.comment,
        layer: source.layer,
        start_ms: source.start_ms,
        end_ms: source.end_ms,
        style,
        actor: source.actor,
        margin_l: source.margin_l,
        margin_r: source.margin_r,
        margin_v: source.margin_v,
        effect: source.effect,
        text: String::new(),
        version: 1,
        updated_by: user.display_name.clone(),
        updated_at: crate::auth::now_ms(),
    };
    let request = ApplyRequest {
        operation_id: operation_id(None),
        client_id: None,
        base_revision: None,
        mutations: vec![Mutation::InsertLines {
            after_id: Some(source.id),
            lines: vec![new_line.clone()],
        }],
        meta: None,
        strict_versions: false,
        expected_versions: std::collections::BTreeMap::new(),
    };
    let applied = apply_and_notify(&state, &user, &project_id, request)
        .await
        .map_err(map_failure)?;
    let stored = fetch_line(&state, &project_id, &new_line.id)
        .await?
        .ok_or_else(|| AppError::Internal("duplicate line was not inserted".to_owned()))?;
    Ok(Json(json!({
        "ok": true,
        "revision": applied.revision,
        "line": stored,
    })))
}
