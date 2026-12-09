//! Runtime transcoder backend settings and persisted hardware probes.

use std::str::FromStr;
use std::time::Duration;

use serde::Serialize;
use sqlx::Row;

use crate::auth::now_ms;
use crate::config::{AppConfig, TranscoderBackend};
use crate::error::AppError;
use crate::media::transcode::{Encoder, probe_encoder};
use crate::models::QsvLowPower;
use crate::state::AppState;

/// Mutable deployment settings that apply to new media jobs.
#[derive(Debug, Clone, Copy)]
pub struct RuntimeSettings {
    /// Requested backend (auto or explicit).
    pub backend: TranscoderBackend,
    /// QSV low-power policy.
    pub qsv_low_power: QsvLowPower,
}

impl RuntimeSettings {
    /// Values from environment configuration.
    #[must_use]
    pub const fn from_config(config: &AppConfig) -> Self {
        Self {
            backend: config.transcoder_backend,
            qsv_low_power: config.qsv_low_power,
        }
    }
}

/// Load persisted settings, falling back to environment values.
///
/// # Errors
///
/// Returns an error when the database query fails.
pub async fn load_settings(state: &AppState) -> Result<RuntimeSettings, AppError> {
    let rows = crate::db_query!(
        "SELECT setting_key, value FROM app_settings WHERE setting_key IN \
         ('transcoder.backend', 'transcoder.qsv_low_power')",
    )
    .fetch_all(&state.db.pool)
    .await?;
    let mut settings = RuntimeSettings::from_config(&state.config);
    for row in &rows {
        let key = crate::service::text_field(row, "setting_key")?;
        let value = crate::service::text_field(row, "value")?;
        if key == "transcoder.backend" {
            if let Ok(backend) = TranscoderBackend::from_str(&value) {
                settings.backend = backend;
            }
        } else if key == "transcoder.qsv_low_power" {
            if let Ok(policy) = QsvLowPower::parse(&value) {
                settings.qsv_low_power = policy;
            }
        }
    }
    Ok(settings)
}

/// Persist settings and update the in-process cache.
///
/// # Errors
///
/// Returns an error when the database write fails.
pub async fn save_settings(
    state: &AppState,
    backend: TranscoderBackend,
    qsv_low_power: QsvLowPower,
) -> Result<(), AppError> {
    let now = now_ms();
    let mut tx = state.db.begin_write().await?;
    for (key, value) in [
        ("transcoder.backend", backend.as_str()),
        ("transcoder.qsv_low_power", qsv_low_power.as_str()),
    ] {
        crate::db_query!("DELETE FROM app_settings WHERE setting_key = ?")
            .bind(key)
            .execute(&mut *tx)
            .await?;
        crate::db_query!(
            "INSERT INTO app_settings (setting_key, value, updated_at) VALUES (?, ?, ?)",
        )
        .bind(key)
        .bind(value)
        .bind(now)
        .execute(&mut *tx)
        .await?;
    }
    tx.commit().await?;
    *state.hardware.write().await = RuntimeSettings {
        backend,
        qsv_low_power,
    };
    Ok(())
}

/// Effective config for a new job: environment plus persisted overrides.
#[must_use]
pub fn effective_config(config: &AppConfig, settings: RuntimeSettings) -> AppConfig {
    let mut effective = config.clone();
    effective.transcoder_backend = settings.backend;
    effective.qsv_low_power = settings.qsv_low_power;
    effective
}

/// One backend result exposed by the hardware API.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HardwareBackendStatus {
    /// Stable backend id.
    pub backend: &'static str,
    /// `FFmpeg` encoder name.
    pub encoder: &'static str,
    /// Whether a real encode probe has run.
    pub probed: bool,
    /// Availability; null when never probed.
    pub available: Option<bool>,
    /// QSV low-power availability; null for other backends.
    pub low_power: Option<bool>,
    /// Diagnostic text.
    pub detail: Option<String>,
}

/// Hardware status response.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HardwareStatus {
    /// Configured backend.
    pub configured_backend: &'static str,
    /// Configured QSV low-power policy.
    pub configured_qsv_low_power: &'static str,
    /// Latest real probe timestamp.
    pub probed_at: Option<i64>,
    /// All four backends.
    pub backends: Vec<HardwareBackendStatus>,
    /// Last actual job backend.
    pub last_used: Option<LastUsed>,
}

/// Last actual backend used by a finished/started job.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LastUsed {
    /// Backend id.
    pub backend: String,
    /// Whether QSV low-power was used.
    pub low_power: bool,
    /// Last update timestamp.
    pub at: i64,
}

const BACKENDS: [(&str, &str, Encoder); 4] = [
    ("nvenc", "h264_nvenc", Encoder::Nvenc),
    ("qsv", "h264_qsv", Encoder::Qsv),
    ("vaapi", "h264_vaapi", Encoder::Vaapi),
    ("cpu", "libx264", Encoder::Cpu),
];

/// Build the current hardware status from database rows and runtime settings.
///
/// # Errors
///
/// Returns an error when a query fails.
pub async fn status(state: &AppState) -> Result<HardwareStatus, AppError> {
    let settings = *state.hardware.read().await;
    let rows = crate::db_query!(
        "SELECT backend, encoder, probed, available, low_power, detail, probed_at \
         FROM hardware_probes",
    )
    .fetch_all(&state.db.pool)
    .await?;
    let mut backends = Vec::with_capacity(4);
    let mut probed_at: Option<i64> = None;
    for (backend, encoder, _) in BACKENDS {
        let row = rows
            .iter()
            .find(|row| row.try_get::<String, _>("backend").ok().as_deref() == Some(backend));
        let (probed, available, low_power, detail) = if let Some(row) = row {
            let at: Option<i64> = row.try_get("probed_at")?;
            if let Some(value) = at {
                probed_at = Some(probed_at.map_or(value, |current| current.max(value)));
            }
            (
                row.try_get::<i64, _>("probed")? != 0,
                row.try_get::<Option<i64>, _>("available")?
                    .map(|value| value != 0),
                row.try_get::<Option<i64>, _>("low_power")?
                    .map(|value| value != 0),
                crate::service::opt_text_field(row, "detail")?,
            )
        } else {
            (false, None, None, None)
        };
        backends.push(HardwareBackendStatus {
            backend,
            encoder,
            probed,
            available,
            low_power: if backend == "qsv" { low_power } else { None },
            detail,
        });
    }
    let last = crate::db_query!(
        "SELECT backend, qsv_low_power_used, updated_at FROM media_assets \
         WHERE backend NOT IN ('none', 'pending') ORDER BY updated_at DESC LIMIT 1",
    )
    .fetch_optional(&state.db.pool)
    .await?;
    let last_used = last.as_ref().and_then(|row| {
        let backend: String = row.try_get("backend").ok()?;
        if !BACKENDS.iter().any(|(id, _, _)| *id == backend) {
            return None;
        }
        Some(LastUsed {
            backend,
            low_power: row.try_get::<i64, _>("qsv_low_power_used").unwrap_or(0) != 0,
            at: row.try_get("updated_at").ok()?,
        })
    });
    Ok(HardwareStatus {
        configured_backend: settings.backend.as_str(),
        configured_qsv_low_power: settings.qsv_low_power.as_str(),
        probed_at,
        backends,
        last_used,
    })
}

/// Probe every backend with a real one-frame encode and persist the results.
///
/// # Errors
///
/// Returns an error only when the database write fails; individual backend
/// failures are stored as diagnostics.
pub async fn probe_all(state: &AppState) -> Result<HardwareStatus, AppError> {
    let timeout = Duration::from_secs(state.config.media_timeout_secs.min(30));
    let mut results = Vec::with_capacity(4);
    for (backend, encoder, kind) in BACKENDS {
        let (available, low_power, detail) = if kind == Encoder::Qsv {
            let normal = probe_encoder(&state.config, kind, false, timeout, None).await;
            let low = probe_encoder(&state.config, kind, true, timeout, None).await;
            let available = normal.is_ok() || low.is_ok();
            let detail = match (&normal, &low) {
                (Ok(()), Ok(())) => "h264_qsv 普通与 low_power 编码均通过".to_owned(),
                (Ok(()), Err(error)) => {
                    format!("h264_qsv 普通编码通过；low_power 不可用：{error}")
                }
                (Err(error), Ok(())) => {
                    format!("h264_qsv low_power 通过；普通模式失败：{error}")
                }
                (Err(normal_error), Err(low_error)) => {
                    format!("h264_qsv 不可用：{normal_error}; low_power: {low_error}")
                }
            };
            (available, Some(low.is_ok()), detail)
        } else {
            let result = probe_encoder(&state.config, kind, false, timeout, None).await;
            (
                result.is_ok(),
                None,
                result.map_or_else(
                    |error| error.to_string(),
                    |()| "真实编码探测通过".to_owned(),
                ),
            )
        };
        results.push((backend, encoder, available, low_power, detail));
    }
    let now = now_ms();
    let mut tx = state.db.begin_write().await?;
    for (backend, encoder, available, low_power, detail) in &results {
        crate::db_query!("DELETE FROM hardware_probes WHERE backend = ?")
            .bind(backend)
            .execute(&mut *tx)
            .await?;
        crate::db_query!(
            "INSERT INTO hardware_probes (backend, encoder, probed, available, low_power, detail, probed_at) \
             VALUES (?, ?, 1, ?, ?, ?, ?)",
        )
        .bind(backend)
        .bind(encoder)
        .bind(i64::from(i32::from(*available)))
        .bind(low_power.map(|value| i64::from(i32::from(value))))
        .bind(detail)
        .bind(now)
        .execute(&mut *tx)
        .await?;
    }
    tx.commit().await?;
    status(state).await
}
