//! Project-isolated custom font storage, validation and quota enforcement.

use std::path::{Path, PathBuf};

use serde::Serialize;
use sha2::{Digest, Sha256};
use sqlx::Row;
use uuid::Uuid;

use crate::auth::{CurrentUser, now_ms};
use crate::error::AppError;
use crate::fonts::{FontKind, ParsedFont, parse_font};
use crate::state::AppState;

/// Project font metadata exposed by the API.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectFont {
    /// Font id.
    pub id: String,
    /// Project id.
    pub project_id: String,
    /// Original display filename (never used as a path).
    pub original_name: String,
    /// Typographic family.
    pub family: Option<String>,
    /// Typographic subfamily.
    pub subfamily: Option<String>,
    /// `ttf|otf|woff|woff2`.
    pub format: String,
    /// Byte size.
    pub size: i64,
    /// SHA-256 of the uploaded bytes.
    pub sha256: String,
    /// Uploader user id.
    pub uploaded_by: String,
    /// Uploader display name.
    pub uploaded_by_name: String,
    /// Unix milliseconds.
    pub created_at: i64,
}

fn row_to_font(row: &sqlx::any::AnyRow) -> Result<ProjectFont, AppError> {
    Ok(ProjectFont {
        id: row.try_get("id")?,
        project_id: row.try_get("project_id")?,
        original_name: crate::service::text_field(row, "original_name")?,
        family: crate::service::opt_text_field(row, "family")?,
        subfamily: crate::service::opt_text_field(row, "subfamily")?,
        format: crate::service::text_field(row, "format")?,
        size: row.try_get("size")?,
        sha256: crate::service::text_field(row, "sha256")?,
        uploaded_by: row.try_get("uploaded_by")?,
        uploaded_by_name: crate::service::text_field(row, "uploaded_by_name")?,
        created_at: row.try_get("created_at")?,
    })
}

/// List project fonts for viewers.
///
/// # Errors
///
/// Returns an error when the query fails.
pub async fn list(state: &AppState, project_id: &str) -> Result<Vec<ProjectFont>, AppError> {
    let rows = crate::db_query!(
        "SELECT f.id, f.project_id, f.original_name, f.family, f.subfamily, f.format, f.size, \
         f.sha256, f.uploaded_by, u.display_name AS uploaded_by_name, f.created_at \
         FROM project_fonts f JOIN users u ON u.id = f.uploaded_by \
         WHERE f.project_id = ? ORDER BY f.created_at ASC",
    )
    .bind(project_id)
    .fetch_all(&state.db.pool)
    .await?;
    rows.iter().map(row_to_font).collect()
}

/// Load one font using both project id and font id.
///
/// # Errors
///
/// Returns not-found when the font does not belong to the project.
pub async fn get(
    state: &AppState,
    project_id: &str,
    font_id: &str,
) -> Result<ProjectFont, AppError> {
    let row = crate::db_query!(
        "SELECT f.id, f.project_id, f.original_name, f.family, f.subfamily, f.format, f.size, \
         f.sha256, f.uploaded_by, u.display_name AS uploaded_by_name, f.created_at \
         FROM project_fonts f JOIN users u ON u.id = f.uploaded_by \
         WHERE f.project_id = ? AND f.id = ?",
    )
    .bind(project_id)
    .bind(font_id)
    .fetch_optional(&state.db.pool)
    .await?
    .ok_or_else(|| AppError::NotFound("project font".to_owned()))?;
    row_to_font(&row)
}

fn display_name(input: &str) -> String {
    let cleaned = input.replace('\\', "/");
    let name = Path::new(&cleaned)
        .file_name()
        .and_then(std::ffi::OsStr::to_str)
        .unwrap_or("font");
    let name: String = name.chars().take(255).collect();
    if name.trim().is_empty() {
        "font".to_owned()
    } else {
        name
    }
}

fn valid_storage_name(name: &str) -> bool {
    !name.is_empty()
        && !name.contains('/')
        && !name.contains('\\')
        && name != "."
        && name != ".."
        && Path::new(name)
            .file_name()
            .and_then(std::ffi::OsStr::to_str)
            .is_some_and(|value| value == name)
}

fn font_path(state: &AppState, project_id: &str, storage_name: &str) -> Result<PathBuf, AppError> {
    if !valid_storage_name(storage_name) {
        return Err(AppError::internal("invalid stored font filename"));
    }
    Ok(state
        .config
        .project_fonts_dir(project_id)
        .join(storage_name))
}

/// Read font bytes from the project-isolated directory.
///
/// # Errors
///
/// Returns not-found for a missing file or an invalid storage name.
pub async fn read_bytes(
    state: &AppState,
    project_id: &str,
    font: &ProjectFont,
) -> Result<Vec<u8>, AppError> {
    let row =
        crate::db_query!("SELECT storage_name FROM project_fonts WHERE project_id = ? AND id = ?",)
            .bind(project_id)
            .bind(&font.id)
            .fetch_optional(&state.db.pool)
            .await?
            .ok_or_else(|| AppError::NotFound("project font".to_owned()))?;
    let storage_name = crate::service::text_field(&row, "storage_name")?;
    let path = font_path(state, project_id, &storage_name)?;
    tokio::fs::read(&path)
        .await
        .map_err(|_| AppError::NotFound("project font file".to_owned()))
}

/// Decode a WOFF/WOFF2 font to SFNT for JASSUB, leaving TTF/OTF unchanged.
///
/// # Errors
///
/// Returns invalid when the stored font cannot be parsed.
pub fn sfnt_for_preview(
    project_id: &str,
    font: &ProjectFont,
    bytes: &[u8],
) -> Result<(Vec<u8>, FontKind), AppError> {
    let parsed: ParsedFont = parse_font(bytes)
        .map_err(|err| AppError::Invalid(format!("字体「{}」不可用：{err}", font.original_name)))?;
    let _ = project_id;
    Ok((parsed.sfnt, parsed.kind))
}

/// Upload and persist a project font.
///
/// # Errors
///
/// Returns invalid for bad fonts, conflict for duplicate content/quota, and
/// forbidden for viewers.
#[expect(
    clippy::too_many_lines,
    reason = "upload enforces validation, quota, duplicate detection and file persistence atomically"
)]
pub async fn upload(
    state: &AppState,
    user: &CurrentUser,
    project_id: &str,
    filename: &str,
    bytes: &[u8],
) -> Result<ProjectFont, AppError> {
    if bytes.is_empty() {
        return Err(AppError::Invalid("字体文件为空".to_owned()));
    }
    if bytes.len() > state.config.max_font_bytes {
        return Err(AppError::PayloadTooLarge);
    }
    let parsed =
        parse_font(bytes).map_err(|err| AppError::Invalid(format!("字体校验失败：{err}")))?;
    let sha256 = hex::encode(Sha256::digest(bytes));
    let original_name = display_name(filename);
    let storage_name = format!("{}.{}", Uuid::new_v4(), parsed.kind.as_str());
    let now = now_ms();
    // A busy begin is transient and happens before anything is written, so it
    // is safe to retry; once `BEGIN IMMEDIATE` holds the write lock, later
    // statements cannot lose a race with another writer.
    let mut tx = crate::db::retry_busy(|| state.db.begin_write(), AppError::is_busy).await?;
    let count: i64 =
        crate::db_query_scalar!("SELECT COUNT(*) FROM project_fonts WHERE project_id = ?",)
            .bind(project_id)
            .fetch_one(&mut *tx)
            .await?;
    if usize::try_from(count).unwrap_or(usize::MAX) >= state.config.max_project_fonts {
        return Err(AppError::Conflict(format!(
            "项目字体数量已达到上限 {}",
            state.config.max_project_fonts
        )));
    }
    let total: i64 = crate::db_query_scalar!(
        "SELECT COALESCE(SUM(size), 0) FROM project_fonts WHERE project_id = ?",
    )
    .bind(project_id)
    .fetch_one(&mut *tx)
    .await?;
    let total = usize::try_from(total).unwrap_or(usize::MAX);
    if total.saturating_add(bytes.len()) > state.config.max_project_font_bytes {
        return Err(AppError::Conflict(format!(
            "项目字体总容量将超过上限 {} 字节",
            state.config.max_project_font_bytes
        )));
    }
    let duplicate = crate::db_query!(
        "SELECT id, original_name FROM project_fonts WHERE project_id = ? AND sha256 = ?",
    )
    .bind(project_id)
    .bind(&sha256)
    .fetch_optional(&mut *tx)
    .await?;
    if let Some(duplicate) = duplicate {
        let id: String = duplicate.try_get("id")?;
        let name = crate::service::text_field(&duplicate, "original_name")?;
        return Err(AppError::Conflict(format!(
            "同一项目已存在相同字体内容（{name}，id={id}）"
        )));
    }
    let id = Uuid::new_v4().to_string();
    crate::db_query!(
        "INSERT INTO project_fonts (id, project_id, original_name, storage_name, family, subfamily, \
         format, size, sha256, uploaded_by, created_at) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&id)
    .bind(project_id)
    .bind(&original_name)
    .bind(&storage_name)
    .bind(parsed.family.as_deref())
    .bind(parsed.subfamily.as_deref())
    .bind(parsed.kind.as_str())
    .bind(i64::try_from(bytes.len()).unwrap_or(i64::MAX))
    .bind(&sha256)
    .bind(&user.id)
    .bind(now)
    .execute(&mut *tx)
    .await
    .map_err(|err| {
        if is_unique_violation(&err) {
            AppError::Conflict("同一项目已存在相同字体内容".to_owned())
        } else {
            AppError::from(err)
        }
    })?;
    let dir = state.config.project_fonts_dir(project_id);
    tokio::fs::create_dir_all(&dir).await?;
    let path = font_path(state, project_id, &storage_name)?;
    if let Err(error) = tokio::fs::write(&path, bytes).await {
        let _ = tokio::fs::remove_file(&path).await;
        return Err(AppError::io(format!("cannot write font: {error}")));
    }
    if let Err(error) = tx.commit().await {
        let _ = tokio::fs::remove_file(&path).await;
        return Err(AppError::from(error));
    }
    Ok(ProjectFont {
        id,
        project_id: project_id.to_owned(),
        original_name,
        family: parsed.family,
        subfamily: parsed.subfamily,
        format: parsed.kind.as_str().to_owned(),
        size: i64::try_from(bytes.len()).unwrap_or(i64::MAX),
        sha256,
        uploaded_by: user.id.clone(),
        uploaded_by_name: user.display_name.clone(),
        created_at: now,
    })
}

/// Delete a project font and its isolated file.
///
/// # Errors
///
/// Returns not-found for unknown/cross-project ids.
pub async fn delete(state: &AppState, project_id: &str, font_id: &str) -> Result<(), AppError> {
    let row =
        crate::db_query!("SELECT storage_name FROM project_fonts WHERE project_id = ? AND id = ?",)
            .bind(project_id)
            .bind(font_id)
            .fetch_optional(&state.db.pool)
            .await?
            .ok_or_else(|| AppError::NotFound("project font".to_owned()))?;
    let storage_name = crate::service::text_field(&row, "storage_name")?;
    crate::db_query!("DELETE FROM project_fonts WHERE project_id = ? AND id = ?")
        .bind(project_id)
        .bind(font_id)
        .execute(&state.db.pool)
        .await?;
    if let Ok(path) = font_path(state, project_id, &storage_name) {
        let _ = tokio::fs::remove_file(path).await;
    }
    Ok(())
}

/// Remove all font files for a deleted project.
pub fn remove_project_fonts(state: &AppState, project_id: &str) {
    let dir = state.config.project_fonts_dir(project_id);
    if dir.exists() {
        if let Err(error) = std::fs::remove_dir_all(&dir) {
            tracing::warn!(%error, %project_id, "cannot remove project font directory");
        }
    }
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
