//! Unified error responses with request identifiers.

use axum::Json;
use axum::http::{StatusCode, header};
use axum::response::{IntoResponse, Response};
use serde::Serialize;
use thiserror::Error;
use uuid::Uuid;

tokio::task_local! {
    static REQUEST_ID: String;
}

/// Run a future with a request id available to error rendering.
pub async fn scope_request_id<F>(request_id: String, future: F) -> F::Output
where
    F: std::future::Future,
{
    REQUEST_ID.scope(request_id, future).await
}

fn current_request_id() -> String {
    REQUEST_ID
        .try_with(Clone::clone)
        .unwrap_or_else(|_| Uuid::new_v4().to_string())
}

/// Application error with a stable machine-readable code.
#[derive(Debug, Error)]
pub enum AppError {
    /// Invalid configuration.
    #[error("configuration error: {0}")]
    Config(String),
    /// Filesystem failure.
    #[error("I/O error: {0}")]
    Io(String),
    /// Database failure.
    #[error("database error: {0}")]
    Database(String),
    /// Database rejected the transaction because it was busy with another writer.
    #[error("database busy: {0}")]
    Busy(String),
    /// Invalid request payload.
    #[error("invalid request: {0}")]
    Invalid(String),
    /// Authentication is required.
    #[error("authentication required")]
    Unauthorized,
    /// The caller lacks permission.
    #[error("forbidden: {0}")]
    Forbidden(String),
    /// Resource not found.
    #[error("not found: {0}")]
    NotFound(String),
    /// Conflicting state.
    #[error("{0}")]
    Conflict(String),
    /// Payload too large.
    #[error("payload too large")]
    PayloadTooLarge,
    /// Rate limited.
    #[error("too many requests")]
    RateLimited,
    /// Upstream media failure.
    #[error("media error: {0}")]
    Media(String),
    /// Internal error not safe to expose in detail.
    #[error("internal server error")]
    Internal(String),
}

impl AppError {
    /// Construct a configuration error.
    #[must_use]
    pub fn config(message: impl Into<String>) -> Self {
        Self::Config(message.into())
    }

    /// Construct an I/O error.
    #[must_use]
    pub fn io(message: impl Into<String>) -> Self {
        Self::Io(message.into())
    }

    /// Construct a database error.
    #[must_use]
    pub fn db(message: impl Into<String>) -> Self {
        Self::Database(message.into())
    }

    /// Construct an internal error.
    #[must_use]
    pub fn internal(message: impl Into<String>) -> Self {
        Self::Internal(message.into())
    }

    /// Whether the database rejected the operation because it was busy.
    ///
    /// Busy failures are transient: the same transaction can be retried once
    /// the competing writer commits.
    #[must_use]
    pub const fn is_busy(&self) -> bool {
        matches!(self, Self::Busy(_))
    }

    /// Stable HTTP status.
    #[must_use]
    pub const fn status(&self) -> StatusCode {
        match self {
            Self::Config(_) | Self::Io(_) | Self::Database(_) | Self::Internal(_) => {
                StatusCode::INTERNAL_SERVER_ERROR
            }
            Self::Busy(_) => StatusCode::SERVICE_UNAVAILABLE,
            Self::Invalid(_) => StatusCode::BAD_REQUEST,
            Self::Unauthorized => StatusCode::UNAUTHORIZED,
            Self::Forbidden(_) => StatusCode::FORBIDDEN,
            Self::NotFound(_) => StatusCode::NOT_FOUND,
            Self::Conflict(_) => StatusCode::CONFLICT,
            Self::PayloadTooLarge => StatusCode::PAYLOAD_TOO_LARGE,
            Self::RateLimited => StatusCode::TOO_MANY_REQUESTS,
            Self::Media(_) => StatusCode::UNPROCESSABLE_ENTITY,
        }
    }

    /// Stable machine-readable error code.
    #[must_use]
    pub const fn code(&self) -> &'static str {
        match self {
            Self::Config(_) => "config",
            Self::Io(_) => "io",
            Self::Database(_) => "database",
            Self::Busy(_) => "busy",
            Self::Invalid(_) => "invalid",
            Self::Unauthorized => "unauthorized",
            Self::Forbidden(_) => "forbidden",
            Self::NotFound(_) => "not_found",
            Self::Conflict(_) => "conflict",
            Self::PayloadTooLarge => "payload_too_large",
            Self::RateLimited => "rate_limited",
            Self::Media(_) => "media",
            Self::Internal(_) => "internal",
        }
    }
}

impl From<sqlx::Error> for AppError {
    fn from(error: sqlx::Error) -> Self {
        if is_busy_database_error(&error) {
            Self::Busy(error.to_string())
        } else {
            Self::Database(error.to_string())
        }
    }
}

/// SQLite reports `SQLITE_BUSY` (5) and `SQLITE_BUSY_SNAPSHOT` (517) as the
/// extended result code; both mean the transaction lost a race with another
/// writer and can be retried.
fn is_busy_database_error(error: &sqlx::Error) -> bool {
    error
        .as_database_error()
        .and_then(sqlx::error::DatabaseError::code)
        .is_some_and(|code| matches!(code.as_ref(), "5" | "517"))
}

impl From<std::io::Error> for AppError {
    fn from(error: std::io::Error) -> Self {
        Self::Io(error.to_string())
    }
}

/// JSON error body.
#[derive(Debug, Serialize)]
struct ErrorBody<'a> {
    error: ErrorDetail<'a>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ErrorDetail<'a> {
    code: &'a str,
    message: &'a str,
    request_id: &'a str,
}

impl IntoResponse for AppError {
    fn into_response(self) -> Response {
        let status = self.status();
        let code = self.code();
        let message = match &self {
            Self::Internal(detail) | Self::Database(detail) | Self::Io(detail) => {
                tracing::error!(%detail, "internal error");
                "internal server error".to_owned()
            }
            Self::Busy(detail) => {
                tracing::warn!(%detail, "database busy; transaction retries exhausted");
                "database busy, please retry".to_owned()
            }
            other => {
                if status.is_server_error() {
                    tracing::error!(%other, "request failed");
                }
                other.to_string()
            }
        };
        let request_id = current_request_id();
        let body = Json(ErrorBody {
            error: ErrorDetail {
                code,
                message: &message,
                request_id: &request_id,
            },
        });
        let mut response = (status, body).into_response();
        response.headers_mut().insert(
            header::CONTENT_TYPE,
            axum::http::HeaderValue::from_static("application/json; charset=utf-8"),
        );
        response
    }
}

/// JSON shape for business failures returned by the operation endpoint.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OperationError {
    /// Always false.
    pub ok: bool,
    /// Machine-readable reason.
    pub reason: &'static str,
    /// Human-readable message.
    pub message: String,
}

/// Build an operation error value.
#[must_use]
pub fn operation_error(reason: &'static str, message: impl Into<String>) -> serde_json::Value {
    serde_json::json!({
        "ok": false,
        "reason": reason,
        "message": message.into(),
    })
}
