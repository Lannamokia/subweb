//! Project-level access audit and trusted client metadata.

use std::collections::HashMap;
use std::fmt::Write as _;
use std::net::SocketAddr;
use std::sync::{Arc, Mutex};

use axum::extract::ConnectInfo;
use axum::http::HeaderMap;
use serde::Serialize;
use serde_json::Value;
use sqlx::Row;
use uuid::Uuid;

use crate::auth::{CurrentUser, now_ms};
use crate::config::AppConfig;
use crate::error::AppError;
use crate::state::AppState;

/// Trusted client metadata captured by middleware.
#[derive(Debug, Clone, Default)]
pub struct ClientInfo {
    /// Best-effort client IP or `unknown`.
    pub ip: String,
    /// Sanitized/truncated User-Agent.
    pub user_agent: String,
}

/// Build client metadata following `TRUSTED_PROXY_HOPS`.
#[must_use]
pub fn client_info(
    config: &AppConfig,
    headers: &HeaderMap,
    address: Option<ConnectInfo<SocketAddr>>,
) -> ClientInfo {
    let forwarded = if config.trusted_proxy_hops == 0 {
        None
    } else {
        headers
            .get("x-forwarded-for")
            .and_then(|value| value.to_str().ok())
            .and_then(|value| {
                let chain = value
                    .split(',')
                    .map(str::trim)
                    .filter(|entry| !entry.is_empty())
                    .collect::<Vec<_>>();
                if chain.is_empty() {
                    return None;
                }
                let hops = config.trusted_proxy_hops.min(chain.len());
                let index = chain.len().saturating_sub(hops);
                chain
                    .get(index)
                    .map(|entry| entry.chars().take(64).collect::<String>())
            })
    };
    let ip = forwarded.unwrap_or_else(|| {
        address.map_or_else(|| "unknown".to_owned(), |value| value.0.ip().to_string())
    });
    let user_agent = headers
        .get("user-agent")
        .and_then(|value| value.to_str().ok())
        .map(|value| {
            value
                .chars()
                .filter(|character| !character.is_control())
                .take(256)
                .collect::<String>()
        })
        .unwrap_or_default();
    ClientInfo { ip, user_agent }
}

/// One audit row returned by the owner/admin API.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AuditEntry {
    /// Row id.
    pub id: String,
    /// Project id.
    pub project_id: String,
    /// User id.
    pub user_id: String,
    /// Display name resolved from users.
    pub user_name: String,
    /// Session hash prefix (not a secret).
    pub session_short: String,
    /// Action name.
    pub action: String,
    /// Target type.
    pub target_type: String,
    /// Target id.
    pub target_id: String,
    /// Result code.
    pub result: String,
    /// Client IP.
    pub ip: String,
    /// Sanitized User-Agent.
    pub user_agent: String,
    /// JSON metadata.
    pub metadata: Value,
    /// Unix milliseconds.
    pub created_at: i64,
}

/// Filters for audit listing/export.
#[derive(Debug, Clone, Default)]
pub struct AuditFilter {
    /// User id.
    pub user_id: Option<String>,
    /// Action.
    pub action: Option<String>,
    /// From Unix milliseconds.
    pub from: Option<i64>,
    /// To Unix milliseconds.
    pub to: Option<i64>,
    /// One-based page.
    pub page: i64,
    /// Page size.
    pub page_size: i64,
}

/// Audit page response.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AuditPage {
    /// Rows.
    pub items: Vec<AuditEntry>,
    /// Total matching rows.
    pub total: i64,
    /// One-based page.
    pub page: i64,
    /// Page size.
    pub page_size: i64,
}

async fn audit_enabled(state: &AppState, project_id: &str) -> Result<bool, AppError> {
    let value: Option<i64> =
        crate::db_query_scalar!("SELECT audit_enabled FROM projects WHERE id = ?")
            .bind(project_id)
            .fetch_optional(&state.db.pool)
            .await?;
    Ok(value.is_some_and(|value| value != 0))
}

/// Record an audit event when the project switch is enabled.
///
/// Failures are logged and never propagated so audit cannot block editing.
#[expect(
    clippy::too_many_arguments,
    reason = "audit rows are a fixed event schema"
)]
pub async fn record(
    state: &AppState,
    user: &CurrentUser,
    project_id: &str,
    client: &ClientInfo,
    action: &str,
    target_type: &str,
    target_id: &str,
    result: &str,
    metadata: Value,
) {
    match audit_enabled(state, project_id).await {
        Ok(true) => {}
        Ok(false) => return,
        Err(error) => {
            tracing::warn!(%error, %project_id, "audit switch lookup failed");
            return;
        }
    }
    let encoded = serde_json::to_string(&metadata).unwrap_or_else(|_| "{}".to_owned());
    let id = Uuid::new_v4().to_string();
    let now = now_ms();
    if let Err(error) = crate::db_query!(
        "INSERT INTO project_audit (id, project_id, user_id, session_hash, action, target_type, \
         target_id, result, ip, user_agent, metadata, created_at) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(id)
    .bind(project_id)
    .bind(&user.id)
    .bind(&user.session_hash)
    .bind(action)
    .bind(target_type)
    .bind(target_id)
    .bind(result)
    .bind(&client.ip)
    .bind(&client.user_agent)
    .bind(encoded)
    .bind(now)
    .execute(&state.db.pool)
    .await
    {
        tracing::warn!(%error, %project_id, %action, "audit insert failed");
    }
}

fn filter_sql(project_id: &str, filter: &AuditFilter, count: bool) -> (String, Vec<String>) {
    let mut values = vec![project_id.to_owned()];
    let mut sql = if count {
        "SELECT COUNT(*) FROM project_audit WHERE project_id = ?".to_owned()
    } else {
        "SELECT a.id, a.project_id, a.user_id, u.display_name AS user_name, a.session_hash, \
         a.action, a.target_type, a.target_id, a.result, a.ip, a.user_agent, a.metadata, a.created_at \
         FROM project_audit a LEFT JOIN users u ON u.id = a.user_id WHERE a.project_id = ?"
            .to_owned()
    };
    let prefix = if count { "project_audit." } else { "a." };
    if let Some(user_id) = &filter.user_id {
        let _ = write!(sql, " AND {prefix}user_id = ?");
        values.push(user_id.clone());
    }
    if let Some(action) = &filter.action {
        let _ = write!(sql, " AND {prefix}action = ?");
        values.push(action.clone());
    }
    if let Some(from) = filter.from {
        let _ = write!(sql, " AND {prefix}created_at >= ?");
        values.push(from.to_string());
    }
    if let Some(to) = filter.to {
        let _ = write!(sql, " AND {prefix}created_at <= ?");
        values.push(to.to_string());
    }
    if !count {
        sql.push_str(" ORDER BY a.created_at DESC LIMIT ? OFFSET ?");
    }
    (sql, values)
}

fn bind_text<'q>(
    mut query: sqlx::query::Query<'q, sqlx::Any, sqlx::any::AnyArguments<'q>>,
    values: &[String],
) -> sqlx::query::Query<'q, sqlx::Any, sqlx::any::AnyArguments<'q>> {
    for value in values {
        query = query.bind(value.clone());
    }
    query
}

/// List audit rows with filters and pagination.
///
/// # Errors
///
/// Returns an error when the queries fail.
pub async fn list(
    state: &AppState,
    project_id: &str,
    filter: &AuditFilter,
) -> Result<AuditPage, AppError> {
    let page = filter.page.max(1);
    let page_size = filter.page_size.clamp(1, 200);
    let (count_sql, count_values) = filter_sql(project_id, filter, true);
    let count_row = bind_text(
        crate::db_query!(crate::db::sql_for(&count_sql)).bind(project_id),
        &count_values[1..],
    )
    .fetch_one(&state.db.pool)
    .await?;
    let total: i64 = count_row.try_get(0)?;
    let (sql, values) = filter_sql(project_id, filter, false);
    let mut query = bind_text(
        crate::db_query!(crate::db::sql_for(&sql)).bind(project_id),
        &values[1..],
    );
    let offset = (page - 1).saturating_mul(page_size);
    query = query.bind(page_size).bind(offset);
    let rows = query.fetch_all(&state.db.pool).await?;
    let items = rows
        .iter()
        .map(|row| {
            let metadata = crate::service::text_field(row, "metadata")?;
            let metadata = serde_json::from_str(&metadata).unwrap_or(Value::Null);
            let session_hash = crate::service::text_field(row, "session_hash")?;
            Ok(AuditEntry {
                id: row.try_get("id")?,
                project_id: row.try_get("project_id")?,
                user_id: row.try_get("user_id")?,
                user_name: crate::service::opt_text_field(row, "user_name")?
                    .unwrap_or_else(|| "（已删除用户）".to_owned()),
                session_short: session_hash.chars().take(12).collect(),
                action: crate::service::text_field(row, "action")?,
                target_type: crate::service::text_field(row, "target_type")?,
                target_id: crate::service::text_field(row, "target_id")?,
                result: crate::service::text_field(row, "result")?,
                ip: crate::service::text_field(row, "ip")?,
                user_agent: crate::service::text_field(row, "user_agent")?,
                metadata,
                created_at: row.try_get("created_at")?,
            })
        })
        .collect::<Result<Vec<_>, AppError>>()?;
    Ok(AuditPage {
        items,
        total,
        page,
        page_size,
    })
}

/// Delete audit rows older than the configured retention.
///
/// # Errors
///
/// Returns an error when the delete fails.
pub async fn purge_old(state: &AppState, project_id: Option<&str>) -> Result<u64, AppError> {
    let cutoff = now_ms() - state.config.audit_retention_days * 24 * 3600 * 1000;
    let result = if let Some(project_id) = project_id {
        crate::db_query!("DELETE FROM project_audit WHERE project_id = ? AND created_at < ?",)
            .bind(project_id)
            .bind(cutoff)
            .execute(&state.db.pool)
            .await?
    } else {
        crate::db_query!("DELETE FROM project_audit WHERE created_at < ?")
            .bind(cutoff)
            .execute(&state.db.pool)
            .await?
    };
    Ok(result.rows_affected())
}

/// Periodically purge old audit rows for all projects.
pub async fn cleanup_loop(state: AppState) {
    let mut interval = tokio::time::interval(std::time::Duration::from_secs(6 * 3600));
    loop {
        tokio::select! {
            () = state.shutdown.cancelled() => break,
            _ = interval.tick() => {
                if let Err(error) = purge_old(&state, None).await {
                    tracing::warn!(%error, "audit retention cleanup failed");
                }
            }
        }
    }
}

const PLAYBACK_IDLE_MS: i64 = 120_000;
const PLAYBACK_MAX_MS: i64 = 12 * 3600 * 1000;

#[derive(Debug, Clone, Copy)]
struct PlaybackSession {
    started_at: i64,
    last_at: i64,
}

/// In-memory playback sessions used to bound audit heartbeats.
///
/// A session expires after two minutes without a heartbeat or after twelve
/// hours in total, so a disconnected browser cannot keep reporting playback
/// forever. The tracker is deliberately in-memory: losing it on restart only
/// forces the client to send a fresh `start`.
#[derive(Clone, Default)]
pub struct PlaybackTracker {
    entries: Arc<Mutex<HashMap<String, PlaybackSession>>>,
}

impl PlaybackTracker {
    /// Stable key for one user session in one project.
    #[must_use]
    pub fn key(project_id: &str, user_id: &str, session_hash: &str) -> String {
        format!("{project_id}\u{1f}{user_id}\u{1f}{session_hash}")
    }

    /// Begin a playback session, replacing any stale entry.
    pub fn start(&self, key: &str, now: i64) {
        let mut entries = self
            .entries
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        entries.insert(
            key.to_owned(),
            PlaybackSession {
                started_at: now,
                last_at: now,
            },
        );
        if entries.len() > 8192 {
            entries.retain(|_, session| now.saturating_sub(session.last_at) <= PLAYBACK_IDLE_MS);
        }
    }

    /// Refresh a session and report whether it is still valid.
    pub fn heartbeat(&self, key: &str, now: i64) -> bool {
        let mut entries = self
            .entries
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let Some(session) = entries.get_mut(key) else {
            return false;
        };
        let idle = now.saturating_sub(session.last_at);
        let total = now.saturating_sub(session.started_at);
        if idle > PLAYBACK_IDLE_MS || total > PLAYBACK_MAX_MS {
            entries.remove(key);
            return false;
        }
        session.last_at = now;
        true
    }

    /// End a session; unknown keys are a no-op.
    pub fn stop(&self, key: &str) {
        let mut entries = self
            .entries
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        entries.remove(key);
    }
}

impl AuditEntry {
    /// CSV row with stable field order.
    #[must_use]
    pub fn csv_row(&self) -> String {
        let fields = [
            self.id.clone(),
            self.project_id.clone(),
            self.user_id.clone(),
            self.user_name.clone(),
            self.session_short.clone(),
            self.action.clone(),
            self.target_type.clone(),
            self.target_id.clone(),
            self.result.clone(),
            self.ip.clone(),
            self.user_agent.clone(),
            self.metadata.to_string(),
            self.created_at.to_string(),
        ];
        fields
            .iter()
            .map(|value| format!("\"{}\"", value.replace('"', "\"\"")))
            .collect::<Vec<_>>()
            .join(",")
    }
}
