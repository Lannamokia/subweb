//! Project security switches, watermark tokens, screenshot decoding and audit APIs.

use std::time::Duration;

use axum::Json;
use axum::extract::{Extension, Multipart, Path, Query, State};
use axum::http::{HeaderMap, HeaderValue, header};
use axum::response::{IntoResponse, Response};
use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::Row;

use crate::audit::{AuditEntry, AuditFilter, ClientInfo};
use crate::auth::{CurrentUser, now_ms, require_csrf};
use crate::error::AppError;
use crate::models::Role;
use crate::service::watermark::{self, DecodedWatermark, IssuedWatermarkToken};
use crate::state::AppState;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SettingsPatch {
    watermark_enabled: Option<bool>,
    audit_enabled: Option<bool>,
}

/// Update project watermark/audit switches (owner or administrator).
///
/// # Errors
///
/// Returns forbidden for editors/viewers and invalid for empty patches.
pub(crate) async fn patch_settings(
    State(state): State<AppState>,
    user: CurrentUser,
    headers: HeaderMap,
    Extension(client): Extension<ClientInfo>,
    Path(project_id): Path<String>,
    Json(body): Json<SettingsPatch>,
) -> Result<Json<Value>, AppError> {
    require_csrf(&headers, &user)?;
    crate::service::operations::ensure_manager(&state, &user, &project_id).await?;
    if body.watermark_enabled.is_none() && body.audit_enabled.is_none() {
        return Err(AppError::Invalid(
            "watermarkEnabled or auditEnabled is required".to_owned(),
        ));
    }
    let row =
        crate::db_query!("SELECT watermark_enabled, audit_enabled FROM projects WHERE id = ?",)
            .bind(&project_id)
            .fetch_optional(&state.db.pool)
            .await?
            .ok_or_else(|| AppError::NotFound("project".to_owned()))?;
    let old_watermark = row.try_get::<i64, _>("watermark_enabled")? != 0;
    let old_audit = row.try_get::<i64, _>("audit_enabled")? != 0;
    let watermark = body.watermark_enabled.unwrap_or(old_watermark);
    let audit = body.audit_enabled.unwrap_or(old_audit);
    if old_audit && (watermark != old_watermark || audit != old_audit) {
        crate::audit::record(
            &state,
            &user,
            &project_id,
            &client,
            "settings.update",
            "project",
            &project_id,
            "ok",
            json!({
                "watermarkEnabled": { "from": old_watermark, "to": watermark },
                "auditEnabled": { "from": old_audit, "to": audit },
            }),
        )
        .await;
    }
    crate::db_query!(
        "UPDATE projects SET watermark_enabled = ?, audit_enabled = ?, updated_at = ? WHERE id = ?",
    )
    .bind(i64::from(i32::from(watermark)))
    .bind(i64::from(i32::from(audit)))
    .bind(now_ms())
    .bind(&project_id)
    .execute(&state.db.pool)
    .await?;
    Ok(Json(json!({
        "watermarkEnabled": watermark,
        "auditEnabled": audit,
    })))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TokenRequest {
    viewport_width: i64,
    viewport_height: i64,
    #[serde(default = "default_dpr")]
    dpr: f64,
}

fn default_dpr() -> f64 {
    1.0
}

/// Issue a watermark token for the current session.
///
/// # Errors
///
/// Returns conflict when watermarking is disabled and rate-limited on abuse.
pub(crate) async fn issue_token(
    State(state): State<AppState>,
    user: CurrentUser,
    headers: HeaderMap,
    Path(project_id): Path<String>,
    Json(body): Json<TokenRequest>,
) -> Result<Json<IssuedWatermarkToken>, AppError> {
    require_csrf(&headers, &user)?;
    crate::auth::require_project(&state, &user, &project_id, Role::Viewer).await?;
    let key = format!("{project_id}:{}", user.id);
    if !state
        .watermark_limiter
        .check(&key, 60, Duration::from_secs(60))
    {
        return Err(AppError::RateLimited);
    }
    Ok(Json(
        watermark::issue_token(
            &state,
            &user,
            &project_id,
            body.viewport_width,
            body.viewport_height,
            body.dpr,
        )
        .await?,
    ))
}

/// Decode an uploaded screenshot (owner or administrator).
///
/// # Errors
///
/// Returns invalid for unsupported images, payload-too-large for oversized
/// uploads and rate-limited on abuse.
pub(crate) async fn decode(
    State(state): State<AppState>,
    user: CurrentUser,
    headers: HeaderMap,
    Extension(client): Extension<ClientInfo>,
    Path(project_id): Path<String>,
    mut multipart: Multipart,
) -> Result<Json<DecodedWatermark>, AppError> {
    require_csrf(&headers, &user)?;
    crate::service::operations::ensure_manager(&state, &user, &project_id).await?;
    let key = format!("{project_id}:{}", user.id);
    if !state
        .screenshot_limiter
        .check(&key, 10, Duration::from_secs(60))
    {
        return Err(AppError::RateLimited);
    }
    let mut filename = "screenshot".to_owned();
    let mut bytes: Option<Vec<u8>> = None;
    while let Some(mut field) = multipart
        .next_field()
        .await
        .map_err(|err| AppError::Invalid(format!("invalid multipart body: {err}")))?
    {
        if field.name() != Some("file") && field.name() != Some("screenshot") {
            continue;
        }
        if bytes.is_some() {
            continue;
        }
        if let Some(name) = field.file_name() {
            filename = name.chars().take(120).collect();
        }
        let mut data = Vec::new();
        while let Some(chunk) = field
            .chunk()
            .await
            .map_err(|err| AppError::Invalid(format!("screenshot stream: {err}")))?
        {
            if data.len().saturating_add(chunk.len()) > state.config.max_screenshot_bytes {
                return Err(AppError::PayloadTooLarge);
            }
            data.extend_from_slice(&chunk);
        }
        bytes = Some(data);
    }
    let bytes = bytes.filter(|value| !value.is_empty()).ok_or_else(|| {
        AppError::Invalid("multipart upload must contain a file field".to_owned())
    })?;
    let timeout = Duration::from_secs(state.config.screenshot_decode_timeout_secs);
    let decoded = if let Ok(result) = tokio::time::timeout(
        timeout,
        watermark::decode_screenshot(&state, &project_id, bytes),
    )
    .await
    {
        result?
    } else {
        crate::audit::record(
            &state,
            &user,
            &project_id,
            &client,
            "watermark.decode",
            "screenshot",
            &filename,
            "timeout",
            json!({ "error": "decode timeout" }),
        )
        .await;
        return Err(AppError::Invalid(
            "截图解码超时，请缩小截图后重试".to_owned(),
        ));
    };
    crate::audit::record(
        &state,
        &user,
        &project_id,
        &client,
        "watermark.decode",
        "screenshot",
        &filename,
        if decoded.success {
            "ok"
        } else {
            "not-detected"
        },
        json!({
            "success": decoded.success,
            "confidence": decoded.confidence,
            "correlation": decoded.correlation,
            "imageSha256": decoded.image_sha256,
        }),
    )
    .await;
    Ok(Json(decoded))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AuditQuery {
    user_id: Option<String>,
    action: Option<String>,
    from: Option<i64>,
    to: Option<i64>,
    #[serde(default)]
    page: Option<i64>,
    #[serde(default)]
    page_size: Option<i64>,
}

impl AuditQuery {
    fn filter(&self) -> AuditFilter {
        AuditFilter {
            user_id: self
                .user_id
                .as_ref()
                .map(|value| value.trim().to_owned())
                .filter(|value| !value.is_empty()),
            action: self
                .action
                .as_ref()
                .map(|value| value.trim().to_owned())
                .filter(|value| !value.is_empty()),
            from: self.from,
            to: self.to,
            page: self.page.unwrap_or(1).max(1),
            page_size: self.page_size.unwrap_or(50).clamp(1, 200),
        }
    }
}

fn csv_escape(value: &str) -> String {
    let guarded = if value.starts_with(['=', '+', '-', '@', '\t', '\r']) {
        format!("'{value}")
    } else {
        value.to_owned()
    };
    format!("\"{}\"", guarded.replace('"', "\"\""))
}

fn audit_csv(entries: &[AuditEntry]) -> String {
    let mut output = String::from("\u{feff}");
    output.push_str(
        "id,projectId,userId,userName,session,action,targetType,targetId,result,ip,userAgent,metadata,createdAt\n",
    );
    for entry in entries {
        let fields = [
            entry.id.clone(),
            entry.project_id.clone(),
            entry.user_id.clone(),
            entry.user_name.clone(),
            entry.session_short.clone(),
            entry.action.clone(),
            entry.target_type.clone(),
            entry.target_id.clone(),
            entry.result.clone(),
            entry.ip.clone(),
            entry.user_agent.clone(),
            entry.metadata.to_string(),
            entry.created_at.to_string(),
        ];
        output.push_str(
            &fields
                .iter()
                .map(|value| csv_escape(value))
                .collect::<Vec<_>>()
                .join(","),
        );
        output.push('\n');
    }
    output
}

/// List audit rows with filters and pagination (owner or administrator).
///
/// # Errors
///
/// Returns forbidden for non-owners.
pub(crate) async fn list_audit(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(project_id): Path<String>,
    Query(query): Query<AuditQuery>,
) -> Result<Json<crate::audit::AuditPage>, AppError> {
    crate::service::operations::ensure_manager(&state, &user, &project_id).await?;
    Ok(Json(
        crate::audit::list(&state, &project_id, &query.filter()).await?,
    ))
}

/// Export matching audit rows as CSV (owner or administrator).
///
/// # Errors
///
/// Returns forbidden for non-owners.
pub(crate) async fn audit_csv_export(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(project_id): Path<String>,
    Query(query): Query<AuditQuery>,
) -> Result<Response, AppError> {
    crate::service::operations::ensure_manager(&state, &user, &project_id).await?;
    let mut filter = query.filter();
    filter.page = 1;
    filter.page_size = 200;
    let mut entries = Vec::new();
    for page in 1..=50 {
        filter.page = page;
        let chunk = crate::audit::list(&state, &project_id, &filter).await?;
        let total = chunk.total;
        entries.extend(chunk.items);
        if i64::try_from(entries.len()).unwrap_or(i64::MAX) >= total {
            break;
        }
    }
    let body = audit_csv(&entries);
    let mut response = body.into_response();
    let headers = response.headers_mut();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("text/csv; charset=utf-8"),
    );
    headers.insert(
        header::CONTENT_DISPOSITION,
        HeaderValue::from_static("attachment; filename=\"subweb-audit.csv\""),
    );
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    Ok(response)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PurgeRequest {
    before_ms: Option<i64>,
}

/// Delete audit rows older than retention or an explicit cutoff.
///
/// # Errors
///
/// Returns forbidden for non-owners.
pub(crate) async fn purge_audit(
    State(state): State<AppState>,
    user: CurrentUser,
    headers: HeaderMap,
    Extension(client): Extension<ClientInfo>,
    Path(project_id): Path<String>,
    Json(body): Json<PurgeRequest>,
) -> Result<Json<Value>, AppError> {
    require_csrf(&headers, &user)?;
    crate::service::operations::ensure_manager(&state, &user, &project_id).await?;
    let cutoff = body
        .before_ms
        .unwrap_or_else(|| now_ms() - state.config.audit_retention_days * 24 * 3600 * 1000);
    let result =
        crate::db_query!("DELETE FROM project_audit WHERE project_id = ? AND created_at < ?",)
            .bind(&project_id)
            .bind(cutoff)
            .execute(&state.db.pool)
            .await?;
    let deleted = result.rows_affected();
    crate::audit::record(
        &state,
        &user,
        &project_id,
        &client,
        "audit.purge",
        "audit",
        &project_id,
        "ok",
        json!({ "beforeMs": cutoff, "deleted": deleted }),
    )
    .await;
    Ok(Json(json!({ "ok": true, "deleted": deleted })))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PlaybackRequest {
    event: String,
    #[serde(default)]
    position_ms: i64,
    line_id: Option<String>,
}

/// Record playback start/heartbeat/stop events.
///
/// Audit failures never block playback; invalid heartbeat state returns a
/// conflict so the client stops reporting.
///
/// # Errors
///
/// Returns invalid for unknown events and conflict for stale heartbeats.
pub(crate) async fn playback(
    State(state): State<AppState>,
    user: CurrentUser,
    headers: HeaderMap,
    Extension(client): Extension<ClientInfo>,
    Path(project_id): Path<String>,
    Json(body): Json<PlaybackRequest>,
) -> Result<Json<Value>, AppError> {
    require_csrf(&headers, &user)?;
    crate::auth::require_project(&state, &user, &project_id, Role::Viewer).await?;
    let event = body.event.trim().to_ascii_lowercase();
    if !matches!(event.as_str(), "start" | "heartbeat" | "stop") {
        return Err(AppError::Invalid(
            "event must be start, heartbeat or stop".to_owned(),
        ));
    }
    let key = crate::audit::PlaybackTracker::key(&project_id, &user.id, &user.session_hash);
    let now = now_ms();
    let active = match event.as_str() {
        "start" => {
            state.playback.start(&key, now);
            true
        }
        "heartbeat" => state.playback.heartbeat(&key, now),
        _ => {
            state.playback.stop(&key);
            true
        }
    };
    if !active {
        return Err(AppError::Conflict(
            "playback session expired; send start before heartbeat".to_owned(),
        ));
    }
    crate::audit::record(
        &state,
        &user,
        &project_id,
        &client,
        &format!("playback.{event}"),
        "playback",
        body.line_id.as_deref().unwrap_or(""),
        "ok",
        json!({ "positionMs": body.position_ms.max(0) }),
    )
    .await;
    Ok(Json(json!({ "ok": true })))
}

#[cfg(test)]
mod tests {
    use super::csv_escape;

    #[test]
    fn csv_escape_quotes_and_guards_formulas() {
        assert_eq!(csv_escape("plain"), "\"plain\"");
        assert_eq!(csv_escape("a\"b"), "\"a\"\"b\"");
        assert_eq!(csv_escape("=1+1"), "\"'=1+1\"");
        assert_eq!(csv_escape("+cmd"), "\"'+cmd\"");
        assert_eq!(csv_escape("@user"), "\"'@user\"");
        assert_eq!(csv_escape("-2"), "\"'-2\"");
    }
}
