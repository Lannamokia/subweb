//! Transcoding profile persistence, validation and bandwidth estimates.

use serde::Deserialize;
use sqlx::Row;

use crate::auth::now_ms;
use crate::error::AppError;
use crate::models::{QsvLowPower, TranscodeProfile, TranscodeProfileView, TranscodeRendition};
use crate::state::AppState;

/// Editable profile payload.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProfileInput {
    /// Display name.
    pub name: String,
    /// Description.
    #[serde(default)]
    pub description: String,
    /// Enabled.
    #[serde(default = "default_profile_enabled")]
    pub enabled: bool,
    /// Display order.
    #[serde(default)]
    pub sort_order: i64,
    /// Video renditions.
    pub renditions: Vec<TranscodeRendition>,
    /// Audio bitrate kbps.
    pub audio_kbps: i64,
    /// Audience count for the estimate.
    #[serde(default = "default_audience")]
    pub audience_max: i64,
    /// QSV low-power policy.
    #[serde(default = "default_qsv_low_power")]
    pub qsv_low_power: QsvLowPower,
}

fn default_profile_enabled() -> bool {
    true
}

fn default_audience() -> i64 {
    20
}

fn default_qsv_low_power() -> QsvLowPower {
    QsvLowPower::Auto
}

/// Validate a profile payload.
///
/// # Errors
///
/// Returns an invalid-request error for malformed values.
pub fn validate_input(input: &ProfileInput) -> Result<(), AppError> {
    let name = input.name.trim();
    if name.is_empty() || name.chars().count() > 120 {
        return Err(AppError::Invalid(
            "profile name must contain 1-120 characters".to_owned(),
        ));
    }
    if input.description.chars().count() > 2000 {
        return Err(AppError::Invalid(
            "profile description is too long".to_owned(),
        ));
    }
    if !(0..=1_000_000).contains(&input.sort_order) {
        return Err(AppError::Invalid(
            "sortOrder must be between 0 and 1000000".to_owned(),
        ));
    }
    if !(1..=1000).contains(&input.audience_max) {
        return Err(AppError::Invalid(
            "audienceMax must be between 1 and 1000".to_owned(),
        ));
    }
    if !(32..=512).contains(&input.audio_kbps) {
        return Err(AppError::Invalid(
            "audioKbps must be between 32 and 512".to_owned(),
        ));
    }
    if input.renditions.is_empty() || input.renditions.len() > 8 {
        return Err(AppError::Invalid(
            "profile must contain 1-8 video renditions".to_owned(),
        ));
    }
    let mut heights = std::collections::HashSet::new();
    for rendition in &input.renditions {
        if !(144..=4320).contains(&rendition.height) || rendition.height % 2 != 0 {
            return Err(AppError::Invalid(
                "rendition height must be an even value between 144 and 4320".to_owned(),
            ));
        }
        if !heights.insert(rendition.height) {
            return Err(AppError::Invalid(
                "rendition heights must be unique".to_owned(),
            ));
        }
        if !(100..=50_000).contains(&rendition.video_kbps) {
            return Err(AppError::Invalid(
                "videoKbps must be between 100 and 50000".to_owned(),
            ));
        }
        if rendition.maxrate_kbps < rendition.video_kbps
            || rendition.maxrate_kbps > rendition.video_kbps * 3
        {
            return Err(AppError::Invalid(
                "maxrateKbps must be between videoKbps and 3x videoKbps".to_owned(),
            ));
        }
        if rendition.bufsize_kbps < rendition.maxrate_kbps
            || rendition.bufsize_kbps > rendition.maxrate_kbps * 4
        {
            return Err(AppError::Invalid(
                "bufsizeKbps must be between maxrateKbps and 4x maxrateKbps".to_owned(),
            ));
        }
    }
    Ok(())
}

fn row_to_profile(row: &sqlx::any::AnyRow) -> Result<TranscodeProfile, AppError> {
    let renditions = crate::service::text_field(row, "renditions")?;
    let renditions: Vec<TranscodeRendition> = serde_json::from_str(&renditions)
        .map_err(|err| AppError::internal(format!("invalid renditions JSON: {err}")))?;
    let policy = crate::service::text_field(row, "qsv_low_power")?;
    Ok(TranscodeProfile {
        id: row.try_get("id")?,
        name: crate::service::text_field(row, "name")?,
        description: crate::service::opt_text_field(row, "description")?.unwrap_or_default(),
        enabled: row.try_get::<i64, _>("enabled")? != 0,
        sort_order: row.try_get("sort_order")?,
        renditions,
        audio_kbps: row.try_get("audio_kbps")?,
        audience_max: row.try_get("audience_max")?,
        qsv_low_power: QsvLowPower::parse(&policy).map_err(AppError::Internal)?,
        is_builtin: row.try_get::<i64, _>("is_builtin")? != 0,
        created_at: row.try_get("created_at")?,
        updated_at: row.try_get("updated_at")?,
    })
}

/// Attach a computed bandwidth estimate.
#[must_use]
pub fn view(profile: TranscodeProfile) -> TranscodeProfileView {
    let bandwidth = profile.bandwidth();
    TranscodeProfileView { profile, bandwidth }
}

/// List profiles ordered for settings/selection.
///
/// # Errors
///
/// Returns an error when the query or JSON decode fails.
pub async fn list(
    state: &AppState,
    include_disabled: bool,
) -> Result<Vec<TranscodeProfileView>, AppError> {
    let rows = if include_disabled {
        crate::db_query!(
            "SELECT id, name, description, enabled, sort_order, renditions, audio_kbps, \
             audience_max, qsv_low_power, is_builtin, created_at, updated_at \
             FROM transcode_profiles ORDER BY sort_order ASC, name ASC",
        )
        .fetch_all(&state.db.pool)
        .await?
    } else {
        crate::db_query!(
            "SELECT id, name, description, enabled, sort_order, renditions, audio_kbps, \
             audience_max, qsv_low_power, is_builtin, created_at, updated_at \
             FROM transcode_profiles WHERE enabled = 1 ORDER BY sort_order ASC, name ASC",
        )
        .fetch_all(&state.db.pool)
        .await?
    };
    rows.iter()
        .map(|row| row_to_profile(row).map(view))
        .collect()
}

/// Load one profile.
///
/// # Errors
///
/// Returns not-found for unknown ids.
pub async fn get(state: &AppState, profile_id: &str) -> Result<TranscodeProfile, AppError> {
    let row = crate::db_query!(
        "SELECT id, name, description, enabled, sort_order, renditions, audio_kbps, \
         audience_max, qsv_low_power, is_builtin, created_at, updated_at \
         FROM transcode_profiles WHERE id = ?",
    )
    .bind(profile_id)
    .fetch_optional(&state.db.pool)
    .await?
    .ok_or_else(|| AppError::NotFound("transcode profile".to_owned()))?;
    row_to_profile(&row)
}

/// Load a profile for a new media upload. Disabled profiles are rejected.
///
/// # Errors
///
/// Returns not-found for unknown ids and conflict for disabled profiles.
pub async fn get_enabled(state: &AppState, profile_id: &str) -> Result<TranscodeProfile, AppError> {
    let profile = get(state, profile_id).await?;
    if profile.enabled {
        Ok(profile)
    } else {
        Err(AppError::Conflict(
            "selected transcoding profile is disabled".to_owned(),
        ))
    }
}

/// Select the first enabled profile.
///
/// # Errors
///
/// Returns conflict when no profile is enabled.
pub async fn default_enabled(state: &AppState) -> Result<TranscodeProfile, AppError> {
    let row = crate::db_query!(
        "SELECT id, name, description, enabled, sort_order, renditions, audio_kbps, \
         audience_max, qsv_low_power, is_builtin, created_at, updated_at \
         FROM transcode_profiles WHERE enabled = 1 ORDER BY sort_order ASC, name ASC LIMIT 1",
    )
    .fetch_optional(&state.db.pool)
    .await?
    .ok_or_else(|| AppError::Conflict("no enabled transcoding profile is configured".to_owned()))?;
    row_to_profile(&row)
}

/// Create a custom profile.
///
/// # Errors
///
/// Returns conflict for duplicate names and invalid for bad fields.
pub async fn create(state: &AppState, input: &ProfileInput) -> Result<TranscodeProfile, AppError> {
    validate_input(input)?;
    let id = uuid::Uuid::new_v4().to_string();
    let now = now_ms();
    let renditions = serde_json::to_string(&input.renditions)
        .map_err(|err| AppError::internal(format!("renditions JSON: {err}")))?;
    crate::db_query!(
        "INSERT INTO transcode_profiles (id, name, description, enabled, sort_order, renditions, \
         audio_kbps, audience_max, qsv_low_power, is_builtin, created_at, updated_at) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)",
    )
    .bind(&id)
    .bind(input.name.trim())
    .bind(input.description.trim())
    .bind(i64::from(i32::from(input.enabled)))
    .bind(input.sort_order)
    .bind(renditions)
    .bind(input.audio_kbps)
    .bind(input.audience_max)
    .bind(input.qsv_low_power.as_str())
    .bind(now)
    .bind(now)
    .execute(&state.db.pool)
    .await
    .map_err(|err| {
        if is_unique_violation(&err) {
            AppError::Conflict("a profile with this name already exists".to_owned())
        } else {
            AppError::from(err)
        }
    })?;
    get(state, &id).await
}

/// Update an existing profile.
///
/// # Errors
///
/// Returns conflict for duplicate names/disabled default and invalid fields.
pub async fn update(
    state: &AppState,
    profile_id: &str,
    input: &ProfileInput,
) -> Result<TranscodeProfile, AppError> {
    validate_input(input)?;
    let existing = get(state, profile_id).await?;
    let renditions = serde_json::to_string(&input.renditions)
        .map_err(|err| AppError::internal(format!("renditions JSON: {err}")))?;
    crate::db_query!(
        "UPDATE transcode_profiles SET name = ?, description = ?, enabled = ?, sort_order = ?, \
         renditions = ?, audio_kbps = ?, audience_max = ?, qsv_low_power = ?, updated_at = ? \
         WHERE id = ?",
    )
    .bind(input.name.trim())
    .bind(input.description.trim())
    .bind(i64::from(i32::from(input.enabled)))
    .bind(input.sort_order)
    .bind(renditions)
    .bind(input.audio_kbps)
    .bind(input.audience_max)
    .bind(input.qsv_low_power.as_str())
    .bind(now_ms())
    .bind(profile_id)
    .execute(&state.db.pool)
    .await
    .map_err(|err| {
        if is_unique_violation(&err) {
            AppError::Conflict("a profile with this name already exists".to_owned())
        } else {
            AppError::from(err)
        }
    })?;
    if existing.is_builtin && !input.enabled {
        let enabled: i64 =
            crate::db_query_scalar!("SELECT COUNT(*) FROM transcode_profiles WHERE enabled = 1",)
                .fetch_one(&state.db.pool)
                .await?;
        if enabled == 0 {
            // Re-enable this profile rather than leaving no selectable profile.
            crate::db_query!(
                "UPDATE transcode_profiles SET enabled = 1, updated_at = ? WHERE id = ?",
            )
            .bind(now_ms())
            .bind(profile_id)
            .execute(&state.db.pool)
            .await?;
            return Err(AppError::Conflict(
                "at least one transcoding profile must remain enabled".to_owned(),
            ));
        }
    }
    get(state, profile_id).await
}

/// Delete a custom profile. Built-in profiles can only be disabled.
///
/// # Errors
///
/// Returns forbidden for built-in profiles.
pub async fn delete(state: &AppState, profile_id: &str) -> Result<(), AppError> {
    let profile = get(state, profile_id).await?;
    if profile.is_builtin {
        return Err(AppError::Forbidden(
            "built-in profiles can be disabled but not deleted".to_owned(),
        ));
    }
    if profile.enabled {
        let enabled: i64 =
            crate::db_query_scalar!("SELECT COUNT(*) FROM transcode_profiles WHERE enabled = 1",)
                .fetch_one(&state.db.pool)
                .await?;
        if enabled <= 1 {
            return Err(AppError::Conflict(
                "at least one transcoding profile must remain enabled".to_owned(),
            ));
        }
    }
    crate::db_query!("DELETE FROM transcode_profiles WHERE id = ?")
        .bind(profile_id)
        .execute(&state.db.pool)
        .await?;
    Ok(())
}

/// Serialize a profile snapshot for a media asset/job.
///
/// # Errors
///
/// Returns an internal error when JSON encoding fails.
pub fn snapshot(profile: &TranscodeProfile) -> Result<String, AppError> {
    serde_json::to_string(profile)
        .map_err(|err| AppError::internal(format!("profile snapshot JSON: {err}")))
}

/// Parse a stored profile snapshot.
///
/// # Errors
///
/// Returns an internal error for malformed snapshots.
pub fn parse_snapshot(raw: &str) -> Result<Option<TranscodeProfile>, AppError> {
    if raw.trim().is_empty() || raw.trim() == "{}" {
        return Ok(None);
    }
    serde_json::from_str(raw)
        .map(Some)
        .map_err(|err| AppError::internal(format!("invalid profile snapshot JSON: {err}")))
}

fn is_unique_violation(error: &sqlx::Error) -> bool {
    error
        .as_database_error()
        .and_then(sqlx::error::DatabaseError::code)
        .is_some_and(|code| {
            let code = code.as_ref();
            code == "2067" || code == "1555" || code == "23505" || code == "1062"
        })
}
