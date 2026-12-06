//! Password hashing, sessions, CSRF, rate limiting and authorization helpers.

use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use argon2::password_hash::SaltString;
use argon2::password_hash::rand_core::{OsRng, RngCore};
use argon2::{Argon2, PasswordHash, PasswordHasher, PasswordVerifier};
use axum::extract::FromRequestParts;
use axum::http::request::Parts;
use axum::http::{HeaderMap, HeaderValue, header};
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use serde::Serialize;
use sha2::{Digest, Sha256};
use sqlx::Row;
use uuid::Uuid;

use crate::config::AppConfig;
use crate::db::Db;
use crate::error::AppError;
use crate::models::{Role, UserInfo};
use crate::state::AppState;

/// Session cookie name.
pub const SESSION_COOKIE: &str = "subweb_session";
/// CSRF cookie name (readable by the frontend).
pub const CSRF_COOKIE: &str = "subweb_csrf";

/// Current Unix time in milliseconds.
#[must_use]
pub fn now_ms() -> i64 {
    let duration = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default();
    i64::try_from(duration.as_millis()).unwrap_or(i64::MAX)
}

fn random_token(bytes: usize) -> String {
    let mut buffer = vec![0_u8; bytes];
    OsRng.fill_bytes(&mut buffer);
    URL_SAFE_NO_PAD.encode(buffer)
}

/// Hash a session/watermark token for storage.
#[must_use]
pub fn token_hash(secret: &str, token: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(secret.as_bytes());
    hasher.update(b":");
    hasher.update(token.as_bytes());
    hex::encode(hasher.finalize())
}

/// Hash a password with Argon2id.
///
/// # Errors
///
/// Returns an error when hashing fails.
pub fn hash_password(password: &str) -> Result<String, AppError> {
    if password.is_empty() || password.len() > 1024 {
        return Err(AppError::Invalid(
            "password must contain between 1 and 1024 bytes".to_owned(),
        ));
    }
    let salt = SaltString::generate(&mut OsRng);
    Argon2::default()
        .hash_password(password.as_bytes(), &salt)
        .map(|hash| hash.to_string())
        .map_err(|err| AppError::internal(format!("password hashing failed: {err}")))
}

/// Verify a password against an Argon2 hash.
#[must_use]
pub fn verify_password(password: &str, encoded: &str) -> bool {
    PasswordHash::new(encoded).is_ok_and(|hash| {
        Argon2::default()
            .verify_password(password.as_bytes(), &hash)
            .is_ok()
    })
}

/// Authenticated user attached to a request.
#[derive(Debug, Clone)]
pub struct CurrentUser {
    /// User id.
    pub id: String,
    /// Login name.
    pub username: String,
    /// Display name.
    pub display_name: String,
    /// Global administrator.
    pub is_admin: bool,
    /// CSRF token bound to the session.
    pub csrf_token: String,
    /// Hash of the current session token (never the raw token).
    pub session_hash: String,
}

impl CurrentUser {
    /// Public representation.
    #[must_use]
    pub fn public(&self) -> UserInfo {
        UserInfo {
            id: self.id.clone(),
            username: self.username.clone(),
            display_name: self.display_name.clone(),
            is_admin: self.is_admin,
            csrf_token: self.csrf_token.clone(),
        }
    }
}

/// Parse a cookie value from headers.
#[must_use]
pub fn cookie_value(headers: &HeaderMap, name: &str) -> Option<String> {
    let cookies = headers.get(header::COOKIE)?.to_str().ok()?;
    cookies.split(';').find_map(|item| {
        let (key, value) = item.trim().split_once('=')?;
        (key == name).then(|| value.to_owned())
    })
}

async fn lookup_session(state: &AppState, token: &str) -> Result<Option<CurrentUser>, AppError> {
    let hash = token_hash(&state.config.secret_key, token);
    let now = now_ms();
    let row = crate::db_query!(
        "SELECT u.id, u.username, u.display_name, u.is_admin, s.csrf_token, s.expires_at \
         FROM sessions s JOIN users u ON u.id = s.user_id \
         WHERE s.token_hash = ? AND s.expires_at > ? AND u.status = 'active'",
    )
    .bind(&hash)
    .bind(now)
    .fetch_optional(&state.db.pool)
    .await?;
    let Some(row) = row else {
        return Ok(None);
    };
    crate::db_query!("UPDATE sessions SET last_seen_at = ? WHERE token_hash = ?")
        .bind(now)
        .bind(&hash)
        .execute(&state.db.pool)
        .await?;
    Ok(Some(CurrentUser {
        id: row.try_get("id")?,
        username: row.try_get("username")?,
        display_name: row.try_get("display_name")?,
        is_admin: row.try_get::<i64, _>("is_admin")? != 0,
        csrf_token: row.try_get("csrf_token")?,
        session_hash: hash,
    }))
}

impl FromRequestParts<AppState> for CurrentUser {
    type Rejection = AppError;

    async fn from_request_parts(
        parts: &mut Parts,
        state: &AppState,
    ) -> Result<Self, Self::Rejection> {
        let token = cookie_value(&parts.headers, SESSION_COOKIE).ok_or(AppError::Unauthorized)?;
        lookup_session(state, &token)
            .await?
            .ok_or(AppError::Unauthorized)
    }
}

/// Optional authenticated user.
#[derive(Debug, Clone)]
pub struct MaybeUser(pub Option<CurrentUser>);

impl FromRequestParts<AppState> for MaybeUser {
    type Rejection = AppError;

    async fn from_request_parts(
        parts: &mut Parts,
        state: &AppState,
    ) -> Result<Self, Self::Rejection> {
        let Some(token) = cookie_value(&parts.headers, SESSION_COOKIE) else {
            return Ok(Self(None));
        };
        Ok(Self(lookup_session(state, &token).await?))
    }
}

/// Create a session row and return `(token, csrf)`.
///
/// # Errors
///
/// Returns an error when the session cannot be stored.
pub async fn create_session(state: &AppState, user_id: &str) -> Result<(String, String), AppError> {
    let token = random_token(32);
    let csrf = random_token(24);
    let hash = token_hash(&state.config.secret_key, &token);
    let now = now_ms();
    let expires = now + state.config.session_ttl_secs * 1000;
    crate::db_query!("DELETE FROM sessions WHERE expires_at <= ?")
        .bind(now)
        .execute(&state.db.pool)
        .await?;
    crate::db_query!(
        "INSERT INTO sessions (token_hash, user_id, csrf_token, created_at, expires_at, last_seen_at) \
         VALUES (?, ?, ?, ?, ?, ?)",
    )
    .bind(&hash)
    .bind(user_id)
    .bind(&csrf)
    .bind(now)
    .bind(expires)
    .bind(now)
    .execute(&state.db.pool)
    .await?;
    Ok((token, csrf))
}

/// Delete the session referenced by the request cookie.
///
/// # Errors
///
/// Returns an error when the delete fails.
pub async fn delete_session(state: &AppState, headers: &HeaderMap) -> Result<(), AppError> {
    if let Some(token) = cookie_value(headers, SESSION_COOKIE) {
        let hash = token_hash(&state.config.secret_key, &token);
        crate::db_query!("DELETE FROM sessions WHERE token_hash = ?")
            .bind(hash)
            .execute(&state.db.pool)
            .await?;
    }
    Ok(())
}

/// Build the session cookie header value.
#[must_use]
pub fn session_cookie(token: &str, ttl_secs: i64, secure: bool) -> HeaderValue {
    let secure = if secure { "; Secure" } else { "" };
    let value = format!(
        "{SESSION_COOKIE}={token}; Path=/; HttpOnly; SameSite=Lax; Max-Age={ttl_secs}{secure}"
    );
    HeaderValue::from_str(&value).unwrap_or_else(|_| HeaderValue::from_static(""))
}

/// Build the CSRF cookie header value.
#[must_use]
pub fn csrf_cookie(token: &str, ttl_secs: i64, secure: bool) -> HeaderValue {
    let secure = if secure { "; Secure" } else { "" };
    let value = format!("{CSRF_COOKIE}={token}; Path=/; SameSite=Lax; Max-Age={ttl_secs}{secure}");
    HeaderValue::from_str(&value).unwrap_or_else(|_| HeaderValue::from_static(""))
}

/// Cookie that clears the session.
#[must_use]
pub fn clear_session_cookie(secure: bool) -> HeaderValue {
    let secure = if secure { "; Secure" } else { "" };
    HeaderValue::from_str(&format!(
        "{SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0{secure}"
    ))
    .unwrap_or_else(|_| HeaderValue::from_static(""))
}

/// Enforce the double-submit CSRF header for unsafe requests.
///
/// # Errors
///
/// Returns forbidden when the header is missing or mismatched.
pub fn require_csrf(headers: &HeaderMap, user: &CurrentUser) -> Result<(), AppError> {
    let value = headers
        .get("x-csrf-token")
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default();
    if value == user.csrf_token {
        Ok(())
    } else {
        Err(AppError::Forbidden(
            "missing or invalid X-CSRF-Token header".to_owned(),
        ))
    }
}

/// Resolve a project membership role (administrators act as owners).
///
/// # Errors
///
/// Returns not-found for missing projects and forbidden for non-members.
pub async fn project_role(
    state: &AppState,
    user: &CurrentUser,
    project_id: &str,
) -> Result<Role, AppError> {
    let row = crate::db_query!(
        "SELECT p.id, pm.role FROM projects p \
         LEFT JOIN project_members pm ON pm.project_id = p.id AND pm.user_id = ? \
         WHERE p.id = ?",
    )
    .bind(&user.id)
    .bind(project_id)
    .fetch_optional(&state.db.pool)
    .await?;
    let Some(row) = row else {
        return Err(AppError::NotFound("project".to_owned()));
    };
    if user.is_admin {
        return Ok(Role::Owner);
    }
    let role: Option<String> = row.try_get("role")?;
    let role = role.ok_or_else(|| AppError::Forbidden("not a project member".to_owned()))?;
    Role::parse(&role).map_err(AppError::Internal)
}

/// Require project access at or above `minimum`.
///
/// # Errors
///
/// Returns forbidden when the role is insufficient.
pub async fn require_project(
    state: &AppState,
    user: &CurrentUser,
    project_id: &str,
    minimum: Role,
) -> Result<Role, AppError> {
    let role = project_role(state, user, project_id).await?;
    if role >= minimum {
        Ok(role)
    } else {
        Err(AppError::Forbidden(format!(
            "requires {} role",
            minimum.as_str()
        )))
    }
}

/// Check a WebSocket `Origin` header against the request host and allow-list.
#[must_use]
pub fn origin_allowed(config: &AppConfig, headers: &HeaderMap) -> bool {
    let Some(origin) = headers
        .get(header::ORIGIN)
        .and_then(|value| value.to_str().ok())
    else {
        // Non-browser clients do not send Origin; the session cookie still applies.
        return true;
    };
    if config
        .allowed_origins
        .iter()
        .any(|allowed| allowed.eq_ignore_ascii_case(origin))
    {
        return true;
    }
    let Some(host) = headers
        .get(header::HOST)
        .and_then(|value| value.to_str().ok())
    else {
        return false;
    };
    origin
        .split_once("://")
        .is_some_and(|(_, authority)| authority.eq_ignore_ascii_case(host))
}

/// Sliding-window limiter for arbitrary keyed actions.
#[derive(Clone, Default)]
pub struct RateLimiter {
    entries: Arc<Mutex<HashMap<String, VecDeque<Instant>>>>,
}

impl RateLimiter {
    /// Record one attempt and report whether it is within `max` per `window`.
    ///
    /// `window` must be short enough that the queue stays small; expired
    /// entries are pruned on every call.
    pub fn check(&self, key: &str, max: usize, window: Duration) -> bool {
        let mut entries = self
            .entries
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let now = Instant::now();
        let queue = entries.entry(key.to_owned()).or_default();
        while queue
            .front()
            .is_some_and(|time| now.duration_since(*time) > window)
        {
            queue.pop_front();
        }
        if queue.len() >= max {
            return false;
        }
        queue.push_back(now);
        if entries.len() > 8192 {
            entries.retain(|_, queue| {
                queue
                    .back()
                    .is_some_and(|time| now.duration_since(*time) <= window)
            });
        }
        true
    }
}

/// Sliding-window login limiter keyed by client address and username.
#[derive(Clone, Default)]
pub struct LoginLimiter {
    entries: Arc<Mutex<HashMap<String, VecDeque<Instant>>>>,
}

const LOGIN_WINDOW: Duration = Duration::from_secs(300);
const LOGIN_MAX_FAILURES: usize = 8;

impl LoginLimiter {
    /// Whether another login attempt is allowed.
    #[must_use]
    pub fn allowed(&self, key: &str) -> bool {
        let mut entries = self
            .entries
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let now = Instant::now();
        let queue = entries.entry(key.to_owned()).or_default();
        while queue
            .front()
            .is_some_and(|time| now.duration_since(*time) > LOGIN_WINDOW)
        {
            queue.pop_front();
        }
        queue.len() < LOGIN_MAX_FAILURES
    }

    /// Record a failed attempt.
    pub fn record_failure(&self, key: &str) {
        let mut entries = self
            .entries
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        entries
            .entry(key.to_owned())
            .or_default()
            .push_back(Instant::now());
        if entries.len() > 4096 {
            entries.retain(|_, queue| {
                queue
                    .back()
                    .is_some_and(|time| time.elapsed() <= LOGIN_WINDOW)
            });
        }
    }

    /// Clear failures after a successful login.
    pub fn clear(&self, key: &str) {
        let mut entries = self
            .entries
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        entries.remove(key);
    }
}

/// Create the initial administrator when the user table is empty.
///
/// # Errors
///
/// Returns an error when the user cannot be created or the credentials file
/// cannot be written.
pub async fn bootstrap_admin(db: &Db, config: &AppConfig) -> Result<(), AppError> {
    let count: i64 = crate::db_query_scalar!("SELECT COUNT(*) FROM users")
        .fetch_one(&db.pool)
        .await?;
    if count > 0 {
        return Ok(());
    }
    let generated = config.admin_password.is_none();
    let password = config
        .admin_password
        .clone()
        .unwrap_or_else(|| random_token(18));
    let hash = hash_password(&password)?;
    let id = Uuid::new_v4().to_string();
    crate::db_query!(
        "INSERT INTO users (id, username, display_name, password_hash, is_admin, status, created_at) \
         VALUES (?, ?, ?, ?, 1, 'active', ?)",
    )
    .bind(&id)
    .bind(&config.admin_username)
    .bind("管理员")
    .bind(&hash)
    .bind(now_ms())
    .execute(&db.pool)
    .await?;

    if generated {
        let path = config.data_dir.join("initial-admin.txt");
        let content = format!(
            "subweb initial administrator\nusername: {}\npassword: {}\n\nChange this password or create a new administrator, then delete this file.\n",
            config.admin_username, password
        );
        write_private(&path, content.as_bytes())?;
        tracing::warn!(
            path = %path.display(),
            "created initial administrator; credentials written to this file"
        );
    } else {
        tracing::info!(
            username = %config.admin_username,
            "created initial administrator from ADMIN_PASSWORD"
        );
    }
    Ok(())
}

fn write_private(path: &std::path::Path, bytes: &[u8]) -> Result<(), AppError> {
    std::fs::write(path, bytes)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let permissions = std::fs::Permissions::from_mode(0o600);
        std::fs::set_permissions(path, permissions)?;
    }
    Ok(())
}

/// JSON body returned by `/api/me` and login.
#[derive(Debug, Serialize)]
pub struct MeResponse {
    /// User.
    pub user: UserInfo,
}
