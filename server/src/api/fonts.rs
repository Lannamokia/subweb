//! Project-isolated custom font upload, listing, download and deletion.

use std::io::{Cursor, Read};

use axum::Json;
use axum::body::Body;
use axum::extract::{Extension, Multipart, Path, State};
use axum::http::{HeaderMap, HeaderValue, header};
use axum::response::Response;
use serde::Serialize;
use serde_json::{Value, json};

use crate::audit::ClientInfo;
use crate::auth::{CurrentUser, require_csrf};
use crate::error::AppError;
use crate::fonts::FontKind;
use crate::models::Role;
use crate::service::fonts::{self, ProjectFont};
use crate::state::AppState;

/// List project fonts.
///
/// # Errors
///
/// Returns forbidden for non-members.
pub(crate) async fn list(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(project_id): Path<String>,
) -> Result<Json<Vec<ProjectFont>>, AppError> {
    crate::auth::require_project(&state, &user, &project_id, Role::Viewer).await?;
    Ok(Json(fonts::list(&state, &project_id).await?))
}

fn filename_for(font: &ProjectFont) -> String {
    format!("font.{}", font.format)
}

fn font_response(bytes: &[u8], content_type: &'static str, filename: &str) -> Response {
    let mut response = Response::new(Body::from(bytes.to_vec()));
    let headers = response.headers_mut();
    headers.insert(header::CONTENT_TYPE, HeaderValue::from_static(content_type));
    headers.insert(
        header::CONTENT_LENGTH,
        HeaderValue::from_str(&bytes.len().to_string())
            .unwrap_or_else(|_| HeaderValue::from_static("0")),
    );
    headers.insert(
        header::CONTENT_DISPOSITION,
        HeaderValue::from_str(&format!("attachment; filename=\"{filename}\""))
            .unwrap_or_else(|_| HeaderValue::from_static("attachment")),
    );
    headers.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, max-age=3600"),
    );
    response
}

/// Download the original font file.
///
/// # Errors
///
/// Returns not-found for cross-project or unknown ids.
pub(crate) async fn content(
    State(state): State<AppState>,
    user: CurrentUser,
    Path((project_id, font_id)): Path<(String, String)>,
) -> Result<Response, AppError> {
    crate::auth::require_project(&state, &user, &project_id, Role::Viewer).await?;
    let font = fonts::get(&state, &project_id, &font_id).await?;
    let bytes = fonts::read_bytes(&state, &project_id, &font).await?;
    let content_type = match font.format.as_str() {
        "otf" => FontKind::Otf.mime(),
        "woff" => FontKind::Woff.mime(),
        "woff2" => FontKind::Woff2.mime(),
        _ => FontKind::Ttf.mime(),
    };
    Ok(font_response(&bytes, content_type, &filename_for(&font)))
}

/// Download a decoded SFNT representation for JASSUB.
///
/// # Errors
///
/// Returns invalid when the stored font cannot be decoded.
pub(crate) async fn sfnt(
    State(state): State<AppState>,
    user: CurrentUser,
    Path((project_id, font_id)): Path<(String, String)>,
) -> Result<Response, AppError> {
    crate::auth::require_project(&state, &user, &project_id, Role::Viewer).await?;
    let font = fonts::get(&state, &project_id, &font_id).await?;
    let bytes = fonts::read_bytes(&state, &project_id, &font).await?;
    let (sfnt, kind) = fonts::sfnt_for_preview(&project_id, &font, &bytes)?;
    Ok(font_response(
        &sfnt,
        match kind {
            FontKind::Otf => FontKind::Otf.mime(),
            _ => FontKind::Ttf.mime(),
        },
        &filename_for(&font),
    ))
}

/// Upload a project font.
///
/// # Errors
///
/// Returns forbidden for viewers, invalid for bad fonts and conflict for quota/duplicates.
pub(crate) async fn upload(
    State(state): State<AppState>,
    user: CurrentUser,
    headers: HeaderMap,
    Extension(client): Extension<ClientInfo>,
    Path(project_id): Path<String>,
    mut multipart: Multipart,
) -> Result<Json<ProjectFont>, AppError> {
    require_csrf(&headers, &user)?;
    crate::auth::require_project(&state, &user, &project_id, Role::Editor).await?;
    let mut filename = "font".to_owned();
    let mut bytes: Option<Vec<u8>> = None;
    while let Some(mut field) = multipart
        .next_field()
        .await
        .map_err(|err| AppError::Invalid(format!("invalid multipart body: {err}")))?
    {
        if field.name() != Some("file") && field.name() != Some("font") {
            continue;
        }
        if bytes.is_some() {
            continue;
        }
        if let Some(name) = field.file_name() {
            filename = name.to_owned();
        }
        let mut data = Vec::new();
        while let Some(chunk) = field
            .chunk()
            .await
            .map_err(|err| AppError::Invalid(format!("font upload stream: {err}")))?
        {
            if data.len().saturating_add(chunk.len()) > state.config.max_font_bytes {
                return Err(AppError::PayloadTooLarge);
            }
            data.extend_from_slice(&chunk);
        }
        bytes = Some(data);
    }
    let bytes = bytes.ok_or_else(|| {
        AppError::Invalid("multipart upload must contain a file field".to_owned())
    })?;
    let font = fonts::upload(&state, &user, &project_id, &filename, &bytes).await?;
    crate::audit::record(
        &state,
        &user,
        &project_id,
        &client,
        "font.upload",
        "font",
        &font.id,
        "ok",
        json!({
            "name": font.original_name,
            "size": font.size,
            "sha256": font.sha256,
        }),
    )
    .await;
    Ok(Json(font))
}

/// One skipped ZIP entry.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ZipSkipped {
    name: String,
    reason: String,
}

/// One failed ZIP entry.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ZipError {
    name: String,
    message: String,
}

/// ZIP font import result.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FontZipImportResult {
    total_entries: usize,
    font_entries: usize,
    imported: Vec<ProjectFont>,
    skipped: Vec<ZipSkipped>,
    errors: Vec<ZipError>,
}

fn is_font_entry(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    [".ttf", ".otf", ".woff", ".woff2"]
        .iter()
        .any(|extension| lower.ends_with(extension))
}

fn safe_entry_name(name: &str) -> bool {
    let normalized = name.replace('\\', "/");
    !normalized.starts_with('/')
        && !normalized
            .split('/')
            .any(|part| part == ".." || part.is_empty() && normalized.len() > 1)
}

/// Recursively import fonts from a ZIP (editor+).
///
/// # Errors
///
/// Returns forbidden for viewers, invalid for broken ZIPs and payload errors
/// when ZIP entry/uncompressed limits are exceeded.
#[expect(
    clippy::too_many_lines,
    reason = "per-entry ZIP policy is kept in one auditable loop"
)]
pub(crate) async fn import_zip(
    State(state): State<AppState>,
    user: CurrentUser,
    headers: HeaderMap,
    Extension(client): Extension<ClientInfo>,
    Path(project_id): Path<String>,
    mut multipart: Multipart,
) -> Result<Json<FontZipImportResult>, AppError> {
    require_csrf(&headers, &user)?;
    crate::auth::require_project(&state, &user, &project_id, Role::Editor).await?;
    let mut bytes: Option<Vec<u8>> = None;
    while let Some(mut field) = multipart
        .next_field()
        .await
        .map_err(|err| AppError::Invalid(format!("invalid multipart body: {err}")))?
    {
        if field.name() != Some("file") && field.name() != Some("zip") {
            continue;
        }
        if bytes.is_some() {
            continue;
        }
        let mut data = Vec::new();
        while let Some(chunk) = field
            .chunk()
            .await
            .map_err(|err| AppError::Invalid(format!("ZIP upload stream: {err}")))?
        {
            if data.len().saturating_add(chunk.len()) > state.config.max_font_zip_bytes {
                return Err(AppError::PayloadTooLarge);
            }
            data.extend_from_slice(&chunk);
        }
        bytes = Some(data);
    }
    let bytes = bytes
        .filter(|value| !value.is_empty())
        .ok_or_else(|| AppError::Invalid("multipart upload must contain a ZIP file".to_owned()))?;

    let mut archive = zip::ZipArchive::new(Cursor::new(bytes))
        .map_err(|err| AppError::Invalid(format!("ZIP 解析失败：{err}")))?;
    if archive.len() > state.config.max_font_zip_entries {
        return Err(AppError::PayloadTooLarge);
    }
    let mut declared_total = 0_u64;
    for index in 0..archive.len() {
        let Ok(file) = archive.by_index_raw(index) else {
            continue;
        };
        declared_total = declared_total.saturating_add(file.size());
        if declared_total
            > u64::try_from(state.config.max_font_zip_uncompressed_bytes).unwrap_or(u64::MAX)
        {
            return Err(AppError::PayloadTooLarge);
        }
    }

    let mut imported = Vec::new();
    let mut skipped = Vec::new();
    let mut errors = Vec::new();
    let mut font_entries = 0_usize;
    let total_entries = archive.len();
    for index in 0..total_entries {
        let (raw_name, is_dir, encrypted, declared) = {
            let Ok(raw) = archive.by_index_raw(index) else {
                errors.push(ZipError {
                    name: format!("entry-{index}"),
                    message: "ZIP 中央目录条目损坏".to_owned(),
                });
                continue;
            };
            (
                raw.name().to_owned(),
                raw.is_dir(),
                raw.encrypted(),
                raw.size(),
            )
        };
        let name = raw_name.replace('\\', "/");
        if is_dir {
            skipped.push(ZipSkipped {
                name,
                reason: "目录条目".to_owned(),
            });
            continue;
        }
        let lower = name.to_ascii_lowercase();
        if lower.starts_with("__macosx/") {
            skipped.push(ZipSkipped {
                name,
                reason: "macOS 资源叉".to_owned(),
            });
            continue;
        }
        if !is_font_entry(&name) {
            skipped.push(ZipSkipped {
                name,
                reason: "非字体文件".to_owned(),
            });
            continue;
        }
        font_entries += 1;
        if !safe_entry_name(&name) {
            skipped.push(ZipSkipped {
                name,
                reason: "非法路径".to_owned(),
            });
            continue;
        }
        if encrypted {
            errors.push(ZipError {
                name,
                message: "加密 ZIP 条目不支持".to_owned(),
            });
            continue;
        }
        if declared > u64::try_from(state.config.max_font_bytes).unwrap_or(u64::MAX) {
            errors.push(ZipError {
                name,
                message: format!("字体超过单文件上限 {} 字节", state.config.max_font_bytes),
            });
            continue;
        }
        let file = match archive.by_index(index) {
            Ok(file) => file,
            Err(error) => {
                errors.push(ZipError {
                    name,
                    message: format!("读取条目失败：{error}"),
                });
                continue;
            }
        };
        let mut data = Vec::new();
        let limit = u64::try_from(state.config.max_font_bytes)
            .unwrap_or(u64::MAX)
            .saturating_add(1);
        if let Err(error) = file.take(limit).read_to_end(&mut data) {
            errors.push(ZipError {
                name,
                message: format!("读取条目失败：{error}"),
            });
            continue;
        }
        if data.len() > state.config.max_font_bytes {
            errors.push(ZipError {
                name,
                message: format!("字体超过单文件上限 {} 字节", state.config.max_font_bytes),
            });
            continue;
        }
        match fonts::upload(&state, &user, &project_id, &name, &data).await {
            Ok(font) => imported.push(font),
            Err(AppError::Conflict(message)) if message.contains("相同字体内容") => {
                skipped.push(ZipSkipped {
                    name,
                    reason: "内容重复".to_owned(),
                });
            }
            Err(error) => errors.push(ZipError {
                name,
                message: error.to_string(),
            }),
        }
    }
    let result = FontZipImportResult {
        total_entries,
        font_entries,
        imported,
        skipped,
        errors,
    };
    crate::audit::record(
        &state,
        &user,
        &project_id,
        &client,
        "font.zip-import",
        "font",
        &project_id,
        "ok",
        json!({
            "totalEntries": result.total_entries,
            "fontEntries": result.font_entries,
            "imported": result.imported.len(),
            "skipped": result.skipped.len(),
            "errors": result.errors.len(),
        }),
    )
    .await;
    Ok(Json(result))
}

/// Delete a project font.
///
/// # Errors
///
/// Returns forbidden for viewers and not-found for cross-project ids.
pub(crate) async fn delete(
    State(state): State<AppState>,
    user: CurrentUser,
    headers: HeaderMap,
    Extension(client): Extension<ClientInfo>,
    Path((project_id, font_id)): Path<(String, String)>,
) -> Result<Json<Value>, AppError> {
    require_csrf(&headers, &user)?;
    crate::auth::require_project(&state, &user, &project_id, Role::Editor).await?;
    fonts::delete(&state, &project_id, &font_id).await?;
    crate::audit::record(
        &state,
        &user,
        &project_id,
        &client,
        "font.delete",
        "font",
        &font_id,
        "ok",
        json!({}),
    )
    .await;
    Ok(Json(json!({ "ok": true })))
}
