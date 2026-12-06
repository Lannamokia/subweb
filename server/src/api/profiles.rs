//! Admin-configurable transcoding profiles.

use axum::Json;
use axum::extract::{Path, State};
use axum::http::HeaderMap;
use serde_json::{Value, json};

use crate::auth::{CurrentUser, require_csrf};
use crate::error::AppError;
use crate::models::TranscodeProfileView;
use crate::service::profiles::{self, ProfileInput};
use crate::state::AppState;

/// List transcoding profiles. Disabled profiles are visible only to admins.
///
/// # Errors
///
/// Returns an error when the query fails.
pub(crate) async fn list(
    State(state): State<AppState>,
    user: CurrentUser,
) -> Result<Json<Vec<TranscodeProfileView>>, AppError> {
    Ok(Json(profiles::list(&state, user.is_admin).await?))
}

/// Create a profile (administrator only).
///
/// # Errors
///
/// Returns forbidden, conflict or validation errors.
pub(crate) async fn create(
    State(state): State<AppState>,
    user: CurrentUser,
    headers: HeaderMap,
    Json(input): Json<ProfileInput>,
) -> Result<Json<TranscodeProfileView>, AppError> {
    require_csrf(&headers, &user)?;
    if !user.is_admin {
        return Err(AppError::Forbidden(
            "administrator access required".to_owned(),
        ));
    }
    Ok(Json(profiles::view(
        profiles::create(&state, &input).await?,
    )))
}

/// Update a profile (administrator only).
///
/// # Errors
///
/// Returns forbidden, conflict or validation errors.
pub(crate) async fn update(
    State(state): State<AppState>,
    user: CurrentUser,
    headers: HeaderMap,
    Path(profile_id): Path<String>,
    Json(input): Json<ProfileInput>,
) -> Result<Json<TranscodeProfileView>, AppError> {
    require_csrf(&headers, &user)?;
    if !user.is_admin {
        return Err(AppError::Forbidden(
            "administrator access required".to_owned(),
        ));
    }
    Ok(Json(profiles::view(
        profiles::update(&state, &profile_id, &input).await?,
    )))
}

/// Delete a custom profile (administrator only).
///
/// # Errors
///
/// Returns forbidden for built-in profiles.
pub(crate) async fn delete(
    State(state): State<AppState>,
    user: CurrentUser,
    headers: HeaderMap,
    Path(profile_id): Path<String>,
) -> Result<Json<Value>, AppError> {
    require_csrf(&headers, &user)?;
    if !user.is_admin {
        return Err(AppError::Forbidden(
            "administrator access required".to_owned(),
        ));
    }
    profiles::delete(&state, &profile_id).await?;
    Ok(Json(json!({ "ok": true })))
}
