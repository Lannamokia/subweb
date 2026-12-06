//! Transcoder hardware status, real encoder probing and persisted settings.

use std::str::FromStr;

use axum::Json;
use axum::extract::State;
use axum::http::HeaderMap;
use serde::Deserialize;

use crate::auth::{CurrentUser, require_csrf};
use crate::config::TranscoderBackend;
use crate::error::AppError;
use crate::hardware::{self, HardwareStatus};
use crate::models::QsvLowPower;
use crate::state::AppState;

/// Return hardware probe/settings status for any authenticated user.
///
/// # Errors
///
/// Returns an error when the database query fails.
pub(crate) async fn status(
    State(state): State<AppState>,
    _user: CurrentUser,
) -> Result<Json<HardwareStatus>, AppError> {
    Ok(Json(hardware::status(&state).await?))
}

/// Run a real one-frame encode probe for every backend (administrator).
///
/// # Errors
///
/// Returns forbidden for non-administrators and database errors.
pub(crate) async fn probe(
    State(state): State<AppState>,
    user: CurrentUser,
    headers: HeaderMap,
) -> Result<Json<HardwareStatus>, AppError> {
    require_csrf(&headers, &user)?;
    if !user.is_admin {
        return Err(AppError::Forbidden(
            "administrator access required".to_owned(),
        ));
    }
    Ok(Json(hardware::probe_all(&state).await?))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct HardwareSettingsInput {
    backend: String,
    qsv_low_power: String,
}

/// Save the runtime transcoder backend and QSV low-power policy (administrator).
///
/// # Errors
///
/// Returns forbidden for non-admins and invalid for unknown enum values.
pub(crate) async fn update_settings(
    State(state): State<AppState>,
    user: CurrentUser,
    headers: HeaderMap,
    Json(body): Json<HardwareSettingsInput>,
) -> Result<Json<HardwareStatus>, AppError> {
    require_csrf(&headers, &user)?;
    if !user.is_admin {
        return Err(AppError::Forbidden(
            "administrator access required".to_owned(),
        ));
    }
    let backend = TranscoderBackend::from_str(body.backend.trim())
        .map_err(|_| AppError::Invalid("backend must be auto|nvenc|qsv|vaapi|cpu".to_owned()))?;
    let qsv_low_power = QsvLowPower::parse(body.qsv_low_power.trim())
        .map_err(|_| AppError::Invalid("qsvLowPower must be auto|on|off".to_owned()))?;
    hardware::save_settings(&state, backend, qsv_low_power).await?;
    Ok(Json(hardware::status(&state).await?))
}
