//! Project attachment metadata and authenticated font/graphic bytes for JASSUB.

use axum::Json;
use axum::body::Body;
use axum::extract::{Path, State};
use axum::http::{HeaderValue, header};
use axum::response::Response;
use base64::Engine;
use base64::engine::general_purpose::{STANDARD, STANDARD_NO_PAD, URL_SAFE, URL_SAFE_NO_PAD};
use serde::Serialize;
use sqlx::Row;

use crate::auth::CurrentUser;
use crate::error::AppError;
use crate::models::Role;
use crate::state::AppState;

/// Attachment summary returned to the preview client.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachmentSummary {
    /// Attachment id.
    pub id: String,
    /// `font` or `graphic`.
    pub kind: String,
    /// Source filename/name.
    pub name: String,
    /// Decoded byte length when available.
    pub size: i64,
    /// Whether bytes can be served.
    pub available: bool,
    /// Why bytes cannot be served.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

fn decode_attachment(data: &str) -> Result<Vec<u8>, String> {
    let compact: String = data.chars().filter(|ch| !ch.is_whitespace()).collect();
    if compact.is_empty() {
        return Err("附件内容为空".to_owned());
    }
    for engine in [&STANDARD, &STANDARD_NO_PAD, &URL_SAFE, &URL_SAFE_NO_PAD] {
        if let Ok(bytes) = engine.decode(&compact) {
            if !bytes.is_empty() {
                return Ok(bytes);
            }
        }
    }
    Err("附件只保存了文件名引用或非 base64 内容，原始字体不可用".to_owned())
}

fn validate_bytes(kind: &str, bytes: &[u8]) -> Result<(), String> {
    if kind == "font" {
        crate::fonts::parse_font(bytes).map_err(|err| format!("解码后的附件字体不可用：{err}"))?;
        return Ok(());
    }
    if kind == "graphic"
        && !(bytes.starts_with(&[0x89, b'P', b'N', b'G']) || bytes.starts_with(&[0xFF, 0xD8, 0xFF]))
    {
        return Err("解码后的附件不是可识别的 PNG/JPEG 图像".to_owned());
    }
    Ok(())
}

fn mime_for(kind: &str, name: &str, bytes: &[u8]) -> &'static str {
    if kind == "graphic" {
        if bytes.starts_with(&[0x89, b'P', b'N', b'G']) {
            return "image/png";
        }
        if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
            return "image/jpeg";
        }
        return "application/octet-stream";
    }
    match std::path::Path::new(name)
        .extension()
        .and_then(std::ffi::OsStr::to_str)
        .map(str::to_ascii_lowercase)
        .as_deref()
    {
        Some("woff2") => "font/woff2",
        Some("woff") => "font/woff",
        Some("otf") => "font/otf",
        _ => "font/ttf",
    }
}

/// List attachments and whether their bytes are recoverable.
///
/// # Errors
///
/// Returns forbidden for non-members.
pub(crate) async fn list(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(project_id): Path<String>,
) -> Result<Json<Vec<AttachmentSummary>>, AppError> {
    crate::auth::require_project(&state, &user, &project_id, Role::Viewer).await?;
    let rows = crate::db_query!(
        "SELECT id, kind, name, data FROM attachments WHERE project_id = ? ORDER BY created_at ASC",
    )
    .bind(&project_id)
    .fetch_all(&state.db.pool)
    .await?;
    let mut attachments = Vec::new();
    for row in &rows {
        let id: String = row.try_get("id")?;
        let kind: String = row.try_get("kind")?;
        let name = crate::service::text_field(row, "name")?;
        let data = crate::service::text_field(row, "data")?;
        match decode_attachment(&data).and_then(|bytes| {
            validate_bytes(&kind, &bytes)?;
            Ok(bytes)
        }) {
            Ok(bytes) => attachments.push(AttachmentSummary {
                id,
                kind,
                name,
                size: i64::try_from(bytes.len()).unwrap_or(i64::MAX),
                available: true,
                reason: None,
            }),
            Err(reason) => attachments.push(AttachmentSummary {
                id,
                kind,
                name,
                size: 0,
                available: false,
                reason: Some(reason),
            }),
        }
    }
    Ok(Json(attachments))
}

/// Serve decoded attachment bytes.
///
/// # Errors
///
/// Returns not-found for unknown/unavailable attachments.
pub(crate) async fn content(
    State(state): State<AppState>,
    user: CurrentUser,
    Path((project_id, attachment_id)): Path<(String, String)>,
) -> Result<Response, AppError> {
    crate::auth::require_project(&state, &user, &project_id, Role::Viewer).await?;
    let row = crate::db_query!(
        "SELECT kind, name, data FROM attachments WHERE project_id = ? AND id = ?",
    )
    .bind(&project_id)
    .bind(&attachment_id)
    .fetch_optional(&state.db.pool)
    .await?
    .ok_or_else(|| AppError::NotFound("attachment".to_owned()))?;
    let kind: String = row.try_get("kind")?;
    let name = crate::service::text_field(&row, "name")?;
    let data = crate::service::text_field(&row, "data")?;
    let bytes = decode_attachment(&data)
        .and_then(|bytes| {
            validate_bytes(&kind, &bytes)?;
            Ok(bytes)
        })
        .map_err(AppError::Invalid)?;
    let mut response = Response::new(Body::from(bytes.clone()));
    let headers = response.headers_mut();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static(mime_for(&kind, &name, &bytes)),
    );
    headers.insert(
        header::CONTENT_LENGTH,
        HeaderValue::from_str(&bytes.len().to_string())
            .unwrap_or_else(|_| HeaderValue::from_static("0")),
    );
    headers.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, max-age=3600"),
    );
    Ok(response)
}
