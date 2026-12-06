//! Authentication endpoints.

use axum::Json;
use axum::extract::{ConnectInfo, State};
use axum::http::{HeaderMap, HeaderValue, header};
use axum::response::{IntoResponse, Response};
use sqlx::Row;

use crate::auth::{
    CSRF_COOKIE, CurrentUser, MaybeUser, MeResponse, clear_session_cookie, create_session,
    csrf_cookie, delete_session, require_csrf, session_cookie, verify_password,
};
use crate::error::AppError;
use crate::models::{LoginRequest, LoginResponse};
use crate::state::AppState;

fn client_key(
    trusted_proxy_hops: usize,
    headers: &HeaderMap,
    address: std::net::SocketAddr,
    username: &str,
) -> String {
    let forwarded = (trusted_proxy_hops > 0)
        .then(|| {
            headers
                .get("x-forwarded-for")
                .and_then(|value| value.to_str().ok())
                .and_then(|value| value.split(',').next())
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .map(ToOwned::to_owned)
        })
        .flatten();
    let source = forwarded.unwrap_or_else(|| address.ip().to_string());
    format!("{source}|{}", username.trim().to_ascii_lowercase())
}

/// `POST /api/auth/login`
///
/// # Errors
///
/// Returns unauthorized for bad credentials, rate-limited for repeated failures
/// and internal errors when session creation fails.
pub(crate) async fn login(
    State(state): State<AppState>,
    ConnectInfo(address): ConnectInfo<std::net::SocketAddr>,
    headers: HeaderMap,
    Json(body): Json<LoginRequest>,
) -> Result<Response, AppError> {
    let key = client_key(
        state.config.trusted_proxy_hops,
        &headers,
        address,
        &body.username,
    );
    if !state.login_limiter.allowed(&key) {
        return Err(AppError::RateLimited);
    }
    let row = crate::db_query!(
        "SELECT id, username, display_name, password_hash, is_admin, status \
         FROM users WHERE username = ?",
    )
    .bind(body.username.trim())
    .fetch_optional(&state.db.pool)
    .await?;
    let Some(row) = row else {
        state.login_limiter.record_failure(&key);
        return Err(AppError::Unauthorized);
    };
    let status: String = row.try_get("status")?;
    let hash = crate::service::text_field(&row, "password_hash")?;
    if status != "active" || !verify_password(&body.password, &hash) {
        state.login_limiter.record_failure(&key);
        return Err(AppError::Unauthorized);
    }
    let user_id: String = row.try_get("id")?;
    let (token, csrf) = create_session(&state, &user_id).await?;
    state.login_limiter.clear(&key);
    let user = CurrentUser {
        id: user_id,
        username: row.try_get("username")?,
        display_name: row.try_get("display_name")?,
        is_admin: row.try_get::<i64, _>("is_admin")? != 0,
        csrf_token: csrf.clone(),
        session_hash: crate::auth::token_hash(&state.config.secret_key, &token),
    };
    let ttl = state.config.session_ttl_secs;
    let secure = state.config.cookie_secure;
    let mut response = Json(LoginResponse {
        user: user.public(),
    })
    .into_response();
    let response_headers = response.headers_mut();
    response_headers.append(header::SET_COOKIE, session_cookie(&token, ttl, secure));
    response_headers.append(header::SET_COOKIE, csrf_cookie(&csrf, ttl, secure));
    Ok(response)
}

/// `POST /api/auth/logout`
///
/// # Errors
///
/// Returns forbidden when CSRF validation fails.
pub(crate) async fn logout(
    State(state): State<AppState>,
    user: CurrentUser,
    headers: HeaderMap,
) -> Result<Response, AppError> {
    require_csrf(&headers, &user)?;
    delete_session(&state, &headers).await?;
    let mut response = Json(serde_json::json!({ "ok": true })).into_response();
    let secure = state.config.cookie_secure;
    response
        .headers_mut()
        .append(header::SET_COOKIE, clear_session_cookie(secure));
    response.headers_mut().append(
        header::SET_COOKIE,
        HeaderValue::from_str(&format!(
            "{CSRF_COOKIE}=; Path=/; SameSite=Lax; Max-Age=0{}",
            if secure { "; Secure" } else { "" }
        ))
        .unwrap_or_else(|_| HeaderValue::from_static("")),
    );
    Ok(response)
}

/// `GET /api/me`
///
/// # Errors
///
/// Returns unauthorized when there is no valid session.
pub(crate) async fn me(MaybeUser(user): MaybeUser) -> Result<Json<MeResponse>, AppError> {
    let user = user.ok_or(AppError::Unauthorized)?;
    Ok(Json(MeResponse {
        user: user.public(),
    }))
}
