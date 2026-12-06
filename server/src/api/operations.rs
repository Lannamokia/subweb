//! Operation apply and history endpoints.

use axum::Json;
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use serde::Deserialize;
use serde_json::Value;

use crate::auth::{CurrentUser, require_csrf};
use crate::error::{AppError, operation_error};
use crate::models::{ApplyConflictResponse, ApplyRequest, ApplySuccess, OperationEntry, Role};
use crate::service::operations::{ApplyFailure, OperationPayload, apply_and_notify};
use crate::state::AppState;

#[derive(Deserialize)]
pub(crate) struct HistoryQuery {
    #[serde(default)]
    after: i64,
}

/// Apply a mutation batch.
///
/// # Errors
///
/// Returns structured conflict or permission errors.
pub(crate) async fn apply(
    State(state): State<AppState>,
    user: CurrentUser,
    headers: HeaderMap,
    Path(project_id): Path<String>,
    Json(mut request): Json<ApplyRequest>,
) -> Result<Response, AppError> {
    require_csrf(&headers, &user)?;
    if request.operation_id.trim().is_empty() {
        if let Some(meta) = &request.meta {
            if let Some(id) = &meta.operation_id {
                request.operation_id.clone_from(id);
            }
        }
    }
    match apply_and_notify(&state, &user, &project_id, request).await {
        Ok(applied) => Ok(Json(ApplySuccess {
            ok: true,
            revision: applied.revision,
            duplicate: applied.duplicate,
        })
        .into_response()),
        Err(ApplyFailure::Conflict(conflicts)) => Ok((
            StatusCode::CONFLICT,
            Json(ApplyConflictResponse {
                ok: false,
                reason: "conflict",
                conflicts,
            }),
        )
            .into_response()),
        Err(ApplyFailure::App(error @ AppError::Forbidden(_))) => Ok((
            StatusCode::FORBIDDEN,
            Json(operation_error("forbidden", error.to_string())),
        )
            .into_response()),
        Err(ApplyFailure::App(error @ AppError::Invalid(_))) => Ok((
            StatusCode::BAD_REQUEST,
            Json(operation_error("invalid", error.to_string())),
        )
            .into_response()),
        Err(ApplyFailure::App(error @ AppError::Conflict(_))) => Ok((
            StatusCode::CONFLICT,
            Json(operation_error("conflict", error.to_string())),
        )
            .into_response()),
        Err(ApplyFailure::App(error)) => Err(error),
    }
}

/// List operations after a revision.
///
/// # Errors
///
/// Returns forbidden for non-members.
pub(crate) async fn list(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(project_id): Path<String>,
    Query(query): Query<HistoryQuery>,
) -> Result<Json<Vec<OperationEntry>>, AppError> {
    crate::auth::require_project(&state, &user, &project_id, Role::Viewer).await?;
    Ok(Json(
        crate::service::operations::list_operations(&state, &project_id, query.after).await?,
    ))
}

/// Return the forward mutation payload of one operation.
///
/// # Errors
///
/// Returns not-found for unknown operations.
pub(crate) async fn payload(
    State(state): State<AppState>,
    user: CurrentUser,
    Path((project_id, operation_id)): Path<(String, String)>,
) -> Result<Json<OperationPayload>, AppError> {
    crate::auth::require_project(&state, &user, &project_id, Role::Viewer).await?;
    let payload = crate::service::operations::operation_payload(&state, &project_id, &operation_id)
        .await?
        .ok_or_else(|| AppError::NotFound("operation".to_owned()))?;
    Ok(Json(payload))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RevertRequest {
    operation_id: String,
    base_revision: i64,
}

/// Revert one operation as a new history entry.
///
/// # Errors
///
/// Returns conflict when later edits exist, not-found for unknown operations,
/// and forbidden for viewers.
pub(crate) async fn revert(
    State(state): State<AppState>,
    user: CurrentUser,
    headers: HeaderMap,
    Path((project_id, operation_id)): Path<(String, String)>,
    Json(body): Json<RevertRequest>,
) -> Result<Json<Value>, AppError> {
    require_csrf(&headers, &user)?;
    match crate::service::operations::revert(
        &state,
        &user,
        &project_id,
        &operation_id,
        &body.operation_id,
        body.base_revision,
    )
    .await
    {
        Ok(applied) => Ok(Json(serde_json::json!({
            "ok": true,
            "revision": applied.revision,
            "duplicate": applied.duplicate,
        }))),
        Err(ApplyFailure::Conflict(_)) => Err(AppError::Conflict(
            "目标操作之后存在后续修改，无法安全回滚".to_owned(),
        )),
        Err(ApplyFailure::App(error)) => Err(error),
    }
}
