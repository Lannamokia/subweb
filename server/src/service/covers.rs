//! Project-isolated, normalized 16:9 cover images.

use std::path::PathBuf;

use crate::error::AppError;
use crate::state::AppState;

pub const WIDTH: u32 = 1280;
pub const HEIGHT: u32 = 720;
pub const MAX_BYTES: usize = 3 * 1024 * 1024;

fn path(state: &AppState, project_id: &str) -> Result<PathBuf, AppError> {
    uuid::Uuid::parse_str(project_id)
        .map_err(|_| AppError::Invalid("invalid project id".to_owned()))?;
    Ok(state
        .config
        .data_dir
        .join("covers")
        .join(format!("{project_id}.jpg")))
}

/// Normalize and save a project cover, returning its new cache version.
///
/// # Errors
/// Rejects invalid images and dimensions; propagates I/O and database errors.
pub async fn save(state: &AppState, project_id: &str, bytes: Vec<u8>) -> Result<i64, AppError> {
    if bytes.is_empty() || bytes.len() > MAX_BYTES {
        return Err(AppError::PayloadTooLarge);
    }
    let normalized = tokio::task::spawn_blocking(move || {
        let image = image::load_from_memory(&bytes)
            .map_err(|error| AppError::Invalid(format!("封面图片无法解码：{error}")))?;
        if image.width() != WIDTH || image.height() != HEIGHT {
            return Err(AppError::Invalid(format!(
                "封面必须为 {WIDTH}×{HEIGHT}（16:9）"
            )));
        }
        let mut output = Vec::new();
        let mut encoder = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut output, 90);
        encoder
            .encode_image(&image)
            .map_err(|error| AppError::Invalid(format!("封面编码失败：{error}")))?;
        Ok::<Vec<u8>, AppError>(output)
    })
    .await
    .map_err(|error| AppError::internal(format!("cover task failed: {error}")))??;

    let destination = path(state, project_id)?;
    let parent = destination
        .parent()
        .ok_or_else(|| AppError::internal("invalid cover path"))?;
    tokio::fs::create_dir_all(parent).await?;
    let temporary = parent.join(format!(".{project_id}.{}.tmp", uuid::Uuid::new_v4()));
    tokio::fs::write(&temporary, normalized).await?;
    tokio::fs::rename(&temporary, &destination).await?;

    let previous: i64 = crate::db_query_scalar!("SELECT cover_version FROM projects WHERE id = ?")
        .bind(project_id)
        .fetch_optional(&state.db.pool)
        .await?
        .ok_or_else(|| AppError::NotFound("project".to_owned()))?;
    let now = crate::auth::now_ms();
    let version = now.max(previous.saturating_add(1));
    crate::db_query!("UPDATE projects SET cover_version = ?, updated_at = ? WHERE id = ?")
        .bind(version)
        .bind(now)
        .bind(project_id)
        .execute(&state.db.pool)
        .await?;
    Ok(version)
}

/// Read a project cover.
///
/// # Errors
/// Returns an error for an invalid project id or when the cover cannot be read.
pub async fn read(state: &AppState, project_id: &str) -> Result<Vec<u8>, AppError> {
    let bytes = tokio::fs::read(path(state, project_id)?).await?;
    Ok(bytes)
}

pub fn remove(state: &AppState, project_id: &str) {
    if let Ok(path) = path(state, project_id) {
        let _ = std::fs::remove_file(path);
    }
}
