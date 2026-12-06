//! Administrator object-storage settings and per-project backend selection.

use axum::Json;
use axum::extract::{Path, State};
use axum::http::HeaderMap;
use serde::Deserialize;

use crate::auth::{CurrentUser, require_csrf};
use crate::error::AppError;
use crate::models::Role;
use crate::state::AppState;
use crate::storage::{self, ProjectStorageInfo, StorageInput, StoragePublic, StorageTestResult};

fn require_admin(user: &CurrentUser) -> Result<(), AppError> {
    if user.is_admin {
        Ok(())
    } else {
        Err(AppError::Forbidden(
            "administrator access required".to_owned(),
        ))
    }
}

/// Read global storage settings (administrator).
///
/// # Errors
///
/// Returns forbidden for non-admins.
pub(crate) async fn get_settings(
    State(state): State<AppState>,
    user: CurrentUser,
) -> Result<Json<StoragePublic>, AppError> {
    require_admin(&user)?;
    Ok(Json(storage::load_public(&state).await?))
}

/// Save global storage settings (administrator).
///
/// # Errors
///
/// Returns forbidden/validation/database errors.
pub(crate) async fn put_settings(
    State(state): State<AppState>,
    user: CurrentUser,
    headers: HeaderMap,
    Json(input): Json<StorageInput>,
) -> Result<Json<StoragePublic>, AppError> {
    require_csrf(&headers, &user)?;
    require_admin(&user)?;
    Ok(Json(storage::save_settings(&state, input).await?))
}

/// Test stored credentials against the bucket (administrator).
///
/// # Errors
///
/// Returns forbidden for non-admins or invalid when storage is not configured.
pub(crate) async fn test_settings(
    State(state): State<AppState>,
    user: CurrentUser,
    headers: HeaderMap,
) -> Result<Json<StorageTestResult>, AppError> {
    require_csrf(&headers, &user)?;
    require_admin(&user)?;
    Ok(Json(storage::test_connection(&state).await?))
}

/// Global object-storage availability for logged-in users.
///
/// # Errors
///
/// Returns an error when the query fails.
pub(crate) async fn availability(
    State(state): State<AppState>,
    _user: CurrentUser,
) -> Result<Json<serde_json::Value>, AppError> {
    let public = storage::load_public(&state).await?;
    Ok(Json(serde_json::json!({
        "objectStorageAllowed": public.usable(),
    })))
}

/// Read one project's storage selection (viewer+).
///
/// # Errors
///
/// Returns not-found/forbidden for inaccessible projects.
pub(crate) async fn get_project(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(project_id): Path<String>,
) -> Result<Json<ProjectStorageInfo>, AppError> {
    crate::auth::require_project(&state, &user, &project_id, Role::Viewer).await?;
    Ok(Json(storage::project_info(&state, &project_id).await?))
}

#[derive(Debug, Deserialize)]
pub(crate) struct ProjectStorageInput {
    backend: String,
}

/// Change one project's storage backend (owner).
///
/// # Errors
///
/// Returns forbidden for non-owners and conflict when object storage is disabled.
pub(crate) async fn put_project(
    State(state): State<AppState>,
    user: CurrentUser,
    headers: HeaderMap,
    Path(project_id): Path<String>,
    Json(body): Json<ProjectStorageInput>,
) -> Result<Json<ProjectStorageInfo>, AppError> {
    require_csrf(&headers, &user)?;
    crate::service::operations::ensure_manager(&state, &user, &project_id).await?;
    Ok(Json(
        storage::set_project_backend(&state, &project_id, body.backend.trim()).await?,
    ))
}
