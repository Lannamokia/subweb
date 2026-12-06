//! Project, import, membership and snapshot endpoints.

use axum::Json;
use axum::body::Bytes;
use axum::extract::{Extension, FromRequest, Multipart, Path, Request, State};
use axum::http::{HeaderMap, HeaderValue, header};
use axum::response::{IntoResponse, Response};
use serde::Deserialize;

use crate::ass::export_ass;
use crate::audit::ClientInfo;
use crate::auth::{CurrentUser, require_csrf};
use crate::error::AppError;
use crate::models::{MemberEntry, ProjectSnapshot, ProjectSummary, Role};
use crate::service::{load_preamble, load_snapshot, projects};
use crate::state::AppState;

/// List visible projects.
///
/// # Errors
///
/// Returns an error when the query fails.
pub(crate) async fn list(
    State(state): State<AppState>,
    user: CurrentUser,
) -> Result<Json<Vec<ProjectSummary>>, AppError> {
    Ok(Json(projects::list_projects(&state, &user).await?))
}

/// Read the current project cover.
pub(crate) async fn cover(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(project_id): Path<String>,
) -> Result<Response, AppError> {
    crate::auth::require_project(&state, &user, &project_id, Role::Viewer).await?;
    let bytes = crate::service::covers::read(&state, &project_id).await?;
    let mut response = Response::new(axum::body::Body::from(bytes));
    let headers = response.headers_mut();
    headers.insert(header::CONTENT_TYPE, HeaderValue::from_static("image/jpeg"));
    headers.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, max-age=31536000, immutable"),
    );
    Ok(response)
}

/// Replace a project cover with a normalized frontend-cropped image.
pub(crate) async fn set_cover(
    State(state): State<AppState>,
    user: CurrentUser,
    headers: HeaderMap,
    Extension(client): Extension<ClientInfo>,
    Path(project_id): Path<String>,
    body: Bytes,
) -> Result<Json<serde_json::Value>, AppError> {
    require_csrf(&headers, &user)?;
    crate::auth::require_project(&state, &user, &project_id, Role::Owner).await?;
    let cover_version = crate::service::covers::save(&state, &project_id, body.to_vec()).await?;
    crate::audit::record(
        &state,
        &user,
        &project_id,
        &client,
        "project.cover",
        "project",
        &project_id,
        "ok",
        serde_json::json!({ "coverVersion": cover_version }),
    )
    .await;
    Ok(Json(serde_json::json!({ "coverVersion": cover_version })))
}

/// Create a project from an ASS draft.
///
/// # Errors
///
/// Returns validation errors, CSRF failures or database errors.
pub(crate) async fn create(
    State(state): State<AppState>,
    user: CurrentUser,
    headers: HeaderMap,
    Json(body): Json<projects::CreateProjectRequest>,
) -> Result<Json<projects::CreatedProject>, AppError> {
    require_csrf(&headers, &user)?;
    Ok(Json(projects::create_project(&state, &user, &body).await?))
}

#[derive(Deserialize)]
pub(crate) struct PreviewJson {
    #[serde(default)]
    name: String,
    ass: String,
}

fn multipart_name(field: Option<&str>) -> String {
    field
        .filter(|name| !name.trim().is_empty())
        .map_or_else(|| "新项目".to_owned(), str::to_owned)
}

/// Parse an ASS upload either as multipart or JSON.
///
/// # Errors
///
/// Returns invalid-request errors for malformed bodies.
pub(crate) async fn import_preview(
    State(state): State<AppState>,
    user: CurrentUser,
    headers: HeaderMap,
    request: Request,
) -> Result<Json<projects::ImportPreview>, AppError> {
    require_csrf(&headers, &user)?;
    let content_type = headers
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default()
        .to_owned();
    let (name, ass_text) = if content_type.starts_with("multipart/form-data") {
        let mut multipart = Multipart::from_request(request, &state)
            .await
            .map_err(|err| AppError::Invalid(format!("invalid multipart body: {err}")))?;
        let mut name = String::new();
        let mut ass_text = None;
        while let Some(field) = multipart
            .next_field()
            .await
            .map_err(|err| AppError::Invalid(format!("invalid multipart field: {err}")))?
        {
            let field_name = field.name().unwrap_or_default().to_owned();
            let file_name = field.file_name().map(ToOwned::to_owned);
            if field_name == "name" {
                name = field
                    .text()
                    .await
                    .map_err(|err| AppError::Invalid(format!("invalid name field: {err}")))?;
            } else if field_name == "file" || field_name == "ass" {
                let bytes = field
                    .bytes()
                    .await
                    .map_err(|err| AppError::Invalid(format!("invalid file field: {err}")))?;
                let (text, _encoding) = crate::ass::decode_ass_bytes(&bytes)
                    .map_err(|err| AppError::Invalid(err.to_string()))?;
                ass_text = Some(text);
                if name.trim().is_empty() {
                    if let Some(file_name) = file_name {
                        name = file_name;
                    }
                }
            }
        }
        (
            multipart_name(Some(&name)),
            ass_text.ok_or_else(|| {
                AppError::Invalid("multipart upload must contain a file field".to_owned())
            })?,
        )
    } else {
        let bytes = axum::body::to_bytes(request.into_body(), 64 * 1024 * 1024)
            .await
            .map_err(|err| AppError::Invalid(format!("cannot read body: {err}")))?;
        if content_type.starts_with("application/json") {
            let parsed: PreviewJson = serde_json::from_slice(&bytes)
                .map_err(|err| AppError::Invalid(format!("invalid JSON: {err}")))?;
            (multipart_name(Some(&parsed.name)), parsed.ass)
        } else {
            let text = String::from_utf8(bytes.to_vec())
                .map_err(|_| AppError::Invalid("ASS body must be UTF-8".to_owned()))?;
            (multipart_name(None), text)
        }
    };
    Ok(Json(
        projects::preview_import(&state, &user, &name, &ass_text).await?,
    ))
}

/// Return the full editor snapshot.
///
/// # Errors
///
/// Returns not-found or forbidden for inaccessible projects.
pub(crate) async fn snapshot(
    State(state): State<AppState>,
    user: CurrentUser,
    Extension(client): Extension<ClientInfo>,
    Path(project_id): Path<String>,
) -> Result<Json<ProjectSnapshot>, AppError> {
    crate::auth::require_project(&state, &user, &project_id, Role::Viewer).await?;
    let snapshot = load_snapshot(&state.db.pool, &project_id)
        .await?
        .ok_or_else(|| AppError::NotFound("project".to_owned()))?;
    crate::audit::record(
        &state,
        &user,
        &project_id,
        &client,
        "project.open",
        "project",
        &project_id,
        "ok",
        serde_json::json!({ "revision": snapshot.revision }),
    )
    .await;
    Ok(Json(snapshot))
}

/// Delete a project.
///
/// # Errors
///
/// Returns forbidden unless the caller is an owner or administrator.
pub(crate) async fn delete(
    State(state): State<AppState>,
    user: CurrentUser,
    headers: HeaderMap,
    Path(project_id): Path<String>,
) -> Result<Json<serde_json::Value>, AppError> {
    require_csrf(&headers, &user)?;
    crate::service::operations::ensure_manager(&state, &user, &project_id).await?;
    projects::delete_project(&state, &project_id).await?;
    state.realtime.broadcast(
        &project_id,
        &crate::realtime::ServerMessage::ResyncRequired { revision: 0 },
    );
    Ok(Json(serde_json::json!({ "ok": true })))
}

/// Export the current document as ASS.
///
/// # Errors
///
/// Returns not-found or forbidden for inaccessible projects.
pub(crate) async fn export(
    State(state): State<AppState>,
    user: CurrentUser,
    Extension(client): Extension<ClientInfo>,
    Path(project_id): Path<String>,
) -> Result<Response, AppError> {
    crate::auth::require_project(&state, &user, &project_id, Role::Viewer).await?;
    let Some(meta) = crate::service::load_meta(&state.db.pool, &project_id).await? else {
        return Err(AppError::NotFound("project".to_owned()));
    };
    let styles = crate::service::load_styles(&state.db.pool, &project_id).await?;
    let lines = crate::service::load_lines(&state.db.pool, &project_id).await?;
    let preamble = load_preamble(&state.db.pool, &project_id).await?;
    let text = export_ass(&meta, &styles, &lines, &preamble);
    crate::audit::record(
        &state,
        &user,
        &project_id,
        &client,
        "export.ass",
        "project",
        &project_id,
        "ok",
        serde_json::json!({ "bytes": text.len() }),
    )
    .await;
    let mut response = text.into_response();
    let headers = response.headers_mut();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("text/plain; charset=utf-8"),
    );
    headers.insert(
        header::CONTENT_DISPOSITION,
        HeaderValue::from_static("attachment; filename=\"subweb-export.ass\""),
    );
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    Ok(response)
}

/// List project members.
///
/// # Errors
///
/// Returns forbidden for non-members.
pub(crate) async fn members(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(project_id): Path<String>,
) -> Result<Json<Vec<MemberEntry>>, AppError> {
    crate::auth::require_project(&state, &user, &project_id, Role::Viewer).await?;
    Ok(Json(projects::list_members(&state, &project_id).await?))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AddMemberRequest {
    username: String,
    #[serde(default = "default_editor_role")]
    role: String,
}

fn default_editor_role() -> String {
    "editor".to_owned()
}

#[derive(Deserialize)]
pub(crate) struct RoleRequest {
    role: String,
}

/// Add a member.
///
/// # Errors
///
/// Returns forbidden unless owner and invalid for unknown users or roles.
pub(crate) async fn add_member(
    State(state): State<AppState>,
    user: CurrentUser,
    headers: HeaderMap,
    Extension(client): Extension<ClientInfo>,
    Path(project_id): Path<String>,
    Json(body): Json<AddMemberRequest>,
) -> Result<Json<serde_json::Value>, AppError> {
    require_csrf(&headers, &user)?;
    crate::service::operations::ensure_manager(&state, &user, &project_id).await?;
    let role = Role::parse(&body.role).map_err(AppError::Invalid)?;
    projects::add_member(&state, &project_id, &body.username, role).await?;
    crate::audit::record(
        &state,
        &user,
        &project_id,
        &client,
        "member.add",
        "member",
        body.username.trim(),
        "ok",
        serde_json::json!({ "role": role.as_str() }),
    )
    .await;
    Ok(Json(serde_json::json!({ "ok": true })))
}

/// Change a member role.
///
/// # Errors
///
/// Returns forbidden unless owner.
pub(crate) async fn patch_member(
    State(state): State<AppState>,
    user: CurrentUser,
    headers: HeaderMap,
    Extension(client): Extension<ClientInfo>,
    Path((project_id, target_user_id)): Path<(String, String)>,
    Json(body): Json<RoleRequest>,
) -> Result<Json<serde_json::Value>, AppError> {
    require_csrf(&headers, &user)?;
    crate::service::operations::ensure_manager(&state, &user, &project_id).await?;
    let role = Role::parse(&body.role).map_err(AppError::Invalid)?;
    projects::set_member_role(&state, &project_id, &target_user_id, role).await?;
    crate::audit::record(
        &state,
        &user,
        &project_id,
        &client,
        "member.role",
        "member",
        &target_user_id,
        "ok",
        serde_json::json!({ "role": role.as_str() }),
    )
    .await;
    Ok(Json(serde_json::json!({ "ok": true })))
}

/// Remove a member.
///
/// # Errors
///
/// Returns forbidden unless owner.
pub(crate) async fn remove_member(
    State(state): State<AppState>,
    user: CurrentUser,
    headers: HeaderMap,
    Extension(client): Extension<ClientInfo>,
    Path((project_id, target_user_id)): Path<(String, String)>,
) -> Result<Json<serde_json::Value>, AppError> {
    require_csrf(&headers, &user)?;
    crate::service::operations::ensure_manager(&state, &user, &project_id).await?;
    projects::remove_member(&state, &project_id, &target_user_id).await?;
    crate::audit::record(
        &state,
        &user,
        &project_id,
        &client,
        "member.remove",
        "member",
        &target_user_id,
        "ok",
        serde_json::json!({}),
    )
    .await;
    Ok(Json(serde_json::json!({ "ok": true })))
}

/// List snapshots.
///
/// # Errors
///
/// Returns forbidden for viewers.
pub(crate) async fn snapshots(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(project_id): Path<String>,
) -> Result<Json<Vec<projects::SnapshotInfo>>, AppError> {
    crate::auth::require_project(&state, &user, &project_id, Role::Editor).await?;
    Ok(Json(projects::list_snapshots(&state, &project_id).await?))
}

/// Create a snapshot.
///
/// # Errors
///
/// Returns forbidden for viewers or database errors.
pub(crate) async fn create_snapshot(
    State(state): State<AppState>,
    user: CurrentUser,
    headers: HeaderMap,
    Path(project_id): Path<String>,
) -> Result<Json<projects::SnapshotInfo>, AppError> {
    require_csrf(&headers, &user)?;
    crate::auth::require_project(&state, &user, &project_id, Role::Editor).await?;
    Ok(Json(projects::create_snapshot(&state, &project_id).await?))
}

/// Restore a snapshot as a new revision.
///
/// # Errors
///
/// Returns forbidden unless owner.
pub(crate) async fn restore_snapshot(
    State(state): State<AppState>,
    user: CurrentUser,
    headers: HeaderMap,
    Path((project_id, snapshot_id)): Path<(String, String)>,
) -> Result<Json<serde_json::Value>, AppError> {
    require_csrf(&headers, &user)?;
    crate::service::operations::ensure_manager(&state, &user, &project_id).await?;
    let revision = projects::restore_snapshot(&state, &user, &project_id, &snapshot_id).await?;
    state.realtime.broadcast(
        &project_id,
        &crate::realtime::ServerMessage::ResyncRequired { revision },
    );
    Ok(Json(
        serde_json::json!({ "ok": true, "revision": revision }),
    ))
}
