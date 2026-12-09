//! Vertical text conversion endpoint.

use axum::Json;
use axum::extract::{Extension, Path, State};
use axum::http::HeaderMap;

use crate::audit::ClientInfo;
use crate::auth::{CurrentUser, require_csrf};
use crate::error::AppError;
use crate::models::Role;
use crate::state::AppState;
use crate::vertical::{
    VerticalTextRequest, VerticalTextResult, convert, preview as preview_conversion,
};

/// Convert selected lines into vertical text and apply one atomic operation.
///
/// # Errors
///
/// Returns forbidden for viewers, invalid for unsafe/unconvertible input,
/// conflict for stale source versions or a database error.
pub(crate) async fn create(
    State(state): State<AppState>,
    user: CurrentUser,
    headers: HeaderMap,
    Extension(client): Extension<ClientInfo>,
    Path(project_id): Path<String>,
    Json(request): Json<VerticalTextRequest>,
) -> Result<Json<VerticalTextResult>, AppError> {
    require_csrf(&headers, &user)?;
    crate::auth::require_project(&state, &user, &project_id, Role::Editor).await?;
    let result = convert(&state, &user, &project_id, request).await?;
    crate::audit::record(
        &state,
        &user,
        &project_id,
        &client,
        "vertical_text.convert",
        "line",
        &result.operation_id,
        "ok",
        serde_json::json!({
            "revision": result.revision,
            "generatedLines": result.generated_lines.len(),
            "warnings": result.warnings.len(),
        }),
    )
    .await;
    Ok(Json(result))
}

/// Read-only vertical text preview: no database operation, history, audit or WS.
///
/// # Errors
///
/// Returns forbidden for viewers, invalid for unsafe/unconvertible input, and
/// conflict when explicitly supplied row versions are stale.
pub(crate) async fn preview(
    State(state): State<AppState>,
    user: CurrentUser,
    headers: HeaderMap,
    Path(project_id): Path<String>,
    Json(request): Json<VerticalTextRequest>,
) -> Result<Json<VerticalTextResult>, AppError> {
    require_csrf(&headers, &user)?;
    crate::auth::require_project(&state, &user, &project_id, Role::Editor).await?;
    let result = preview_conversion(&state, &user, &project_id, &request).await?;
    Ok(Json(result))
}
