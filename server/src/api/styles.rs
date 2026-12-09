//! Style listing, replacement and default-style configuration.

use axum::Json;
use axum::extract::{Path, State};
use axum::http::HeaderMap;
use serde::Deserialize;
use serde_json::{Value, json};

use crate::auth::{CurrentUser, require_csrf};
use crate::error::AppError;
use crate::models::{ApplyRequest, Mutation, Role, Style};
use crate::service::load_styles;
use crate::service::operations::{ApplyFailure, apply_and_notify};
use crate::state::AppState;

fn map_failure(failure: ApplyFailure) -> AppError {
    match failure {
        ApplyFailure::Conflict(conflicts) => AppError::Conflict(format!(
            "row version conflict on {} line(s)",
            conflicts.len()
        )),
        ApplyFailure::App(error) => error,
    }
}

/// List styles.
///
/// # Errors
///
/// Returns forbidden for non-members.
pub(crate) async fn list(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(project_id): Path<String>,
) -> Result<Json<Vec<Style>>, AppError> {
    crate::auth::require_project(&state, &user, &project_id, Role::Viewer).await?;
    Ok(Json(load_styles(&state.db.pool, &project_id).await?))
}

#[derive(Deserialize)]
pub(crate) struct ReplaceBody {
    styles: Vec<Style>,
}

/// Replace the complete style table.
///
/// # Errors
///
/// Returns validation errors for empty or duplicate names.
pub(crate) async fn replace(
    State(state): State<AppState>,
    user: CurrentUser,
    headers: HeaderMap,
    Path(project_id): Path<String>,
    Json(body): Json<ReplaceBody>,
) -> Result<Json<Value>, AppError> {
    require_csrf(&headers, &user)?;
    crate::auth::require_project(&state, &user, &project_id, Role::Editor).await?;
    let request = ApplyRequest {
        operation_id: uuid::Uuid::new_v4().to_string(),
        client_id: None,
        base_revision: None,
        mutations: vec![Mutation::ReplaceStyles {
            styles: body.styles,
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
pub(crate) struct DefaultsBody {
    #[serde(default)]
    chinese: Option<String>,
    #[serde(default)]
    foreign: Option<String>,
}

/// Change the Chinese/foreign default styles.
///
/// # Errors
///
/// Returns invalid when a style does not exist.
pub(crate) async fn defaults(
    State(state): State<AppState>,
    user: CurrentUser,
    headers: HeaderMap,
    Path(project_id): Path<String>,
    Json(body): Json<DefaultsBody>,
) -> Result<Json<Value>, AppError> {
    require_csrf(&headers, &user)?;
    crate::auth::require_project(&state, &user, &project_id, Role::Editor).await?;
    let request = ApplyRequest {
        operation_id: uuid::Uuid::new_v4().to_string(),
        client_id: None,
        base_revision: None,
        mutations: vec![Mutation::SetDefaultStyles {
            chinese: body.chinese,
            foreign: body.foreign,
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
