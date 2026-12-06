//! Database read helpers producing API/domain aggregates.

pub mod covers;
pub mod fonts;
pub mod operations;
pub mod profiles;
pub mod projects;
pub mod watermark;

use std::collections::BTreeMap;

use serde::Serialize;
use sqlx::any::AnyRow;
use sqlx::{AnyPool, Executor, Row};

use crate::error::AppError;
use crate::models::{
    AudioTrackInfo, MediaState, MediaStatus, ProjectMeta, ProjectSnapshot, Speaker, Style,
    SubtitleLine,
};

/// Media asset row used by the worker and media endpoints.
#[derive(Debug, Clone)]
pub struct MediaAsset {
    /// Asset id.
    pub id: String,
    /// Project id.
    pub project_id: String,
    /// Source path (local) or object key (object storage).
    pub path: String,
    /// Storage backend (`local` or `object`).
    pub storage_backend: String,
    /// Object key for object storage.
    pub object_key: String,
    /// Backend snapshot at task creation.
    pub transcoder_backend: String,
    /// Original filename (display only).
    pub original_name: String,
    /// Current state.
    pub state: MediaState,
    /// Progress 0..1.
    pub progress: f64,
    /// Actual backend.
    pub backend: String,
    /// Duration ms.
    pub duration_ms: i64,
    /// Width.
    pub width: i64,
    /// Height.
    pub height: i64,
    /// FPS.
    pub fps: f64,
    /// Audio tracks.
    pub tracks: Vec<AudioTrackInfo>,
    /// Error message.
    pub error: Option<String>,
    /// Selected profile id.
    pub transcode_profile_id: Option<String>,
    /// Selected profile name.
    pub profile_name: String,
    /// Profile snapshot used by the worker.
    pub profile_json: String,
    /// Requested QSV low-power policy.
    pub qsv_low_power: String,
    /// Whether low-power was actually used.
    pub qsv_low_power_used: bool,
    /// Actual rendition names.
    pub renditions: Vec<String>,
    /// Last update time, used as the browser cache version.
    pub updated_at: i64,
}

/// One media version shown in the project's version manager.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaVersion {
    /// Asset id.
    pub asset_id: String,
    /// Original upload filename.
    pub original_name: String,
    /// Upload time.
    pub created_at: i64,
    /// Last processing/update time.
    pub updated_at: i64,
    /// Processing state.
    pub state: MediaState,
    /// Progress 0..1.
    pub progress: f64,
    /// Duration ms.
    pub duration_ms: i64,
    /// Width.
    pub width: i64,
    /// Height.
    pub height: i64,
    /// FPS.
    pub fps: f64,
    /// Transcode profile name.
    pub profile_name: String,
    /// Actual encoder backend.
    pub backend: String,
    /// `local` or `object`.
    pub storage_backend: String,
    /// Whether this version is the project's active media.
    pub active: bool,
    /// Actual rendition names.
    pub renditions: Vec<String>,
    /// Failure message.
    pub error: Option<String>,
    /// Browser cache version.
    pub cache_key: String,
}

/// Convert a database row into a subtitle line.
///
/// # Errors
///
/// Returns an error when a column has an unexpected type.
pub fn row_to_line(row: &AnyRow) -> Result<SubtitleLine, AppError> {
    Ok(SubtitleLine {
        id: row.try_get("id")?,
        comment: row.try_get::<i64, _>("comment")? != 0,
        layer: row.try_get("layer")?,
        start_ms: row.try_get("start_ms")?,
        end_ms: row.try_get("end_ms")?,
        style: row.try_get("style")?,
        actor: row.try_get("actor")?,
        margin_l: row.try_get("margin_l")?,
        margin_r: row.try_get("margin_r")?,
        margin_v: row.try_get("margin_v")?,
        effect: row.try_get("effect")?,
        text: text_field(row, "text")?,
        version: row.try_get("version")?,
        updated_by: row.try_get("updated_by")?,
        updated_at: row.try_get("updated_at")?,
    })
}

/// Load all lines for a project ordered by position.
///
/// # Errors
///
/// Returns an error when the query fails.
pub async fn load_lines<'e, E>(executor: E, project_id: &str) -> Result<Vec<SubtitleLine>, AppError>
where
    E: Executor<'e, Database = sqlx::Any>,
{
    let rows = crate::db_query!(
        "SELECT id, comment, layer, start_ms, end_ms, style, actor, margin_l, margin_r, \
         margin_v, effect, text, version, updated_by, updated_at \
         FROM subtitle_lines WHERE project_id = ? ORDER BY position ASC, id ASC",
    )
    .bind(project_id)
    .fetch_all(executor)
    .await?;
    rows.iter().map(row_to_line).collect()
}

/// Load styles ordered by source position.
///
/// # Errors
///
/// Returns an error when the query or JSON parse fails.
pub async fn load_styles<'e, E>(executor: E, project_id: &str) -> Result<Vec<Style>, AppError>
where
    E: Executor<'e, Database = sqlx::Any>,
{
    let rows =
        crate::db_query!("SELECT data FROM styles WHERE project_id = ? ORDER BY order_index ASC")
            .bind(project_id)
            .fetch_all(executor)
            .await?;
    rows.iter()
        .map(|row| {
            let data = text_field(row, "data")?;
            serde_json::from_str(&data)
                .map_err(|err| AppError::internal(format!("invalid style JSON: {err}")))
        })
        .collect()
}

/// Load speakers with derived line counts.
///
/// # Errors
///
/// Returns an error when the query fails.
pub async fn load_speakers<'e, E>(executor: E, project_id: &str) -> Result<Vec<Speaker>, AppError>
where
    E: Executor<'e, Database = sqlx::Any>,
{
    let rows = crate::db_query!(
        "SELECT s.id, s.name, s.color, s.order_index, \
         (SELECT COUNT(*) FROM subtitle_lines l WHERE l.project_id = s.project_id AND l.actor = s.name) AS line_count \
         FROM speakers s WHERE s.project_id = ? ORDER BY s.order_index ASC, s.name ASC",
    )
    .bind(project_id)
    .fetch_all(executor)
    .await?;
    rows.iter()
        .map(|row| {
            Ok(Speaker {
                id: row.try_get("id")?,
                name: row.try_get("name")?,
                color: row.try_get("color")?,
                order: row.try_get("order_index")?,
                line_count: row.try_get("line_count")?,
            })
        })
        .collect()
}

/// Load project metadata.
///
/// # Errors
///
/// Returns an error when the query or JSON parse fails.
pub async fn load_meta<'e, E>(
    executor: E,
    project_id: &str,
) -> Result<Option<ProjectMeta>, AppError>
where
    E: Executor<'e, Database = sqlx::Any>,
{
    let row = crate::db_query!(
        "SELECT p.id, p.name, p.chinese_style, p.foreign_style, p.script_info, \
         p.extra_sections, p.watermark_enabled, p.audit_enabled, u.display_name AS created_by \
         FROM projects p JOIN users u ON u.id = p.created_by WHERE p.id = ?",
    )
    .bind(project_id)
    .fetch_optional(executor)
    .await?;
    let Some(row) = row else {
        return Ok(None);
    };
    let script_info = text_field(&row, "script_info")?;
    let extra = text_field(&row, "extra_sections")?;
    Ok(Some(ProjectMeta {
        id: row.try_get("id")?,
        name: row.try_get("name")?,
        chinese_style: row.try_get("chinese_style")?,
        foreign_style: row.try_get("foreign_style")?,
        script_info: serde_json::from_str::<BTreeMap<String, String>>(&script_info)
            .map_err(|err| AppError::internal(format!("invalid script_info JSON: {err}")))?,
        extra_sections: serde_json::from_str::<Vec<String>>(&extra)
            .map_err(|err| AppError::internal(format!("invalid extra_sections JSON: {err}")))?,
        created_by: row.try_get("created_by")?,
        watermark_enabled: row.try_get::<i64, _>("watermark_enabled")? != 0,
        audit_enabled: row.try_get::<i64, _>("audit_enabled")? != 0,
    }))
}

/// Normalize an uploaded filename for display; never use it as a filesystem path.
#[must_use]
pub fn safe_original_name(name: &str, fallback_extension: &str) -> String {
    let normalized = name.replace('\\', "/");
    let base = std::path::Path::new(&normalized)
        .file_name()
        .and_then(std::ffi::OsStr::to_str)
        .unwrap_or_default()
        .trim();
    let cleaned = base
        .chars()
        .filter(|character| !character.is_control())
        .take(255)
        .collect::<String>();
    if cleaned.is_empty() {
        format!("video.{fallback_extension}")
    } else {
        cleaned
    }
}

/// List every media version for a project, newest first.
///
/// # Errors
///
/// Returns an error when the query or JSON parse fails.
pub async fn list_media_versions<'e, E>(
    executor: E,
    project_id: &str,
) -> Result<Vec<MediaVersion>, AppError>
where
    E: Executor<'e, Database = sqlx::Any>,
{
    let rows = crate::db_query!(
        "SELECT a.id, a.original_name, a.created_at, a.updated_at, a.state, a.progress, \
         a.duration_ms, a.width, a.height, a.fps, a.profile_name, a.backend, a.storage_backend, \
         a.renditions, a.error, \
         CASE WHEN p.asset_id = a.id THEN 1 ELSE 0 END AS is_active \
         FROM media_assets a \
         LEFT JOIN project_active_media p ON p.project_id = a.project_id \
         WHERE a.project_id = ? ORDER BY a.created_at DESC, a.id DESC",
    )
    .bind(project_id)
    .fetch_all(executor)
    .await?;
    rows.iter()
        .map(|row| {
            let state: String = row.try_get("state")?;
            let renditions = opt_text_field(row, "renditions")?.unwrap_or_else(|| "[]".to_owned());
            let updated_at: i64 = row.try_get("updated_at")?;
            Ok(MediaVersion {
                asset_id: row.try_get("id")?,
                original_name: text_field(row, "original_name")?,
                created_at: row.try_get("created_at")?,
                updated_at,
                state: MediaState::from_db(&state),
                progress: row.try_get("progress")?,
                duration_ms: row.try_get("duration_ms")?,
                width: row.try_get("width")?,
                height: row.try_get("height")?,
                fps: row.try_get("fps")?,
                profile_name: opt_text_field(row, "profile_name")?.unwrap_or_default(),
                backend: row.try_get("backend")?,
                storage_backend: opt_text_field(row, "storage_backend")?
                    .unwrap_or_else(|| "local".to_owned()),
                active: row.try_get::<i64, _>("is_active")? != 0,
                renditions: serde_json::from_str(&renditions).unwrap_or_default(),
                error: opt_text_field(row, "error")?,
                cache_key: updated_at.to_string(),
            })
        })
        .collect()
}

/// Load the project's active media asset.
///
/// The explicit pointer is authoritative; older databases without a pointer
/// fall back to the newest asset so upgrades never change the current media.
///
/// # Errors
///
/// Returns an error when the query or JSON parse fails.
pub async fn current_media_asset(
    pool: &AnyPool,
    project_id: &str,
) -> Result<Option<MediaAsset>, AppError> {
    let row = crate::db_query!(
        "SELECT a.id, a.project_id, a.path, a.storage_backend, a.object_key, a.transcoder_backend, \
         a.original_name, a.state, a.progress, a.backend, a.duration_ms, a.width, a.height, a.fps, \
         a.tracks, a.error, a.transcode_profile_id, a.profile_name, a.profile_json, \
         a.qsv_low_power, a.qsv_low_power_used, a.renditions, a.updated_at \
         FROM project_active_media p JOIN media_assets a ON a.id = p.asset_id \
         WHERE p.project_id = ? AND a.project_id = p.project_id",
    )
    .bind(project_id)
    .fetch_optional(pool)
    .await?;
    if let Some(row) = row {
        return row_to_asset(&row).map(Some);
    }
    latest_media_asset(pool, project_id).await
}

/// Load the newest media asset, used only as a legacy fallback before the
/// active-version pointer exists.
///
/// # Errors
///
/// Returns an error when the query or JSON parse fails.
pub async fn latest_media_asset<'e, E>(
    executor: E,
    project_id: &str,
) -> Result<Option<MediaAsset>, AppError>
where
    E: Executor<'e, Database = sqlx::Any>,
{
    let row = crate::db_query!(
        "SELECT id, project_id, path, storage_backend, object_key, transcoder_backend, \
         original_name, state, progress, backend, duration_ms, width, height, fps, tracks, \
         error, transcode_profile_id, profile_name, profile_json, qsv_low_power, \
         qsv_low_power_used, renditions, updated_at FROM media_assets \
         WHERE project_id = ? ORDER BY created_at DESC, id DESC LIMIT 1",
    )
    .bind(project_id)
    .fetch_optional(executor)
    .await?;
    row.as_ref().map(row_to_asset).transpose()
}

/// Point a project at one media asset inside an existing transaction.
///
/// A delete-then-insert keeps the operation portable across SQLite, MySQL and
/// PostgreSQL without vendor-specific upsert syntax.
///
/// # Errors
///
/// Returns an error when the pointer cannot be written.
pub async fn set_active_media(
    connection: &mut sqlx::AnyConnection,
    project_id: &str,
    asset_id: &str,
    now: i64,
) -> Result<(), AppError> {
    crate::db_query!("DELETE FROM project_active_media WHERE project_id = ?")
        .bind(project_id)
        .execute(&mut *connection)
        .await?;
    crate::db_query!(
        "INSERT INTO project_active_media (project_id, asset_id, updated_at) VALUES (?, ?, ?)",
    )
    .bind(project_id)
    .bind(asset_id)
    .bind(now)
    .execute(&mut *connection)
    .await?;
    Ok(())
}

fn row_to_asset(row: &AnyRow) -> Result<MediaAsset, AppError> {
    let tracks = text_field(row, "tracks")?;
    Ok(MediaAsset {
        id: row.try_get("id")?,
        project_id: row.try_get("project_id")?,
        path: text_field(row, "path")?,
        storage_backend: opt_text_field(row, "storage_backend")?
            .unwrap_or_else(|| "local".to_owned()),
        object_key: opt_text_field(row, "object_key")?.unwrap_or_default(),
        transcoder_backend: opt_text_field(row, "transcoder_backend")?.unwrap_or_default(),
        original_name: text_field(row, "original_name")?,
        state: MediaState::from_db(row.try_get::<String, _>("state")?.as_str()),
        progress: row.try_get("progress")?,
        backend: row.try_get("backend")?,
        duration_ms: row.try_get("duration_ms")?,
        width: row.try_get("width")?,
        height: row.try_get("height")?,
        fps: row.try_get("fps")?,
        tracks: serde_json::from_str(&tracks).unwrap_or_default(),
        error: opt_text_field(row, "error")?,
        transcode_profile_id: row.try_get("transcode_profile_id")?,
        profile_name: opt_text_field(row, "profile_name")?.unwrap_or_default(),
        profile_json: opt_text_field(row, "profile_json")?.unwrap_or_else(|| "{}".to_owned()),
        qsv_low_power: opt_text_field(row, "qsv_low_power")?.unwrap_or_else(|| "auto".to_owned()),
        qsv_low_power_used: row.try_get::<i64, _>("qsv_low_power_used")? != 0,
        renditions: {
            let raw = opt_text_field(row, "renditions")?.unwrap_or_else(|| "[]".to_owned());
            serde_json::from_str(&raw).unwrap_or_default()
        },
        updated_at: row.try_get("updated_at")?,
    })
}

/// Load a media asset by id.
///
/// # Errors
///
/// Returns an error when the query fails.
pub async fn media_asset<'e, E>(executor: E, asset_id: &str) -> Result<Option<MediaAsset>, AppError>
where
    E: Executor<'e, Database = sqlx::Any>,
{
    let row = crate::db_query!(
        "SELECT id, project_id, path, storage_backend, object_key, transcoder_backend, \
         original_name, state, progress, backend, duration_ms, width, height, fps, tracks, \
         error, transcode_profile_id, profile_name, profile_json, qsv_low_power, \
         qsv_low_power_used, renditions, updated_at FROM media_assets WHERE id = ?",
    )
    .bind(asset_id)
    .fetch_optional(executor)
    .await?;
    row.as_ref().map(row_to_asset).transpose()
}

/// Convert an asset into the public status.
#[must_use]
pub fn asset_status(asset: Option<&MediaAsset>) -> MediaStatus {
    asset.map_or_else(MediaStatus::default, |asset| MediaStatus {
        state: asset.state,
        progress: asset.progress,
        backend: asset.backend.clone(),
        duration_ms: asset.duration_ms,
        width: asset.width,
        height: asset.height,
        fps: asset.fps,
        tracks: asset.tracks.clone(),
        error: asset.error.clone(),
        asset_id: Some(asset.id.clone()),
        profile_name: asset.profile_name.clone(),
        qsv_low_power: asset.qsv_low_power.clone(),
        qsv_low_power_used: asset.qsv_low_power_used,
        renditions: asset.renditions.clone(),
        storage_backend: asset.storage_backend.clone(),
        cache_key: asset.updated_at.to_string(),
    })
}

/// Load a complete editor snapshot.
///
/// # Errors
///
/// Returns an error when any query or JSON decode fails.
pub async fn load_snapshot(
    pool: &AnyPool,
    project_id: &str,
) -> Result<Option<ProjectSnapshot>, AppError> {
    let Some(meta) = load_meta(pool, project_id).await? else {
        return Ok(None);
    };
    let revision: i64 = crate::db_query_scalar!("SELECT revision FROM projects WHERE id = ?")
        .bind(project_id)
        .fetch_one(pool)
        .await?;
    let styles = load_styles(pool, project_id).await?;
    let speakers = load_speakers(pool, project_id).await?;
    let lines = load_lines(pool, project_id).await?;
    let asset = current_media_asset(pool, project_id).await?;
    Ok(Some(ProjectSnapshot {
        meta,
        styles,
        speakers,
        lines,
        revision,
        media: asset_status(asset.as_ref()),
    }))
}

/// Read the current project revision.
///
/// # Errors
///
/// Returns an error when the query fails.
pub async fn project_revision(pool: &AnyPool, project_id: &str) -> Result<i64, AppError> {
    crate::db_query_scalar!("SELECT revision FROM projects WHERE id = ?")
        .bind(project_id)
        .fetch_one(pool)
        .await
        .map_err(AppError::from)
}

/// Read the stored preamble for export.
///
/// # Errors
///
/// Returns an error when the query or JSON parse fails.
pub async fn load_preamble<'e, E>(executor: E, project_id: &str) -> Result<Vec<String>, AppError>
where
    E: Executor<'e, Database = sqlx::Any>,
{
    let row = crate::db_query!("SELECT preamble FROM projects WHERE id = ?")
        .bind(project_id)
        .fetch_optional(executor)
        .await?;
    let Some(row) = row else {
        return Ok(Vec::new());
    };
    let raw = text_field(&row, "preamble")?;
    serde_json::from_str(&raw)
        .map_err(|err| AppError::internal(format!("invalid preamble JSON: {err}")))
}

/// Decode a text column, tolerating MySQL drivers that report TEXT as BLOB.
///
/// # Errors
///
/// Returns an error when the column is missing, null or not UTF-8.
pub fn text_field(row: &AnyRow, column: &str) -> Result<String, AppError> {
    opt_text_field(row, column)?
        .ok_or_else(|| AppError::internal(format!("column {column:?} is unexpectedly NULL")))
}

/// Decode a nullable text column, tolerating MySQL TEXT/BLOB typing.
///
/// # Errors
///
/// Returns an error when the column is missing or not UTF-8.
pub fn opt_text_field(row: &AnyRow, column: &str) -> Result<Option<String>, AppError> {
    match row.try_get::<Option<String>, _>(column) {
        Ok(value) => Ok(value),
        Err(first) => match row.try_get::<Option<Vec<u8>>, _>(column) {
            Ok(Some(bytes)) => String::from_utf8(bytes).map(Some).map_err(|err| {
                AppError::internal(format!("column {column:?} is not UTF-8: {err}"))
            }),
            Ok(None) => Ok(None),
            Err(_) => Err(AppError::from(first)),
        },
    }
}
