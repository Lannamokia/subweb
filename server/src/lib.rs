//! Server bootstrap, configuration, database and HTTP application.

pub mod api;
pub mod ass;
pub mod audit;
pub mod auth;
pub mod config;
pub mod db;
pub mod error;
pub mod fonts;
pub mod hardware;
pub mod media;
pub mod models;
pub mod realtime;
pub mod service;
pub mod state;
pub mod storage;
pub mod vertical;
pub mod worker;

use std::sync::Arc;

use tokio_util::sync::CancellationToken;
use tracing::info;

use crate::config::{AppConfig, AppRole};
use crate::error::AppError;
use crate::state::AppState;

/// Build shared application state, migrating and bootstrapping the database.
///
/// # Errors
///
/// Returns an error when configuration, database connection, migration or
/// administrator bootstrap fails.
pub async fn build_state(config: AppConfig) -> Result<AppState, AppError> {
    config.ensure_directories()?;
    let db = db::Db::connect(&config).await?;
    db.migrate().await?;
    auth::bootstrap_admin(&db, &config).await?;
    let shutdown = CancellationToken::new();
    let config = Arc::new(config);
    let state = AppState {
        config: config.clone(),
        db,
        shutdown,
        login_limiter: auth::LoginLimiter::default(),
        watermark_limiter: auth::RateLimiter::default(),
        screenshot_limiter: auth::RateLimiter::default(),
        playback: audit::PlaybackTracker::default(),
        hardware: Arc::new(tokio::sync::RwLock::new(
            hardware::RuntimeSettings::from_config(&config),
        )),
        storage: Arc::new(tokio::sync::RwLock::new(None)),
        user_search_limiter: auth::RateLimiter::default(),
        http: reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(
                config.s3_request_timeout_secs,
            ))
            .build()
            .map_err(|err| AppError::internal(format!("http client: {err}")))?,
        realtime: realtime::Hub::default(),
        jobs: media::queue::JobRegistry::default(),
    };
    let settings = hardware::load_settings(&state).await?;
    *state.hardware.write().await = settings;
    if let Ok(public) = storage::load_public(&state).await {
        *state.storage.write().await = Some(public);
    }
    Ok(state)
}

/// Run the application according to `APP_ROLE`.
///
/// # Errors
///
/// Returns an error when state construction or the HTTP server fails.
pub async fn run(config: AppConfig) -> Result<(), AppError> {
    let role = config.role;
    let state = build_state(config).await?;
    info!(?role, "subweb starting");
    if role != AppRole::Migrate {
        let audit_state = state.clone();
        tokio::spawn(crate::audit::cleanup_loop(audit_state));
        let upload_state = state.clone();
        tokio::spawn(crate::api::uploads::cleanup_loop(upload_state));
    }
    match role {
        AppRole::Migrate => Ok(()),
        AppRole::Worker => worker::run_worker(state).await,
        AppRole::Web | AppRole::All => {
            let worker = if role == AppRole::All {
                let worker_state = state.clone();
                Some(tokio::spawn(async move {
                    if let Err(err) = worker::run_worker(worker_state).await {
                        tracing::error!(%err, "worker stopped");
                    }
                }))
            } else {
                None
            };
            let result = api::serve(state.clone()).await;
            state.shutdown.cancel();
            if let Some(handle) = worker {
                let _ = handle.await;
            }
            result
        }
    }
}
