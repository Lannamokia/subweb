//! Administrator user management and self-service password change.

use axum::Json;
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, header};
use axum::response::{IntoResponse, Response};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::Row;

use crate::auth::{
    CurrentUser, create_session, csrf_cookie, hash_password, now_ms, require_csrf, session_cookie,
    verify_password,
};
use crate::error::AppError;
use crate::state::AppState;

/// User summary returned by the administrator API.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UserSummary {
    /// User id.
    pub id: String,
    /// Login name.
    pub username: String,
    /// Display name.
    pub display_name: String,
    /// Administrator flag.
    pub is_admin: bool,
    /// `active` or `disabled`.
    pub status: String,
    /// Creation time.
    pub created_at: i64,
}

fn validate_username(username: &str) -> Result<String, AppError> {
    let value = username.trim();
    if value.len() < 3 || value.len() > 64 {
        return Err(AppError::Invalid(
            "username must contain 3-64 characters".to_owned(),
        ));
    }
    if !value
        .chars()
        .all(|character| character.is_ascii_alphanumeric() || matches!(character, '_' | '-' | '.'))
    {
        return Err(AppError::Invalid(
            "username may only contain letters, digits, '.', '_' and '-'".to_owned(),
        ));
    }
    Ok(value.to_owned())
}

fn validate_display_name(name: &str) -> Result<String, AppError> {
    let value = name.trim();
    if value.is_empty() || value.chars().count() > 200 {
        return Err(AppError::Invalid(
            "display name must contain 1-200 characters".to_owned(),
        ));
    }
    Ok(value.to_owned())
}

fn validate_password(password: &str) -> Result<(), AppError> {
    if password.len() < 8 || password.len() > 1024 {
        return Err(AppError::Invalid(
            "password must contain 8-1024 bytes".to_owned(),
        ));
    }
    Ok(())
}

#[derive(Debug, Deserialize, Default)]
pub(crate) struct UserQuery {
    #[serde(default)]
    query: Option<String>,
}

/// Minimal directory entry exposed to project owners.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct DirectoryUser {
    id: String,
    username: String,
    display_name: String,
}

/// List users. Administrators receive the full account list; project owners
/// may search a bounded, minimal active-user directory.
///
/// # Errors
///
/// Returns forbidden for non-admin non-owners and rate-limited on abuse.
pub(crate) async fn list(
    State(state): State<AppState>,
    user: CurrentUser,
    Query(query): Query<UserQuery>,
) -> Result<Json<Value>, AppError> {
    let raw_query = query.query.as_deref().unwrap_or_default().trim();
    if raw_query.chars().count() > 64 {
        return Err(AppError::Invalid("query is too long".to_owned()));
    }
    if !user.is_admin {
        let owned: i64 = crate::db_query_scalar!(
            "SELECT COUNT(*) FROM project_members WHERE user_id = ? AND role = 'owner'",
        )
        .bind(&user.id)
        .fetch_one(&state.db.pool)
        .await?;
        if owned == 0 {
            return Err(AppError::Forbidden(
                "administrator or project owner access required".to_owned(),
            ));
        }
        if !state
            .user_search_limiter
            .check(&user.id, 30, std::time::Duration::from_secs(60))
        {
            return Err(AppError::RateLimited);
        }
        let pattern = format!("%{}%", raw_query.to_lowercase());
        let rows = crate::db_query!(
            "SELECT id, username, display_name FROM users WHERE status = 'active' \
             AND (LOWER(username) LIKE ? OR LOWER(display_name) LIKE ?) \
             ORDER BY username ASC LIMIT 50",
        )
        .bind(&pattern)
        .bind(&pattern)
        .fetch_all(&state.db.pool)
        .await?;
        let users = rows
            .iter()
            .map(|row| {
                Ok(DirectoryUser {
                    id: row.try_get("id")?,
                    username: row.try_get("username")?,
                    display_name: row.try_get("display_name")?,
                })
            })
            .collect::<Result<Vec<_>, AppError>>()?;
        return Ok(Json(serde_json::to_value(users).map_err(|err| {
            AppError::internal(format!("directory JSON: {err}"))
        })?));
    }
    let rows = crate::db_query!(
        "SELECT id, username, display_name, is_admin, status, created_at FROM users \
         WHERE status != 'deleted' ORDER BY created_at ASC",
    )
    .fetch_all(&state.db.pool)
    .await?;
    let users = rows
        .iter()
        .map(|row| {
            Ok(UserSummary {
                id: row.try_get("id")?,
                username: row.try_get("username")?,
                display_name: row.try_get("display_name")?,
                is_admin: row.try_get::<i64, _>("is_admin")? != 0,
                status: row.try_get("status")?,
                created_at: row.try_get("created_at")?,
            })
        })
        .collect::<Result<Vec<_>, AppError>>()?;
    Ok(Json(serde_json::to_value(users).map_err(|err| {
        AppError::internal(format!("user JSON: {err}"))
    })?))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CreateUserRequest {
    pub username: String,
    pub display_name: String,
    pub password: String,
    #[serde(default)]
    pub is_admin: bool,
}

/// Create a user (administrator only).
///
/// # Errors
///
/// Returns conflict for duplicate usernames and invalid for bad fields.
pub(crate) async fn create(
    State(state): State<AppState>,
    user: CurrentUser,
    headers: HeaderMap,
    Json(body): Json<CreateUserRequest>,
) -> Result<Json<UserSummary>, AppError> {
    require_csrf(&headers, &user)?;
    if !user.is_admin {
        return Err(AppError::Forbidden(
            "administrator access required".to_owned(),
        ));
    }
    let username = validate_username(&body.username)?;
    let display_name = validate_display_name(&body.display_name)?;
    validate_password(&body.password)?;
    let exists: i64 = crate::db_query_scalar!("SELECT COUNT(*) FROM users WHERE username = ?")
        .bind(&username)
        .fetch_one(&state.db.pool)
        .await?;
    if exists > 0 {
        return Err(AppError::Conflict("username already exists".to_owned()));
    }
    let id = uuid::Uuid::new_v4().to_string();
    let created_at = now_ms();
    let hash = hash_password(&body.password)?;
    crate::db_query!(
        "INSERT INTO users (id, username, display_name, password_hash, is_admin, status, created_at) \
         VALUES (?, ?, ?, ?, ?, 'active', ?)",
    )
    .bind(&id)
    .bind(&username)
    .bind(&display_name)
    .bind(hash)
    .bind(i64::from(i32::from(body.is_admin)))
    .bind(created_at)
    .execute(&state.db.pool)
    .await?;
    Ok(Json(UserSummary {
        id,
        username,
        display_name,
        is_admin: body.is_admin,
        status: "active".to_owned(),
        created_at,
    }))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UpdateUserRequest {
    #[serde(default)]
    pub display_name: Option<String>,
    #[serde(default)]
    pub password: Option<String>,
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    pub is_admin: Option<bool>,
}

async fn active_admin_count(state: &AppState) -> Result<i64, AppError> {
    Ok(crate::db_query_scalar!(
        "SELECT COUNT(*) FROM users WHERE is_admin = 1 AND status = 'active'",
    )
    .fetch_one(&state.db.pool)
    .await?)
}

/// Update a user (administrator only).
///
/// # Errors
///
/// Returns conflict when the last active administrator would be removed.
pub(crate) async fn update(
    State(state): State<AppState>,
    user: CurrentUser,
    headers: HeaderMap,
    Path(target_id): Path<String>,
    Json(body): Json<UpdateUserRequest>,
) -> Result<Json<Value>, AppError> {
    require_csrf(&headers, &user)?;
    if !user.is_admin {
        return Err(AppError::Forbidden(
            "administrator access required".to_owned(),
        ));
    }
    let row =
        crate::db_query!("SELECT is_admin, status FROM users WHERE id = ? AND status != 'deleted'")
            .bind(&target_id)
            .fetch_optional(&state.db.pool)
            .await?
            .ok_or_else(|| AppError::NotFound("user".to_owned()))?;
    let was_admin: i64 = row.try_get("is_admin")?;
    let was_active: String = row.try_get("status")?;
    let next_admin = body.is_admin.unwrap_or(was_admin != 0);
    let next_status = body.status.as_deref().unwrap_or(&was_active).to_owned();
    if !matches!(next_status.as_str(), "active" | "disabled") {
        return Err(AppError::Invalid(
            "status must be active or disabled".to_owned(),
        ));
    }
    let removes_active_admin =
        was_admin != 0 && was_active == "active" && (!next_admin || next_status != "active");
    if removes_active_admin && active_admin_count(&state).await? <= 1 {
        return Err(AppError::Conflict(
            "cannot remove the last active administrator".to_owned(),
        ));
    }
    if let Some(display_name) = &body.display_name {
        let display_name = validate_display_name(display_name)?;
        crate::db_query!("UPDATE users SET display_name = ? WHERE id = ?")
            .bind(display_name)
            .bind(&target_id)
            .execute(&state.db.pool)
            .await?;
    }
    if let Some(password) = &body.password {
        validate_password(password)?;
        let hash = hash_password(password)?;
        crate::db_query!("UPDATE users SET password_hash = ? WHERE id = ?")
            .bind(hash)
            .bind(&target_id)
            .execute(&state.db.pool)
            .await?;
        crate::db_query!("DELETE FROM sessions WHERE user_id = ?")
            .bind(&target_id)
            .execute(&state.db.pool)
            .await?;
    }
    if body.status.is_some() {
        crate::db_query!("UPDATE users SET status = ? WHERE id = ?")
            .bind(&next_status)
            .bind(&target_id)
            .execute(&state.db.pool)
            .await?;
        if next_status != "active" {
            crate::db_query!("DELETE FROM sessions WHERE user_id = ?")
                .bind(&target_id)
                .execute(&state.db.pool)
                .await?;
        }
    }
    if body.is_admin.is_some() {
        crate::db_query!("UPDATE users SET is_admin = ? WHERE id = ?")
            .bind(i64::from(i32::from(next_admin)))
            .bind(&target_id)
            .execute(&state.db.pool)
            .await?;
    }
    Ok(Json(json!({ "ok": true })))
}

/// Delete a user account (administrator only).
///
/// Accounts are tombstoned rather than physically removed: project creation,
/// font upload and audit/history rows keep pointing at a stable user id while
/// the account can no longer authenticate and disappears from user listings.
/// Project memberships are removed; if the user was a sole project owner the
/// acting administrator becomes an owner so the project remains manageable.
///
/// # Errors
///
/// Returns forbidden for non-admins, not-found for unknown or already deleted
/// accounts and conflict for self-deletion or the last active administrator.
pub(crate) async fn delete(
    State(state): State<AppState>,
    user: CurrentUser,
    headers: HeaderMap,
    Path(target_id): Path<String>,
) -> Result<Json<Value>, AppError> {
    require_csrf(&headers, &user)?;
    if !user.is_admin {
        return Err(AppError::Forbidden(
            "administrator access required".to_owned(),
        ));
    }
    let target = crate::db_query!(
        "SELECT is_admin, status FROM users WHERE id = ? AND status != 'deleted'",
    )
    .bind(&target_id)
    .fetch_optional(&state.db.pool)
    .await?
    .ok_or_else(|| AppError::NotFound("user".to_owned()))?;
    let is_admin: i64 = target.try_get("is_admin")?;
    let status: String = target.try_get("status")?;
    if is_admin != 0 && status == "active" && active_admin_count(&state).await? <= 1 {
        return Err(AppError::Conflict(
            "cannot delete the last active administrator".to_owned(),
        ));
    }
    if user.id == target_id {
        return Err(AppError::Conflict(
            "cannot delete the currently signed-in account; ask another administrator".to_owned(),
        ));
    }

    crate::db::retry_busy(
        || delete_account(&state, &user, &target_id),
        AppError::is_busy,
    )
    .await?;
    Ok(Json(json!({ "ok": true })))
}

/// Remove the account and every row that references it.
///
/// # Errors
///
/// Returns an error when a statement fails.
async fn delete_account(
    state: &AppState,
    user: &CurrentUser,
    target_id: &str,
) -> Result<(), AppError> {
    let mut tx = state.db.begin_write().await?;
    let owned = crate::db_query!(
        "SELECT project_id FROM project_members WHERE user_id = ? AND role = 'owner'",
    )
    .bind(target_id)
    .fetch_all(&mut *tx)
    .await?;
    for row in &owned {
        let project_id: String = row.try_get("project_id")?;
        let owners: i64 = crate::db_query_scalar!(
            "SELECT COUNT(*) FROM project_members WHERE project_id = ? AND role = 'owner'",
        )
        .bind(&project_id)
        .fetch_one(&mut *tx)
        .await?;
        if owners <= 1 {
            let existing: Option<String> = crate::db_query_scalar!(
                "SELECT role FROM project_members WHERE project_id = ? AND user_id = ?",
            )
            .bind(&project_id)
            .bind(&user.id)
            .fetch_optional(&mut *tx)
            .await?;
            if existing.is_some() {
                crate::db_query!(
                    "UPDATE project_members SET role = 'owner' WHERE project_id = ? AND user_id = ?",
                )
                .bind(&project_id)
                .bind(&user.id)
                .execute(&mut *tx)
                .await?;
            } else {
                crate::db_query!(
                    "INSERT INTO project_members (project_id, user_id, role, created_at) \
                     VALUES (?, ?, 'owner', ?)",
                )
                .bind(&project_id)
                .bind(&user.id)
                .bind(now_ms())
                .execute(&mut *tx)
                .await?;
            }
        }
    }
    for statement in [
        "DELETE FROM project_members WHERE user_id = ?",
        "DELETE FROM sessions WHERE user_id = ?",
        "DELETE FROM watermark_tokens WHERE user_id = ?",
        "DELETE FROM media_uploads WHERE user_id = ?",
        "DELETE FROM import_drafts WHERE user_id = ?",
    ] {
        crate::db_query!(statement)
            .bind(target_id)
            .execute(&mut *tx)
            .await?;
    }
    // Tombstone: free the login name, invalidate the password and keep the row
    // so historical project/font/audit attribution stays referentially valid.
    crate::db_query!(
        "UPDATE users SET username = ?, password_hash = '!deleted', is_admin = 0, \
         status = 'deleted' WHERE id = ?",
    )
    .bind(format!("deleted-{target_id}"))
    .bind(target_id)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(())
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ChangePasswordRequest {
    pub old_password: String,
    pub new_password: String,
}

/// Change the current user's password and rotate the session.
///
/// # Errors
///
/// Returns unauthorized when the old password is wrong.
pub(crate) async fn change_password(
    State(state): State<AppState>,
    user: CurrentUser,
    headers: HeaderMap,
    Json(body): Json<ChangePasswordRequest>,
) -> Result<Response, AppError> {
    require_csrf(&headers, &user)?;
    validate_password(&body.new_password)?;
    let row = crate::db_query!("SELECT password_hash FROM users WHERE id = ?")
        .bind(&user.id)
        .fetch_one(&state.db.pool)
        .await
        .map_err(|_| AppError::Unauthorized)?;
    let hash = crate::service::text_field(&row, "password_hash")?;
    if !verify_password(&body.old_password, &hash) {
        return Err(AppError::Unauthorized);
    }
    let new_hash = hash_password(&body.new_password)?;
    crate::db_query!("UPDATE users SET password_hash = ? WHERE id = ?")
        .bind(new_hash)
        .bind(&user.id)
        .execute(&state.db.pool)
        .await?;
    crate::db_query!("DELETE FROM sessions WHERE user_id = ?")
        .bind(&user.id)
        .execute(&state.db.pool)
        .await?;
    let (token, csrf) = create_session(&state, &user.id).await?;
    let mut response = Json(json!({
        "ok": true,
        "user": {
            "id": user.id,
            "username": user.username,
            "displayName": user.display_name,
            "isAdmin": user.is_admin,
            "csrfToken": csrf,
        }
    }))
    .into_response();
    let ttl = state.config.session_ttl_secs;
    let secure = state.config.cookie_secure;
    response
        .headers_mut()
        .append(header::SET_COOKIE, session_cookie(&token, ttl, secure));
    response
        .headers_mut()
        .append(header::SET_COOKIE, csrf_cookie(&csrf, ttl, secure));
    Ok(response)
}
