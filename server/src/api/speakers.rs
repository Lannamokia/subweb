//! Speaker CRUD and merge endpoints.

use axum::Json;
use axum::extract::{Path, Query, State};
use axum::http::HeaderMap;
use serde::Deserialize;
use serde_json::{Value, json};

use crate::auth::{CurrentUser, require_csrf};
use crate::error::AppError;
use crate::models::{ApplyRequest, Mutation, Role, Speaker, SpeakerPatch};
use crate::service::load_speakers;
use crate::service::operations::{ApplyFailure, apply_and_notify};
use crate::state::AppState;

fn map_failure(failure: ApplyFailure) -> AppError {
    match failure {
        ApplyFailure::Conflict(conflicts) => AppError::Conflict(format!(
            "row version conflict on {} line(s)",
            conflicts.len()
        )),
        ApplyFailure::App(error) => error,
    }
}

fn op_id() -> String {
    uuid::Uuid::new_v4().to_string()
}

/// List speakers.
///
/// # Errors
///
/// Returns forbidden for non-members.
pub(crate) async fn list(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(project_id): Path<String>,
) -> Result<Json<Vec<Speaker>>, AppError> {
    crate::auth::require_project(&state, &user, &project_id, Role::Viewer).await?;
    Ok(Json(load_speakers(&state.db.pool, &project_id).await?))
}

#[derive(Deserialize)]
pub(crate) struct CreateSpeakerBody {
    name: String,
    #[serde(default)]
    color: Option<String>,
}

/// Create a speaker.
///
/// # Errors
///
/// Returns conflict for duplicate names or invalid input.
pub(crate) async fn create(
    State(state): State<AppState>,
    user: CurrentUser,
    headers: HeaderMap,
    Path(project_id): Path<String>,
    Json(body): Json<CreateSpeakerBody>,
) -> Result<Json<Value>, AppError> {
    require_csrf(&headers, &user)?;
    crate::auth::require_project(&state, &user, &project_id, Role::Editor).await?;
    let speakers = load_speakers(&state.db.pool, &project_id).await?;
    let order = speakers
        .iter()
        .map(|speaker| speaker.order)
        .max()
        .map_or(0, |max| max + 1);
    let speaker = Speaker {
        id: uuid::Uuid::new_v4().to_string(),
        name: body.name,
        color: body.color.unwrap_or_else(|| "#94a3b8".to_owned()),
        order,
        line_count: 0,
    };
    let request = ApplyRequest {
        operation_id: op_id(),
        client_id: None,
        base_revision: None,
        mutations: vec![Mutation::AddSpeaker {
            speaker: speaker.clone(),
        }],
        meta: None,
        strict_versions: false,
        expected_versions: std::collections::BTreeMap::new(),
    };
    let applied = apply_and_notify(&state, &user, &project_id, request)
        .await
        .map_err(map_failure)?;
    Ok(Json(json!({
        "ok": true,
        "revision": applied.revision,
        "speaker": speaker,
    })))
}

/// Update a speaker.
///
/// # Errors
///
/// Returns conflict for duplicate names or invalid input.
pub(crate) async fn update(
    State(state): State<AppState>,
    user: CurrentUser,
    headers: HeaderMap,
    Path((project_id, speaker_id)): Path<(String, String)>,
    Json(patch): Json<SpeakerPatch>,
) -> Result<Json<Value>, AppError> {
    require_csrf(&headers, &user)?;
    crate::auth::require_project(&state, &user, &project_id, Role::Editor).await?;
    let request = ApplyRequest {
        operation_id: op_id(),
        client_id: None,
        base_revision: None,
        mutations: vec![Mutation::UpdateSpeaker {
            id: speaker_id,
            patch,
        }],
        meta: None,
        strict_versions: false,
        expected_versions: std::collections::BTreeMap::new(),
    };
    let applied = apply_and_notify(&state, &user, &project_id, request)
        .await
        .map_err(map_failure)?;
    Ok(Json(json!({ "ok": true, "revision": applied.revision })))
}

#[derive(Deserialize)]
pub(crate) struct DeleteQuery {
    #[serde(default = "default_mode")]
    mode: String,
}

fn default_mode() -> String {
    "clear".to_owned()
}

/// Delete a speaker and clear its line references.
///
/// # Errors
///
/// Returns not-found for unknown speakers.
pub(crate) async fn delete(
    State(state): State<AppState>,
    user: CurrentUser,
    headers: HeaderMap,
    Path((project_id, speaker_id)): Path<(String, String)>,
    Query(query): Query<DeleteQuery>,
) -> Result<Json<Value>, AppError> {
    require_csrf(&headers, &user)?;
    crate::auth::require_project(&state, &user, &project_id, Role::Editor).await?;
    let request = ApplyRequest {
        operation_id: op_id(),
        client_id: None,
        base_revision: None,
        mutations: vec![Mutation::DeleteSpeaker {
            id: speaker_id,
            mode: query.mode,
        }],
        meta: None,
        strict_versions: false,
        expected_versions: std::collections::BTreeMap::new(),
    };
    let applied = apply_and_notify(&state, &user, &project_id, request)
        .await
        .map_err(map_failure)?;
    Ok(Json(json!({ "ok": true, "revision": applied.revision })))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MergeBody {
    from_ids: Vec<String>,
    into_id: String,
}

/// Merge speakers into one target.
///
/// # Errors
///
/// Returns not-found for an unknown target.
pub(crate) async fn merge(
    State(state): State<AppState>,
    user: CurrentUser,
    headers: HeaderMap,
    Path(project_id): Path<String>,
    Json(body): Json<MergeBody>,
) -> Result<Json<Value>, AppError> {
    require_csrf(&headers, &user)?;
    crate::auth::require_project(&state, &user, &project_id, Role::Editor).await?;
    let request = ApplyRequest {
        operation_id: op_id(),
        client_id: None,
        base_revision: None,
        mutations: vec![Mutation::MergeSpeakers {
            from_ids: body.from_ids,
            into_id: body.into_id,
            previous_actors: None,
            previous_speakers: None,
        }],
        meta: None,
        strict_versions: false,
        expected_versions: std::collections::BTreeMap::new(),
    };
    let applied = apply_and_notify(&state, &user, &project_id, request)
        .await
        .map_err(map_failure)?;
    Ok(Json(json!({ "ok": true, "revision": applied.revision })))
}
