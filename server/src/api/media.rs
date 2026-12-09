//! Media upload, status and authenticated asset endpoints.

use std::path::{Path as StdPath, PathBuf};

use std::fmt::Write as _;

use axum::Json;
use axum::body::Body;
use axum::extract::{Extension, Multipart, Path, Query, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::Response;
use serde::Deserialize;
use serde_json::json;
use sqlx::Row;
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt};

use crate::audit::ClientInfo;
use crate::auth::{CurrentUser, now_ms, require_csrf};
use crate::error::AppError;
use crate::media::audio::{self, AudioMetadata};
use crate::media::{run_command_checked, safe_asset_path};
use crate::models::{MediaState, MediaStatus, QsvLowPower, Role, TranscodeProfile};
use crate::service::profiles::{self as profile_service};
use crate::service::{
    MediaAsset, asset_status, current_media_asset, list_media_versions, media_asset,
    safe_original_name, set_active_media,
};
use crate::state::AppState;

struct UploadCleanup {
    path: PathBuf,
    armed: bool,
}

impl UploadCleanup {
    fn new(path: PathBuf) -> Self {
        Self { path, armed: true }
    }

    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for UploadCleanup {
    fn drop(&mut self) {
        if self.armed {
            let _ = std::fs::remove_dir_all(&self.path);
        }
    }
}

/// Return media status for a project.
///
/// # Errors
///
/// Returns forbidden for non-members.
pub(crate) async fn status(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(project_id): Path<String>,
) -> Result<Json<MediaStatus>, AppError> {
    crate::auth::require_project(&state, &user, &project_id, Role::Viewer).await?;
    let asset = current_media_asset(&state.db.pool, &project_id).await?;
    Ok(Json(asset_status(asset.as_ref())))
}

fn extension_for(file_name: Option<&str>) -> String {
    let Some(file_name) = file_name else {
        return "mp4".to_owned();
    };
    let Some(extension) = StdPath::new(file_name)
        .extension()
        .and_then(std::ffi::OsStr::to_str)
    else {
        return "mp4".to_owned();
    };
    let lower = extension.to_ascii_lowercase();
    if lower.len() <= 10 && lower.chars().all(|ch| ch.is_ascii_alphanumeric()) {
        lower
    } else {
        "mp4".to_owned()
    }
}

async fn resolve_profile(
    state: &AppState,
    requested: Option<&str>,
) -> Result<TranscodeProfile, AppError> {
    match requested.filter(|value| !value.trim().is_empty()) {
        Some(profile_id) => profile_service::get_enabled(state, profile_id.trim()).await,
        None => profile_service::default_enabled(state).await,
    }
}

fn effective_qsv_policy(profile: QsvLowPower, env: QsvLowPower) -> QsvLowPower {
    if profile == QsvLowPower::Auto {
        env
    } else {
        profile
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UploadQuery {
    profile_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RetranscodeBody {
    profile_id: Option<String>,
}

/// Upload a media file with streaming I/O.
///
/// # Errors
///
/// Returns invalid for missing files or unsupported input.
#[expect(
    clippy::too_many_lines,
    reason = "streaming upload keeps validation and persistence in one transaction"
)]
pub(crate) async fn upload(
    State(state): State<AppState>,
    user: CurrentUser,
    headers: HeaderMap,
    Extension(client): Extension<ClientInfo>,
    Path(project_id): Path<String>,
    Query(query): Query<UploadQuery>,
    mut multipart: Multipart,
) -> Result<Json<MediaStatus>, AppError> {
    require_csrf(&headers, &user)?;
    crate::auth::require_project(&state, &user, &project_id, Role::Editor).await?;
    if crate::storage::project_backend(&state, &project_id).await? == "object" {
        return Err(AppError::Conflict(
            "项目使用对象存储，请使用浏览器分片直传".to_owned(),
        ));
    }
    let asset_id = uuid::Uuid::new_v4().to_string();
    let asset_dir = state.config.asset_dir(&asset_id);
    std::fs::create_dir_all(&asset_dir)?;
    let mut cleanup = UploadCleanup::new(asset_dir.clone());
    let temp_path = asset_dir.join("source.upload");
    let mut final_name = None;
    let mut original_name = String::new();
    let mut request_profile = query.profile_id;
    let mut total: usize = 0;
    let mut written = false;
    while let Some(mut field) = multipart
        .next_field()
        .await
        .map_err(|err| AppError::Invalid(format!("invalid multipart body: {err}")))?
    {
        let name = field.name().unwrap_or_default().to_owned();
        if name == "profileId" || name == "profile_id" {
            request_profile = Some(
                field
                    .text()
                    .await
                    .map_err(|err| AppError::Invalid(format!("invalid profile field: {err}")))?,
            );
            continue;
        }
        if name != "file" && name != "video" {
            continue;
        }
        if written {
            continue;
        }
        let extension = extension_for(field.file_name());
        original_name = safe_original_name(field.file_name().unwrap_or_default(), &extension);
        let mut file = tokio::fs::File::create(&temp_path).await?;
        while let Some(chunk) = field
            .chunk()
            .await
            .map_err(|err| AppError::Invalid(format!("upload stream error: {err}")))?
        {
            total += chunk.len();
            if total > state.config.max_upload_bytes {
                drop(file);
                let _ = tokio::fs::remove_dir_all(&asset_dir).await;
                return Err(AppError::PayloadTooLarge);
            }
            file.write_all(&chunk).await?;
        }
        file.flush().await?;
        written = true;
        final_name = Some(format!("source.{extension}"));
    }
    let Some(final_name) = final_name.filter(|_| written) else {
        let _ = tokio::fs::remove_dir_all(&asset_dir).await;
        return Err(AppError::Invalid(
            "multipart upload must contain a file field".to_owned(),
        ));
    };
    let profile = resolve_profile(&state, request_profile.as_deref()).await?;
    let policy = effective_qsv_policy(profile.qsv_low_power, state.config.qsv_low_power);
    let snapshot = profile_service::snapshot(&profile)?;
    let relative = format!("{asset_id}/{final_name}");
    let final_path = state.config.media_dir().join(&relative);
    tokio::fs::rename(&temp_path, &final_path).await?;
    let now = now_ms();
    let mut tx = state.db.begin_write().await?;
    if let Err(error) = crate::db_query!(
        "INSERT INTO media_assets (id, project_id, kind, original_name, path, storage_backend, \
         object_key, transcoder_backend, duration_ms, width, height, fps, tracks, state, progress, \
         backend, error, transcode_profile_id, profile_name, profile_json, qsv_low_power, \
         qsv_low_power_used, renditions, created_at, updated_at) \
         VALUES (?, ?, 'video', ?, ?, 'local', '', ?, 0, 0, 0, 0, '[]', 'queued', 0, 'pending', \
         NULL, ?, ?, ?, ?, 0, '[]', ?, ?)",
    )
    .bind(&asset_id)
    .bind(&project_id)
    .bind(&original_name)
    .bind(&relative)
    .bind(state.hardware.read().await.backend.as_str())
    .bind(&profile.id)
    .bind(&profile.name)
    .bind(&snapshot)
    .bind(policy.as_str())
    .bind(now)
    .bind(now)
    .execute(&mut *tx)
    .await
    {
        let _ = tokio::fs::remove_dir_all(&asset_dir).await;
        return Err(AppError::from(error));
    }
    if let Err(error) = set_active_media(&mut tx, &project_id, &asset_id, now).await {
        let _ = tokio::fs::remove_dir_all(&asset_dir).await;
        return Err(error);
    }
    if let Err(error) = tx.commit().await {
        let _ = tokio::fs::remove_dir_all(&asset_dir).await;
        return Err(AppError::from(error));
    }
    crate::media::queue::enqueue(&state, &project_id, &asset_id, "process").await?;
    let asset = media_asset(&state.db.pool, &asset_id).await?;
    crate::audit::record(
        &state,
        &user,
        &project_id,
        &client,
        "media.upload",
        "media",
        &asset_id,
        "ok",
        json!({
            "file": original_name,
            "storedName": final_name,
            "bytes": total,
            "profileId": profile.id,
            "profileName": profile.name,
        }),
    )
    .await;
    cleanup.disarm();
    Ok(Json(asset_status(asset.as_ref())))
}

/// Retry the last failed media job.
///
/// # Errors
///
/// Returns not-found when no asset exists and conflict when it is not retryable.
pub(crate) async fn retry(
    State(state): State<AppState>,
    user: CurrentUser,
    headers: HeaderMap,
    Extension(client): Extension<ClientInfo>,
    Path(project_id): Path<String>,
) -> Result<Json<MediaStatus>, AppError> {
    require_csrf(&headers, &user)?;
    crate::auth::require_project(&state, &user, &project_id, Role::Editor).await?;
    let asset = current_media_asset(&state.db.pool, &project_id)
        .await?
        .ok_or_else(|| AppError::NotFound("media asset".to_owned()))?;
    if !matches!(asset.state, MediaState::Failed | MediaState::Cancelled) {
        return Err(AppError::Conflict(
            "only failed or cancelled media can be retried".to_owned(),
        ));
    }
    crate::db_query!(
        "UPDATE media_assets SET state = 'queued', progress = 0, error = NULL, updated_at = ? \
         WHERE id = ?",
    )
    .bind(now_ms())
    .bind(&asset.id)
    .execute(&state.db.pool)
    .await?;
    crate::media::queue::enqueue(&state, &project_id, &asset.id, "retry").await?;
    let asset = media_asset(&state.db.pool, &asset.id).await?;
    let audit_target = asset
        .as_ref()
        .map_or_else(String::new, |asset| asset.id.clone());
    crate::audit::record(
        &state,
        &user,
        &project_id,
        &client,
        "media.retry",
        "media",
        &audit_target,
        "ok",
        json!({}),
    )
    .await;
    Ok(Json(asset_status(asset.as_ref())))
}

/// Re-transcode an existing asset with an explicitly selected profile.
///
/// # Errors
///
/// Returns conflict when the asset is already processing or the profile is disabled.
pub(crate) async fn retranscode(
    State(state): State<AppState>,
    user: CurrentUser,
    headers: HeaderMap,
    Extension(client): Extension<ClientInfo>,
    Path((project_id, asset_id)): Path<(String, String)>,
    Json(body): Json<RetranscodeBody>,
) -> Result<Json<MediaStatus>, AppError> {
    require_csrf(&headers, &user)?;
    crate::auth::require_project(&state, &user, &project_id, Role::Editor).await?;
    let asset = media_asset(&state.db.pool, &asset_id)
        .await?
        .ok_or_else(|| AppError::NotFound("media asset".to_owned()))?;
    if asset.project_id != project_id {
        return Err(AppError::NotFound("media asset".to_owned()));
    }
    let current = current_media_asset(&state.db.pool, &project_id).await?;
    if current
        .as_ref()
        .is_none_or(|current| current.id != asset_id)
    {
        return Err(AppError::Conflict(
            "only the active media version can be retranscoded".to_owned(),
        ));
    }
    let active: i64 = crate::db_query_scalar!(
        "SELECT COUNT(*) FROM processing_jobs WHERE asset_id = ? AND state IN ('queued', 'running')",
    )
    .bind(&asset_id)
    .fetch_one(&state.db.pool)
    .await?;
    if active > 0 {
        return Err(AppError::Conflict(
            "media is already queued or processing".to_owned(),
        ));
    }
    let profile = match body.profile_id.as_deref() {
        Some(profile_id) => profile_service::get_enabled(&state, profile_id.trim()).await?,
        None => match profile_service::parse_snapshot(&asset.profile_json)? {
            Some(profile) => profile,
            None => profile_service::default_enabled(&state).await?,
        },
    };
    let policy = effective_qsv_policy(profile.qsv_low_power, state.config.qsv_low_power);
    let snapshot = profile_service::snapshot(&profile)?;
    crate::db_query!(
        "UPDATE media_assets SET state = 'queued', progress = 0, backend = 'pending', error = NULL, \
         transcode_profile_id = ?, profile_name = ?, profile_json = ?, qsv_low_power = ?, \
         qsv_low_power_used = 0, renditions = '[]', transcoder_backend = ?, updated_at = ? WHERE id = ?",
    )
    .bind(&profile.id)
    .bind(&profile.name)
    .bind(snapshot)
    .bind(policy.as_str())
    .bind(state.hardware.read().await.backend.as_str())
    .bind(now_ms())
    .bind(&asset_id)
    .execute(&state.db.pool)
    .await?;
    crate::media::queue::enqueue(&state, &project_id, &asset_id, "retranscode").await?;
    let asset = media_asset(&state.db.pool, &asset_id).await?;
    crate::audit::record(
        &state,
        &user,
        &project_id,
        &client,
        "media.retranscode",
        "media",
        &asset_id,
        "ok",
        json!({ "profileId": profile.id, "profileName": profile.name }),
    )
    .await;
    Ok(Json(asset_status(asset.as_ref())))
}

/// Request cancellation of the current media job.
///
/// # Errors
///
/// Returns conflict when no queued or running job exists.
pub(crate) async fn cancel(
    State(state): State<AppState>,
    user: CurrentUser,
    headers: HeaderMap,
    Extension(client): Extension<ClientInfo>,
    Path(project_id): Path<String>,
) -> Result<Json<serde_json::Value>, AppError> {
    require_csrf(&headers, &user)?;
    crate::auth::require_project(&state, &user, &project_id, Role::Editor).await?;
    let asset = current_media_asset(&state.db.pool, &project_id)
        .await?
        .ok_or_else(|| AppError::NotFound("media asset".to_owned()))?;
    let row = crate::db_query!(
        "SELECT id, state FROM processing_jobs WHERE asset_id = ? AND state IN ('queued', 'running') \
         ORDER BY created_at DESC LIMIT 1",
    )
    .bind(&asset.id)
    .fetch_optional(&state.db.pool)
    .await?;
    let Some(row) = row else {
        return Err(AppError::Conflict("no active media job".to_owned()));
    };
    let job_id: String = row.try_get("id")?;
    let job_state: String = row.try_get("state")?;
    crate::db_query!(
        "UPDATE processing_jobs SET cancel_requested = 1, updated_at = ? WHERE id = ?"
    )
    .bind(now_ms())
    .bind(&job_id)
    .execute(&state.db.pool)
    .await?;
    if job_state == "queued" {
        let updated = crate::db_query!(
            "UPDATE processing_jobs SET state = 'cancelled', lease_owner = NULL, lease_expires_at = NULL \
             WHERE id = ? AND state = 'queued'",
        )
        .bind(&job_id)
        .execute(&state.db.pool)
        .await?;
        if updated.rows_affected() == 1 {
            crate::db_query!(
                "UPDATE media_assets SET state = 'cancelled', error = 'cancelled by user', \
                 updated_at = ? WHERE id = ?",
            )
            .bind(now_ms())
            .bind(&asset.id)
            .execute(&state.db.pool)
            .await?;
        }
    }
    state.jobs.cancel(&job_id);
    crate::audit::record(
        &state,
        &user,
        &project_id,
        &client,
        "media.cancel",
        "media",
        &asset.id,
        "ok",
        json!({ "jobId": job_id }),
    )
    .await;
    Ok(Json(json!({ "ok": true, "jobId": job_id })))
}

/// List all media versions for a project (any project member).
///
/// # Errors
///
/// Returns forbidden for non-members.
pub(crate) async fn versions(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(project_id): Path<String>,
) -> Result<Json<Vec<crate::service::MediaVersion>>, AppError> {
    crate::auth::require_project(&state, &user, &project_id, Role::Viewer).await?;
    Ok(Json(
        list_media_versions(&state.db.pool, &project_id).await?,
    ))
}

/// Activate one ready media version for the project.
///
/// # Errors
///
/// Returns not-found for cross-project assets, conflict for non-ready assets
/// and forbidden for viewers.
pub(crate) async fn activate_version(
    State(state): State<AppState>,
    user: CurrentUser,
    headers: HeaderMap,
    Extension(client): Extension<ClientInfo>,
    Path((project_id, asset_id)): Path<(String, String)>,
) -> Result<Json<MediaStatus>, AppError> {
    require_csrf(&headers, &user)?;
    crate::auth::require_project(&state, &user, &project_id, Role::Editor).await?;
    let asset = media_asset(&state.db.pool, &asset_id)
        .await?
        .ok_or_else(|| AppError::NotFound("media asset".to_owned()))?;
    if asset.project_id != project_id {
        return Err(AppError::NotFound("media asset".to_owned()));
    }
    if asset.state != MediaState::Ready {
        return Err(AppError::Conflict(
            "only ready media versions can be activated".to_owned(),
        ));
    }
    let now = now_ms();
    let mut tx = state.db.begin_write().await?;
    crate::db_query!("UPDATE projects SET revision = revision WHERE id = ?")
        .bind(&project_id)
        .execute(&mut *tx)
        .await?;
    set_active_media(&mut tx, &project_id, &asset_id, now).await?;
    tx.commit().await?;
    let current = current_media_asset(&state.db.pool, &project_id).await?;
    crate::audit::record(
        &state,
        &user,
        &project_id,
        &client,
        "media.activate",
        "media",
        &asset_id,
        "ok",
        json!({ "originalName": asset.original_name }),
    )
    .await;
    Ok(Json(asset_status(current.as_ref())))
}

async fn delete_object_version(
    state: &AppState,
    project_id: &str,
    asset: &MediaAsset,
) -> Result<(), AppError> {
    let config = crate::storage::load_config(state).await?;
    let project_prefix = config.project_prefix(project_id);
    if !asset.object_key.trim().is_empty() && !asset.object_key.trim().starts_with(&project_prefix)
    {
        return Err(AppError::Forbidden(
            "media source object is outside the project prefix".to_owned(),
        ));
    }
    let client = config.client(
        state.http.clone(),
        std::time::Duration::from_secs(
            u64::try_from(state.config.s3_presign_ttl_secs).unwrap_or(900),
        ),
    )?;
    if !asset.object_key.trim().is_empty() {
        client.delete_object(asset.object_key.trim()).await?;
    }
    let prefix = config.asset_prefix(project_id, &asset.id);
    client.delete_prefix(&prefix).await?;
    Ok(())
}

async fn quarantine_local_version(
    state: &AppState,
    asset: &MediaAsset,
) -> Result<Option<(PathBuf, PathBuf)>, AppError> {
    let media_dir = state.config.media_dir();
    let asset_dir = state.config.asset_dir(&asset.id);
    if asset_dir == media_dir || !asset_dir.starts_with(&media_dir) {
        return Err(AppError::Forbidden(
            "media asset directory escapes the media root".to_owned(),
        ));
    }
    if !tokio::fs::try_exists(&asset_dir).await? {
        return Ok(None);
    }
    let trash = media_dir.join(format!(".deleted-{}", uuid::Uuid::new_v4()));
    tokio::fs::rename(&asset_dir, &trash).await?;
    Ok(Some((asset_dir, trash)))
}

/// Delete one non-current media version and its stored outputs.
///
/// Local asset directories are renamed to a quarantine path before the DB
/// delete, then removed; a DB failure restores them. Object storage deletes
/// only this asset's source object and asset prefix.
///
/// # Errors
///
/// Returns conflict for the active/processing version, not-found for
/// cross-project assets and storage errors when cleanup fails.
#[expect(
    clippy::too_many_lines,
    reason = "storage cleanup, race re-check and database deletion form one transaction"
)]
pub(crate) async fn delete_version(
    State(state): State<AppState>,
    user: CurrentUser,
    headers: HeaderMap,
    Extension(client): Extension<ClientInfo>,
    Path((project_id, asset_id)): Path<(String, String)>,
) -> Result<Json<serde_json::Value>, AppError> {
    require_csrf(&headers, &user)?;
    crate::auth::require_project(&state, &user, &project_id, Role::Editor).await?;
    let asset = media_asset(&state.db.pool, &asset_id)
        .await?
        .ok_or_else(|| AppError::NotFound("media asset".to_owned()))?;
    if asset.project_id != project_id {
        return Err(AppError::NotFound("media asset".to_owned()));
    }
    let current = current_media_asset(&state.db.pool, &project_id).await?;
    if current
        .as_ref()
        .is_some_and(|current| current.id == asset_id)
    {
        return Err(AppError::Conflict(
            "cannot delete the active media version; activate another version first".to_owned(),
        ));
    }
    if matches!(
        asset.state,
        MediaState::Queued | MediaState::Probing | MediaState::Spectrum | MediaState::Transcoding
    ) {
        return Err(AppError::Conflict(
            "cancel the processing media version before deleting it".to_owned(),
        ));
    }
    let active_jobs: i64 = crate::db_query_scalar!(
        "SELECT COUNT(*) FROM processing_jobs WHERE asset_id = ? AND state IN ('queued', 'running')",
    )
    .bind(&asset_id)
    .fetch_one(&state.db.pool)
    .await?;
    if active_jobs > 0 {
        return Err(AppError::Conflict(
            "cancel the processing media version before deleting it".to_owned(),
        ));
    }

    let mut tx = state.db.begin_write().await?;
    // Serialize activation and deletion for this project across all databases.
    crate::db_query!("UPDATE projects SET revision = revision WHERE id = ?")
        .bind(&project_id)
        .execute(&mut *tx)
        .await?;
    let pointer: Option<String> =
        crate::db_query_scalar!("SELECT asset_id FROM project_active_media WHERE project_id = ?")
            .bind(&project_id)
            .fetch_optional(&mut *tx)
            .await?;
    if pointer.as_deref() == Some(asset_id.as_str()) {
        return Err(AppError::Conflict(
            "cannot delete the active media version; activate another version first".to_owned(),
        ));
    }

    let local_trash = if asset.storage_backend == "object" {
        delete_object_version(&state, &project_id, &asset).await?;
        None
    } else {
        quarantine_local_version(&state, &asset).await?
    };

    let db_result = async {
        // Conditional delete keeps an activation that races this request from
        // losing its current version.
        let deleted = crate::db_query!(
            "DELETE FROM media_assets WHERE id = ? AND project_id = ? AND NOT EXISTS ( \
                 SELECT 1 FROM project_active_media p \
                 WHERE p.project_id = ? AND p.asset_id = ?)",
        )
        .bind(&asset_id)
        .bind(&project_id)
        .bind(&project_id)
        .bind(&asset_id)
        .execute(&mut *tx)
        .await?;
        if deleted.rows_affected() == 0 {
            return Err(AppError::Conflict(
                "cannot delete the active media version; activate another version first".to_owned(),
            ));
        }
        crate::db_query!("DELETE FROM processing_jobs WHERE asset_id = ?")
            .bind(&asset_id)
            .execute(&mut *tx)
            .await?;
        crate::db_query!("DELETE FROM project_active_media WHERE asset_id = ?")
            .bind(&asset_id)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok::<(), AppError>(())
    }
    .await;
    if let Err(error) = db_result {
        if let Some((asset_dir, trash)) = &local_trash {
            let _ = tokio::fs::rename(trash, asset_dir).await;
        }
        return Err(error);
    }
    if let Some((_, trash)) = local_trash {
        if let Err(error) = tokio::fs::remove_dir_all(&trash).await {
            tracing::error!(%error, path = %trash.display(), "media version local cleanup failed");
            crate::audit::record(
                &state,
                &user,
                &project_id,
                &client,
                "media.delete",
                "media",
                &asset_id,
                "error",
                json!({ "originalName": asset.original_name, "cleanup": "local" }),
            )
            .await;
            return Err(AppError::io(format!(
                "media version deleted but local cleanup failed: {error}"
            )));
        }
    }
    crate::audit::record(
        &state,
        &user,
        &project_id,
        &client,
        "media.delete",
        "media",
        &asset_id,
        "ok",
        json!({
            "originalName": asset.original_name,
            "storageBackend": asset.storage_backend,
        }),
    )
    .await;
    Ok(Json(json!({ "ok": true })))
}

async fn asset_for_user(
    state: &AppState,
    user: &CurrentUser,
    asset_id: &str,
) -> Result<MediaAsset, AppError> {
    let asset = media_asset(&state.db.pool, asset_id)
        .await?
        .ok_or_else(|| AppError::NotFound("media asset".to_owned()))?;
    crate::auth::require_project(state, user, &asset.project_id, Role::Viewer).await?;
    Ok(asset)
}

fn content_type_for(path: &StdPath) -> &'static str {
    match path
        .extension()
        .and_then(std::ffi::OsStr::to_str)
        .map(str::to_ascii_lowercase)
        .as_deref()
    {
        Some("m3u8") => "application/vnd.apple.mpegurl",
        Some("m4s") => "video/iso.segment",
        Some("mp4") => "video/mp4",
        Some("ts") => "video/mp2t",
        Some("json") => "application/json",
        _ => mime_guess::from_path(path)
            .first_raw()
            .unwrap_or("application/octet-stream"),
    }
}

#[derive(Debug, Clone, Copy)]
struct Range {
    start: usize,
    end: usize,
}

fn parse_range(value: &str, length: usize) -> Option<Range> {
    let spec = value.strip_prefix("bytes=")?;
    if spec.contains(',') || length == 0 {
        return None;
    }
    let (start, end) = spec.split_once('-')?;
    if start.is_empty() {
        let suffix: usize = end.parse().ok()?;
        if suffix == 0 {
            return None;
        }
        let start = length.saturating_sub(suffix);
        return Some(Range {
            start,
            end: length - 1,
        });
    }
    let start: usize = start.parse().ok()?;
    let end: usize = if end.is_empty() {
        length.saturating_sub(1)
    } else {
        end.parse().ok()?
    };
    if start >= length || start > end {
        return None;
    }
    Some(Range {
        start,
        end: end.min(length - 1),
    })
}

fn serve_bytes(
    bytes: &[u8],
    request_headers: &HeaderMap,
    content_type: &str,
    cache_control: &'static str,
) -> Response {
    let length = bytes.len();
    let requested = request_headers
        .get(header::RANGE)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| parse_range(value, length));
    let (status, range) = requested.map_or((StatusCode::OK, None), |range| {
        (StatusCode::PARTIAL_CONTENT, Some(range))
    });
    let body = range.map_or_else(
        || bytes.to_vec(),
        |range| bytes[range.start..=range.end].to_vec(),
    );
    let mut response = Response::new(Body::from(body));
    *response.status_mut() = status;
    let headers = response.headers_mut();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_str(content_type)
            .unwrap_or_else(|_| HeaderValue::from_static("application/octet-stream")),
    );
    headers.insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
    headers.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static(cache_control),
    );
    let size = range.map_or(length, |range| range.end - range.start + 1);
    headers.insert(
        header::CONTENT_LENGTH,
        HeaderValue::from_str(&size.to_string()).unwrap_or_else(|_| HeaderValue::from_static("0")),
    );
    if let Some(range) = range {
        headers.insert(
            header::CONTENT_RANGE,
            HeaderValue::from_str(&format!("bytes {}-{}/{length}", range.start, range.end))
                .unwrap_or_else(|_| HeaderValue::from_static("bytes 0-0/0")),
        );
    }
    response
}

async fn serve_file(
    path: &StdPath,
    request_headers: &HeaderMap,
    cache_control: &'static str,
) -> Result<Response, AppError> {
    if !path.is_file() {
        return Err(AppError::NotFound("media file".to_owned()));
    }
    let bytes = tokio::fs::read(path).await?;
    Ok(serve_bytes(
        &bytes,
        request_headers,
        content_type_for(path),
        cache_control,
    ))
}

fn redirect_to(url: &str) -> Result<Response, AppError> {
    let mut response = Response::new(Body::empty());
    *response.status_mut() = StatusCode::FOUND;
    let headers = response.headers_mut();
    headers.insert(
        header::LOCATION,
        HeaderValue::from_str(url)
            .map_err(|_| AppError::internal("invalid storage redirect URL"))?,
    );
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    Ok(response)
}

fn storage_client(
    state: &AppState,
    config: &crate::storage::StorageConfig,
) -> Result<crate::storage::S3Client, AppError> {
    config.client(
        state.http.clone(),
        std::time::Duration::from_secs(
            u64::try_from(state.config.s3_presign_ttl_secs).unwrap_or(900),
        ),
    )
}

async fn object_key_for(
    state: &AppState,
    asset: &MediaAsset,
    relative: &str,
) -> Result<
    (
        crate::storage::StorageConfig,
        crate::storage::S3Client,
        String,
    ),
    AppError,
> {
    let config = crate::storage::load_config(state).await?;
    let prefix = config.asset_prefix(&asset.project_id, &asset.id);
    let key = crate::storage::join_key(&prefix, relative);
    let client = storage_client(state, &config)?;
    Ok((config, client, key))
}

async fn object_redirect(
    state: &AppState,
    asset: &MediaAsset,
    relative: &str,
) -> Result<Response, AppError> {
    let (config, client, key) = object_key_for(state, asset, relative).await?;
    if !config.public.cdn_base_url.trim().is_empty() {
        return redirect_to(&format!(
            "{}/{}",
            config.public.cdn_base_url.trim_end_matches('/'),
            key.trim_start_matches('/')
        ));
    }
    let (url, _) = client.presign_get(&key);
    redirect_to(&url)
}

fn resolve_hls_uri(base: &[&str], uri: &str) -> Option<String> {
    if uri.contains("://") || uri.starts_with("//") {
        return None;
    }
    let mut stack = base.to_vec();
    for part in uri.split('/') {
        if matches!(part, "" | ".") {
            continue;
        }
        if part == ".." {
            stack.pop()?;
        } else {
            stack.push(part);
        }
    }
    if stack.is_empty() {
        None
    } else {
        Some(stack.join("/"))
    }
}

fn rewrite_playlist(text: &str, asset_id: &str, relative: &str, cache_key: i64) -> String {
    let mut base = relative.split('/').collect::<Vec<_>>();
    base.pop();
    let mut output = String::with_capacity(text.len() + 256);
    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            output.push_str(line);
            output.push('\n');
            continue;
        }
        match resolve_hls_uri(&base, trimmed) {
            Some(resolved) => {
                let _ = write!(output, "/api/media/{asset_id}/hls/{resolved}?v={cache_key}");
            }
            None => output.push_str(trimmed),
        }
        output.push('\n');
    }
    output
}

/// Serve an authenticated HLS file.
///
/// # Errors
///
/// Returns forbidden for non-members or not-found for escaping paths.
pub(crate) async fn hls(
    State(state): State<AppState>,
    user: CurrentUser,
    Path((asset_id, path)): Path<(String, String)>,
    headers: HeaderMap,
) -> Result<Response, AppError> {
    let asset = asset_for_user(&state, &user, &asset_id).await?;
    let hls_path = path.trim_start_matches('/');
    let relative = format!("hls/{hls_path}");
    if asset.storage_backend == "object" {
        let (config, client, key) = object_key_for(&state, &asset, &relative).await?;
        if !config.public.cdn_base_url.trim().is_empty() {
            return redirect_to(&format!(
                "{}/{}",
                config.public.cdn_base_url.trim_end_matches('/'),
                key.trim_start_matches('/')
            ));
        }
        if hls_path.to_ascii_lowercase().ends_with(".m3u8") {
            let bytes = client.get_bytes(&key).await?;
            let text = String::from_utf8_lossy(&bytes);
            let rewritten = rewrite_playlist(&text, &asset.id, hls_path, asset.updated_at);
            let mut response = Response::new(Body::from(rewritten));
            let headers = response.headers_mut();
            headers.insert(
                header::CONTENT_TYPE,
                HeaderValue::from_static("application/vnd.apple.mpegurl"),
            );
            headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
            return Ok(response);
        }
        let (url, _) = client.presign_get(&key);
        return redirect_to(&url);
    }
    let file = safe_asset_path(&state.config, &asset_id, &relative)?;
    if hls_path.to_ascii_lowercase().ends_with(".m3u8") {
        let bytes = tokio::fs::read(&file).await?;
        let text = String::from_utf8_lossy(&bytes);
        let rewritten = rewrite_playlist(&text, &asset.id, hls_path, asset.updated_at);
        return Ok(serve_bytes(
            rewritten.as_bytes(),
            &headers,
            "application/vnd.apple.mpegurl",
            "private, no-cache",
        ));
    }
    serve_file(&file, &headers, "private, max-age=31536000, immutable").await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FrameQuery {
    ms: Option<i64>,
}

/// Extract one accurate video frame as JPEG for browsers without H.264 support.
pub(crate) async fn frame(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(asset_id): Path<String>,
    Query(query): Query<FrameQuery>,
) -> Result<Response, AppError> {
    let asset = asset_for_user(&state, &user, &asset_id).await?;
    let position_ms = query.ms.unwrap_or(0).clamp(0, asset.duration_ms.max(0));
    let seconds = format!("{}.{:03}", position_ms / 1000, position_ms % 1000);
    let source = if asset.storage_backend == "object" {
        if asset.object_key.trim().is_empty() {
            return Err(AppError::Media(
                "object media has no source object".to_owned(),
            ));
        }
        let config = crate::storage::load_config(&state).await?;
        let client = storage_client(&state, &config)?;
        client.presign_get(&asset.object_key).0
    } else {
        state
            .config
            .media_dir()
            .join(&asset.path)
            .to_string_lossy()
            .into_owned()
    };
    let args = vec![
        "-hide_banner".to_owned(),
        "-nostdin".to_owned(),
        "-loglevel".to_owned(),
        "error".to_owned(),
        "-accurate_seek".to_owned(),
        "-ss".to_owned(),
        seconds,
        "-i".to_owned(),
        source,
        "-frames:v".to_owned(),
        "1".to_owned(),
        "-f".to_owned(),
        "image2pipe".to_owned(),
        "-c:v".to_owned(),
        "mjpeg".to_owned(),
        "-q:v".to_owned(),
        "2".to_owned(),
        "-".to_owned(),
    ];
    let output = run_command_checked(
        &state.config.ffmpeg_path,
        &args,
        std::time::Duration::from_secs(20),
        None,
    )
    .await?;
    if output.stdout.is_empty() {
        return Err(AppError::Media(
            "the selected frame contains no image".to_owned(),
        ));
    }
    let mut response = Response::new(Body::from(output.stdout));
    let headers = response.headers_mut();
    headers.insert(header::CONTENT_TYPE, HeaderValue::from_static("image/jpeg"));
    headers.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, max-age=31536000, immutable"),
    );
    Ok(response)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AudioQuery {
    start_ms: Option<i64>,
    end_ms: Option<i64>,
}

/// Serve a slice of interleaved PCM as f32le.
///
/// New assets are 48 kHz stereo; assets without `audio.json` fall back to the
/// legacy 16 kHz mono layout.
///
/// # Errors
///
/// Returns invalid for bad ranges.
pub(crate) async fn audio(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(asset_id): Path<String>,
    Query(query): Query<AudioQuery>,
) -> Result<Response, AppError> {
    let asset = asset_for_user(&state, &user, &asset_id).await?;
    if asset.storage_backend == "object" {
        return object_redirect(&state, &asset, "pcm.raw").await;
    }
    let pcm_path = state.config.asset_dir(&asset_id).join("pcm.raw");
    let metadata = tokio::fs::metadata(&pcm_path)
        .await
        .map_err(|_| AppError::NotFound("localisation audio has not been generated".to_owned()))?;
    let audio_meta =
        audio::read_metadata(&state.config.asset_dir(&asset_id).join("audio.json")).await;
    let frame_bytes = audio_meta.frame_bytes();
    let total_frames = metadata.len() / frame_bytes;
    let total_ms =
        i64::try_from(total_frames.saturating_mul(1000) / u64::from(audio_meta.sample_rate))
            .unwrap_or(i64::MAX);
    let start_ms = query.start_ms.unwrap_or(0).clamp(0, total_ms);
    let end_ms = query.end_ms.unwrap_or(total_ms).clamp(start_ms, total_ms);
    let start_frame = u64::try_from(start_ms)
        .unwrap_or(0)
        .saturating_mul(u64::from(audio_meta.sample_rate))
        / 1000;
    let end_frame = u64::try_from(end_ms)
        .unwrap_or(0)
        .saturating_mul(u64::from(audio_meta.sample_rate))
        / 1000;
    let start_frame = start_frame.min(total_frames);
    let end_frame = end_frame.min(total_frames).max(start_frame);
    let count_frames = end_frame - start_frame;
    let mut file = tokio::fs::File::open(&pcm_path).await?;
    file.seek(std::io::SeekFrom::Start(start_frame * frame_bytes))
        .await?;
    let byte_count = usize::try_from(count_frames.saturating_mul(frame_bytes)).unwrap_or(0);
    let mut raw = vec![0_u8; byte_count];
    file.read_exact(&mut raw).await?;
    let mut output = Vec::with_capacity(byte_count / 2 * 4);
    for pair in raw.chunks_exact(2) {
        let sample = i16::from_le_bytes([pair[0], pair[1]]);
        let value = f32::from(sample) / 32768.0;
        output.extend_from_slice(&value.to_le_bytes());
    }
    let mut response = Response::new(Body::from(output));
    let headers = response.headers_mut();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/octet-stream"),
    );
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(
        "x-audio-sample-rate",
        HeaderValue::from_str(&audio_meta.sample_rate.to_string())
            .map_err(|err| AppError::internal(format!("sample-rate header: {err}")))?,
    );
    headers.insert(
        "x-audio-channels",
        HeaderValue::from_str(&audio_meta.channels.to_string())
            .map_err(|err| AppError::internal(format!("channels header: {err}")))?,
    );
    Ok(response)
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AudioUrl {
    url: String,
    start_bytes: u64,
    end_bytes: u64,
    total_bytes: u64,
    expires_at: i64,
    sample_rate: u32,
    channels: u16,
    format: String,
}

/// Return a short-lived URL and byte range for object-stored PCM.
///
/// The browser fetches the object directly with a `Range` header; Rust never
/// proxies the audio bytes.
///
/// # Errors
///
/// Returns conflict for local assets or invalid ranges.
pub(crate) async fn audio_url(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(asset_id): Path<String>,
    Query(query): Query<AudioQuery>,
) -> Result<Json<AudioUrl>, AppError> {
    let asset = asset_for_user(&state, &user, &asset_id).await?;
    if asset.storage_backend != "object" {
        return Err(AppError::Conflict("项目媒体使用本地存储".to_owned()));
    }
    let (config, client, key) = object_key_for(&state, &asset, "pcm.raw").await?;
    let audio_key = key.rsplit_once('/').map_or_else(
        || "audio.json".to_owned(),
        |(prefix, _)| format!("{prefix}/audio.json"),
    );
    let audio_meta = client
        .get_bytes(&audio_key)
        .await
        .ok()
        .map_or_else(AudioMetadata::legacy, |bytes| audio::parse_metadata(&bytes));
    let total_bytes = client.object_size(&key).await?;
    let frame_bytes = audio_meta.frame_bytes();
    if total_bytes < frame_bytes {
        return Err(AppError::NotFound(
            "localisation audio has not been generated".to_owned(),
        ));
    }
    let total_frames = total_bytes / frame_bytes;
    let total_ms =
        i64::try_from(total_frames.saturating_mul(1000) / u64::from(audio_meta.sample_rate))
            .unwrap_or(i64::MAX);
    let start_ms = query.start_ms.unwrap_or(0).clamp(0, total_ms);
    let end_ms = query.end_ms.unwrap_or(total_ms).clamp(start_ms, total_ms);
    let start_frame = u64::try_from(start_ms)
        .unwrap_or(0)
        .saturating_mul(u64::from(audio_meta.sample_rate))
        / 1000;
    let end_frame = u64::try_from(end_ms)
        .unwrap_or(0)
        .saturating_mul(u64::from(audio_meta.sample_rate))
        / 1000;
    let start_frame = start_frame.min(total_frames);
    let end_frame = end_frame.min(total_frames).max(start_frame);
    let start_bytes = start_frame.saturating_mul(frame_bytes).min(total_bytes);
    let end_bytes = end_frame
        .saturating_mul(frame_bytes)
        .saturating_sub(1)
        .min(total_bytes.saturating_sub(1));
    let (url, expires_at) = if config.public.cdn_base_url.trim().is_empty() {
        client.presign_get(&key)
    } else {
        (
            format!(
                "{}/{}",
                config.public.cdn_base_url.trim_end_matches('/'),
                key.trim_start_matches('/')
            ),
            crate::auth::now_ms() + state.config.s3_presign_ttl_secs * 1000,
        )
    };
    Ok(Json(AudioUrl {
        url,
        start_bytes,
        end_bytes,
        total_bytes,
        expires_at,
        sample_rate: audio_meta.sample_rate,
        channels: audio_meta.channels,
        format: audio_meta.format,
    }))
}

/// Serve the spectrum manifest.
///
/// # Errors
///
/// Returns not-found when spectrum generation has not completed.
pub(crate) async fn spectrum_manifest(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(asset_id): Path<String>,
) -> Result<Response, AppError> {
    let asset = asset_for_user(&state, &user, &asset_id).await?;
    if asset.storage_backend == "object" {
        return object_redirect(&state, &asset, "spectrum/manifest.json").await;
    }
    let path = state
        .config
        .asset_dir(&asset_id)
        .join("spectrum/manifest.json");
    serve_file(&path, &HeaderMap::new(), "no-cache").await
}

/// Serve one spectrum tile.
///
/// # Errors
///
/// Returns not-found when the tile does not exist.
pub(crate) async fn spectrum_tile(
    State(state): State<AppState>,
    user: CurrentUser,
    Path((asset_id, level, tile)): Path<(String, String, String)>,
    headers: HeaderMap,
) -> Result<Response, AppError> {
    let asset = asset_for_user(&state, &user, &asset_id).await?;
    let tile = tile.strip_suffix(".bin").unwrap_or(tile.as_str());
    if !level.chars().all(|ch| ch.is_ascii_digit()) || !tile.chars().all(|ch| ch.is_ascii_digit()) {
        return Err(AppError::Invalid("invalid spectrum tile path".to_owned()));
    }
    let relative = format!("spectrum/{level}/{tile}.bin");
    if asset.storage_backend == "object" {
        return object_redirect(&state, &asset, &relative).await;
    }
    let path = safe_asset_path(&state.config, &asset_id, &relative)?;
    serve_file(&path, &headers, "private, max-age=31536000, immutable").await
}

/// Serve the keyframe index.
///
/// # Errors
///
/// Returns not-found when keyframes have not been generated.
pub(crate) async fn keyframes(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(asset_id): Path<String>,
) -> Result<Response, AppError> {
    let asset = asset_for_user(&state, &user, &asset_id).await?;
    if asset.storage_backend == "object" {
        return object_redirect(&state, &asset, "keyframes.json").await;
    }
    let path = state.config.asset_dir(&asset_id).join("keyframes.json");
    serve_file(
        &path,
        &HeaderMap::new(),
        "private, max-age=31536000, immutable",
    )
    .await
}
