//! Browser S3 multipart direct upload: initiate, sign parts, complete, abort.

use std::time::Duration;

use axum::Json;
use axum::extract::{Path, State};
use axum::http::HeaderMap;
use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::Row;
use uuid::Uuid;

use crate::auth::{CurrentUser, now_ms, require_csrf};
use crate::error::AppError;
use crate::models::Role;
use crate::service::{profiles, safe_original_name};
use crate::state::AppState;
use crate::storage;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct InitiateBody {
    name: String,
    size: i64,
    #[serde(rename = "type", default)]
    content_type: String,
}

fn safe_extension(name: &str) -> String {
    let extension = std::path::Path::new(name)
        .extension()
        .and_then(std::ffi::OsStr::to_str)
        .map(str::to_ascii_lowercase)
        .unwrap_or_default();
    if extension.len() <= 10 && extension.chars().all(|ch| ch.is_ascii_alphanumeric()) {
        extension
    } else {
        "mp4".to_owned()
    }
}

fn part_count(size: i64, part_size: i64) -> u32 {
    if size <= 0 || part_size <= 0 {
        return 0;
    }
    u32::try_from((size + part_size - 1) / part_size).unwrap_or(u32::MAX)
}

async fn upload_client(state: &AppState) -> Result<storage::S3Client, AppError> {
    let config = storage::load_config(state).await?;
    config.client(
        state.http.clone(),
        Duration::from_secs(u64::try_from(state.config.s3_presign_ttl_secs).unwrap_or(900)),
    )
}

async fn require_object_project(
    state: &AppState,
    project_id: &str,
) -> Result<storage::StorageConfig, AppError> {
    let public = storage::load_public(state).await?;
    if !public.usable() {
        return Err(AppError::Conflict("对象存储未启用或配置不完整".to_owned()));
    }
    let backend = storage::project_backend(state, project_id).await?;
    if backend != "object" {
        return Err(AppError::Conflict(
            "项目未启用对象存储；请使用普通上传".to_owned(),
        ));
    }
    storage::load_config(state).await
}

/// Start a direct multipart upload.
///
/// # Errors
///
/// Returns forbidden/conflict/validation errors.
pub(crate) async fn initiate(
    State(state): State<AppState>,
    user: CurrentUser,
    headers: HeaderMap,
    Path(project_id): Path<String>,
    Json(body): Json<InitiateBody>,
) -> Result<Json<Value>, AppError> {
    require_csrf(&headers, &user)?;
    crate::auth::require_project(&state, &user, &project_id, Role::Editor).await?;
    let config = require_object_project(&state, &project_id).await?;
    if body.size <= 0
        || usize::try_from(body.size).unwrap_or(usize::MAX) > state.config.max_upload_bytes
    {
        return Err(AppError::PayloadTooLarge);
    }
    if body.name.trim().is_empty() {
        return Err(AppError::Invalid("文件名不能为空".to_owned()));
    }
    let id = Uuid::new_v4().to_string();
    let extension = safe_extension(&body.name);
    let original_name = safe_original_name(&body.name, &extension);
    let key = storage::join_key(
        &config.project_prefix(&project_id),
        &format!("uploads/{id}/source.{extension}"),
    );
    let part_size = i64::try_from(state.config.multipart_part_size).unwrap_or(8 * 1024 * 1024);
    let mut part_size = part_size.max(5 * 1024 * 1024);
    while part_count(body.size, part_size) > 10_000 {
        part_size = part_size.saturating_mul(2);
    }
    let client = config.client(
        state.http.clone(),
        Duration::from_secs(u64::try_from(state.config.s3_presign_ttl_secs).unwrap_or(900)),
    )?;
    let upload_id = client
        .create_multipart(&key, body.content_type.trim())
        .await?;
    let now = now_ms();
    let expires_at = now + state.config.multipart_upload_ttl_secs * 1000;
    let inserted = crate::db_query!(
        "INSERT INTO media_uploads (id, project_id, user_id, object_key, upload_id, part_size, \
         size, name, content_type, state, created_at, expires_at) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)",
    )
    .bind(&id)
    .bind(&project_id)
    .bind(&user.id)
    .bind(&key)
    .bind(&upload_id)
    .bind(part_size)
    .bind(body.size)
    .bind(&original_name)
    .bind(body.content_type.chars().take(255).collect::<String>())
    .bind(now)
    .bind(expires_at)
    .execute(&state.db.pool)
    .await;
    if let Err(error) = inserted {
        let _ = client.abort_multipart(&key, &upload_id).await;
        return Err(AppError::from(error));
    }
    Ok(Json(json!({
        "uploadId": id,
        "key": key,
        "partSize": part_size,
    })))
}

struct UploadRow {
    object_key: String,
    upload_id: String,
    part_size: i64,
    size: i64,
    name: String,
    state: String,
    expires_at: i64,
}

async fn load_upload(
    state: &AppState,
    project_id: &str,
    upload_id: &str,
    user: &CurrentUser,
) -> Result<UploadRow, AppError> {
    let row = crate::db_query!(
        "SELECT object_key, upload_id, part_size, size, name, state, expires_at \
         FROM media_uploads WHERE id = ? AND project_id = ? AND user_id = ?",
    )
    .bind(upload_id)
    .bind(project_id)
    .bind(&user.id)
    .fetch_optional(&state.db.pool)
    .await?
    .ok_or_else(|| AppError::NotFound("upload".to_owned()))?;
    Ok(UploadRow {
        object_key: crate::service::text_field(&row, "object_key")?,
        upload_id: crate::service::text_field(&row, "upload_id")?,
        part_size: row.try_get("part_size")?,
        size: row.try_get("size")?,
        name: crate::service::text_field(&row, "name")?,
        state: crate::service::text_field(&row, "state")?,
        expires_at: row.try_get("expires_at")?,
    })
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SignBody {
    part_numbers: Vec<u32>,
}

/// Presign part PUT URLs for an active upload.
///
/// # Errors
///
/// Returns conflict when the upload expired/completed and invalid for bad part numbers.
pub(crate) async fn sign(
    State(state): State<AppState>,
    user: CurrentUser,
    headers: HeaderMap,
    Path((project_id, upload_id)): Path<(String, String)>,
    Json(body): Json<SignBody>,
) -> Result<Json<Value>, AppError> {
    require_csrf(&headers, &user)?;
    crate::auth::require_project(&state, &user, &project_id, Role::Editor).await?;
    let upload = load_upload(&state, &project_id, &upload_id, &user).await?;
    if upload.state != "pending" || upload.expires_at < now_ms() {
        return Err(AppError::Conflict("上传已结束或已过期".to_owned()));
    }
    if body.part_numbers.is_empty() || body.part_numbers.len() > 100 {
        return Err(AppError::Invalid(
            "partNumbers 必须包含 1-100 项".to_owned(),
        ));
    }
    let total = part_count(upload.size, upload.part_size);
    let client = upload_client(&state).await?;
    let mut parts = Vec::with_capacity(body.part_numbers.len());
    for part_number in body.part_numbers {
        if part_number == 0 || part_number > total || part_number > 10_000 {
            return Err(AppError::Invalid(format!(
                "partNumber {part_number} 超出范围 1..={total}"
            )));
        }
        let (url, expires_at) =
            client.presign_upload_part(&upload.object_key, &upload.upload_id, part_number);
        parts.push(json!({
            "partNumber": part_number,
            "url": url,
            "expiresAt": expires_at,
        }));
    }
    Ok(Json(json!({ "parts": parts })))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CompletedPart {
    part_number: u32,
    etag: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CompleteBody {
    parts: Vec<CompletedPart>,
    size: i64,
    #[serde(default)]
    sha256: Option<String>,
}

async fn hash_file(path: &std::path::Path) -> Result<String, AppError> {
    use sha2::{Digest, Sha256};
    let bytes = tokio::fs::read(path).await?;
    Ok(hex::encode(Sha256::digest(&bytes)))
}

/// Complete a direct upload, verify size/hash, create the asset and enqueue.
///
/// # Errors
///
/// Returns conflict/validation/storage errors.
pub(crate) async fn complete(
    State(state): State<AppState>,
    user: CurrentUser,
    headers: HeaderMap,
    Path((project_id, upload_id)): Path<(String, String)>,
    Json(body): Json<CompleteBody>,
) -> Result<Json<Value>, AppError> {
    require_csrf(&headers, &user)?;
    crate::auth::require_project(&state, &user, &project_id, Role::Editor).await?;
    let upload = load_upload(&state, &project_id, &upload_id, &user).await?;
    if upload.state != "pending" || upload.expires_at < now_ms() {
        return Err(AppError::Conflict("上传已结束或已过期".to_owned()));
    }
    if body.size != upload.size {
        return Err(AppError::Invalid(
            "complete size 与 initiate 不一致".to_owned(),
        ));
    }
    let expected = part_count(upload.size, upload.part_size);
    if u32::try_from(body.parts.len()).unwrap_or(u32::MAX) != expected {
        return Err(AppError::Invalid(format!(
            "分片数量不匹配：期望 {expected}，收到 {}",
            body.parts.len()
        )));
    }
    let mut parts = body
        .parts
        .iter()
        .map(|part| (part.part_number, part.etag.trim().to_owned()))
        .collect::<Vec<_>>();
    parts.sort_by_key(|(number, _)| *number);
    let client = upload_client(&state).await?;
    client
        .complete_multipart(&upload.object_key, &upload.upload_id, &parts)
        .await?;

    let cleanup_key = upload.object_key.clone();
    let result = finish_complete(
        &state,
        &user,
        &project_id,
        &upload_id,
        &upload,
        body.sha256.as_deref(),
    )
    .await;
    if let Err(error) = result {
        let _ = client.delete_object(&cleanup_key).await;
        let _ = crate::db_query!(
            "UPDATE media_uploads SET state = 'failed', completed_at = ? WHERE id = ?",
        )
        .bind(now_ms())
        .bind(&upload_id)
        .execute(&state.db.pool)
        .await;
        return Err(error);
    }
    Ok(Json(json!({ "ok": true })))
}

async fn finish_complete(
    state: &AppState,
    user: &CurrentUser,
    project_id: &str,
    upload_id: &str,
    upload: &UploadRow,
    sha256: Option<&str>,
) -> Result<(), AppError> {
    let client = upload_client(state).await?;
    let size = client.object_size(&upload.object_key).await?;
    if i64::try_from(size).unwrap_or(i64::MAX) != upload.size {
        return Err(AppError::Invalid(format!(
            "对象大小 {size} 与声明 {} 不一致",
            upload.size
        )));
    }
    if let Some(expected) = sha256.filter(|value| !value.trim().is_empty()) {
        let temp = state.config.tmp_dir().join(format!("verify-{upload_id}"));
        let downloaded = client.download_to_file(&upload.object_key, &temp).await?;
        let actual = hash_file(&temp).await;
        let _ = tokio::fs::remove_file(&temp).await;
        let actual = actual?;
        if i64::try_from(downloaded).unwrap_or(i64::MAX) != upload.size {
            return Err(AppError::Invalid("下载校验大小不一致".to_owned()));
        }
        if actual.eq_ignore_ascii_case(expected.trim()) {
            tracing::info!(upload = %upload_id, "direct upload sha256 verified");
        } else {
            return Err(AppError::Invalid(
                "对象存储内容 SHA-256 与客户端声明不一致".to_owned(),
            ));
        }
    }

    let profile = profiles::default_enabled(state).await?;
    let hardware = *state.hardware.read().await;
    let policy = crate::media::transcode::effective_qsv_policy(
        profile.qsv_low_power,
        hardware.qsv_low_power,
    );
    let snapshot = profiles::snapshot(&profile)?;
    let asset_id = Uuid::new_v4().to_string();
    let now = now_ms();
    let mut tx = state.db.begin_write().await?;
    crate::db_query!(
        "INSERT INTO media_assets (id, project_id, kind, original_name, path, storage_backend, \
         object_key, transcoder_backend, duration_ms, width, height, fps, tracks, state, progress, \
         backend, error, transcode_profile_id, profile_name, profile_json, qsv_low_power, \
         qsv_low_power_used, renditions, created_at, updated_at) \
         VALUES (?, ?, 'video', ?, ?, 'object', ?, ?, 0, 0, 0, 0, '[]', 'queued', 0, 'pending', \
         NULL, ?, ?, ?, ?, 0, '[]', ?, ?)",
    )
    .bind(&asset_id)
    .bind(project_id)
    .bind(&upload.name)
    .bind(&upload.object_key)
    .bind(&upload.object_key)
    .bind(hardware.backend.as_str())
    .bind(&profile.id)
    .bind(&profile.name)
    .bind(snapshot)
    .bind(policy.as_str())
    .bind(now)
    .bind(now)
    .execute(&mut *tx)
    .await?;
    crate::service::set_active_media(&mut tx, project_id, &asset_id, now).await?;
    crate::db_query!(
        "UPDATE media_uploads SET state = 'completed', completed_at = ? WHERE id = ?",
    )
    .bind(now)
    .bind(upload_id)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    let _ = user;
    crate::media::queue::enqueue(state, project_id, &asset_id, "process").await?;
    Ok(())
}

/// Abort a direct upload.
///
/// # Errors
///
/// Returns storage/database errors.
pub(crate) async fn abort(
    State(state): State<AppState>,
    user: CurrentUser,
    headers: HeaderMap,
    Path((project_id, upload_id)): Path<(String, String)>,
) -> Result<Json<Value>, AppError> {
    require_csrf(&headers, &user)?;
    crate::auth::require_project(&state, &user, &project_id, Role::Editor).await?;
    let Some(row) = crate::db_query!(
        "SELECT object_key, upload_id, state FROM media_uploads \
         WHERE id = ? AND project_id = ? AND user_id = ?",
    )
    .bind(&upload_id)
    .bind(&project_id)
    .bind(&user.id)
    .fetch_optional(&state.db.pool)
    .await?
    else {
        return Ok(Json(json!({ "ok": true, "alreadyGone": true })));
    };
    let state_value: String = row.try_get("state")?;
    if state_value == "pending" {
        let key: String = crate::service::text_field(&row, "object_key")?;
        let s3_id: String = crate::service::text_field(&row, "upload_id")?;
        let client = upload_client(&state).await?;
        client.abort_multipart(&key, &s3_id).await?;
        crate::db_query!(
            "UPDATE media_uploads SET state = 'aborted', completed_at = ? WHERE id = ?",
        )
        .bind(now_ms())
        .bind(&upload_id)
        .execute(&state.db.pool)
        .await?;
    }
    Ok(Json(json!({ "ok": true })))
}

/// Abort expired pending uploads and clear rows.
///
/// # Errors
///
/// Returns an error when the database query fails.
pub async fn cleanup_expired(state: &AppState) -> Result<usize, AppError> {
    let rows = crate::db_query!(
        "SELECT id, object_key, upload_id FROM media_uploads \
         WHERE state = 'pending' AND expires_at < ? LIMIT 100",
    )
    .bind(now_ms())
    .fetch_all(&state.db.pool)
    .await?;
    let mut cleaned = 0;
    if rows.is_empty() {
        return Ok(0);
    }
    let Ok(client) = upload_client(state).await else {
        return Ok(0);
    };
    for row in rows {
        let id: String = row.try_get("id")?;
        let key = crate::service::text_field(&row, "object_key")?;
        let s3_id = crate::service::text_field(&row, "upload_id")?;
        let _ = client.abort_multipart(&key, &s3_id).await;
        let _ = client.delete_object(&key).await;
        let _ = crate::db_query!(
            "UPDATE media_uploads SET state = 'expired', completed_at = ? WHERE id = ?",
        )
        .bind(now_ms())
        .bind(&id)
        .execute(&state.db.pool)
        .await;
        cleaned += 1;
    }
    Ok(cleaned)
}

/// Periodic direct-upload cleanup.
pub async fn cleanup_loop(state: AppState) {
    let mut interval = tokio::time::interval(Duration::from_secs(3600));
    loop {
        tokio::select! {
            () = state.shutdown.cancelled() => break,
            _ = interval.tick() => {
                if let Ok(count) = cleanup_expired(&state).await {
                    if count > 0 {
                        tracing::info!(count, "expired direct uploads cleaned");
                    }
                }
            }
        }
    }
}

/// Abort pending uploads for a project (best effort).
pub async fn abort_project_uploads(state: &AppState, project_id: &str) -> usize {
    let rows = crate::db_query!(
        "SELECT id, object_key, upload_id FROM media_uploads \
         WHERE project_id = ? AND state = 'pending'",
    )
    .bind(project_id)
    .fetch_all(&state.db.pool)
    .await
    .unwrap_or_default();
    let Ok(client) = upload_client(state).await else {
        return 0;
    };
    let mut count = 0;
    for row in rows {
        let key = crate::service::text_field(&row, "object_key").unwrap_or_default();
        let s3_id = crate::service::text_field(&row, "upload_id").unwrap_or_default();
        if !key.is_empty() && !s3_id.is_empty() {
            let _ = client.abort_multipart(&key, &s3_id).await;
            count += 1;
        }
    }
    count
}
