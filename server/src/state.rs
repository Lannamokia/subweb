//! Shared application state.

use std::sync::Arc;

use crate::audit::PlaybackTracker;
use crate::auth::{LoginLimiter, RateLimiter};
use crate::config::AppConfig;
use crate::db::Db;
use crate::hardware::RuntimeSettings;
use crate::media::queue::JobRegistry;
use crate::realtime::Hub;

/// Cloned handle to all process-wide services.
#[derive(Clone)]
pub struct AppState {
    /// Configuration.
    pub config: Arc<AppConfig>,
    /// Database pool.
    pub db: Db,
    /// Shutdown token.
    pub shutdown: tokio_util::sync::CancellationToken,
    /// Login rate limiter.
    pub login_limiter: LoginLimiter,
    /// Watermark token issuance limiter.
    pub watermark_limiter: RateLimiter,
    /// Screenshot decode limiter.
    pub screenshot_limiter: RateLimiter,
    /// Active playback audit sessions.
    pub playback: PlaybackTracker,
    /// Runtime transcoder settings.
    pub hardware: Arc<tokio::sync::RwLock<RuntimeSettings>>,
    /// Public object storage settings cache (secret never cached here).
    pub storage: Arc<tokio::sync::RwLock<Option<crate::storage::StoragePublic>>>,
    /// Owner user-directory search limiter.
    pub user_search_limiter: RateLimiter,
    /// Shared outbound HTTP client for S3-compatible storage.
    pub http: reqwest::Client,
    /// WebSocket presence hub.
    pub realtime: Hub,
    /// Running media jobs for cancellation.
    pub jobs: JobRegistry,
}
