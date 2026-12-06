//! In-memory registry of cancellable media jobs.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use tokio_util::sync::CancellationToken;

/// Tracks cancellation tokens for running jobs.
#[derive(Clone, Default)]
pub struct JobRegistry {
    tokens: Arc<Mutex<HashMap<String, CancellationToken>>>,
}

impl JobRegistry {
    /// Register a job and return its token.
    #[must_use]
    pub fn register(&self, job_id: &str) -> CancellationToken {
        let token = CancellationToken::new();
        let mut tokens = self
            .tokens
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        tokens.insert(job_id.to_owned(), token.clone());
        token
    }

    /// Cancel a running job, if present.
    pub fn cancel(&self, job_id: &str) -> bool {
        let tokens = self
            .tokens
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        tokens.get(job_id).is_some_and(|token| {
            token.cancel();
            true
        })
    }

    /// Return whether a running job is still registered.
    pub fn is_running(&self, job_id: &str) -> bool {
        self.tokens
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .contains_key(job_id)
    }

    /// Remove a finished job.
    pub fn remove(&self, job_id: &str) {
        let mut tokens = self
            .tokens
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        tokens.remove(job_id);
    }
}

impl JobRegistry {
    /// Cancel every running job.
    pub fn cancel_all(&self) {
        let tokens = self
            .tokens
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        for token in tokens.values() {
            token.cancel();
        }
    }
}

/// Queue a media processing job.
///
/// # Errors
///
/// Returns an error when the job row cannot be inserted.
pub async fn enqueue(
    state: &crate::state::AppState,
    project_id: &str,
    asset_id: &str,
    kind: &str,
) -> Result<String, crate::error::AppError> {
    let id = uuid::Uuid::new_v4().to_string();
    let now = crate::auth::now_ms();
    let idempotency = format!("{kind}:{asset_id}:{now}:{id}");
    crate::db_query!(
        "INSERT INTO processing_jobs (id, project_id, asset_id, kind, state, progress, attempts, \
         max_attempts, lease_owner, lease_expires_at, idempotency_key, error, log_summary, \
         cancel_requested, created_at, updated_at) \
         VALUES (?, ?, ?, ?, 'queued', 0, 0, 3, NULL, NULL, ?, NULL, NULL, 0, ?, ?)",
    )
    .bind(&id)
    .bind(project_id)
    .bind(asset_id)
    .bind(kind)
    .bind(idempotency)
    .bind(now)
    .bind(now)
    .execute(&state.db.pool)
    .await?;
    Ok(id)
}
