//! WebSocket presence, operation relay and resync.

use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Path, State};
use axum::http::HeaderMap;
use axum::response::Response;
use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;

use crate::auth::{CurrentUser, origin_allowed};
use crate::error::AppError;
use crate::models::{ApplyRequest, Mutation, PresenceUser, Role};
use crate::realtime::{ServerMessage, color_for};
use crate::service::operations::{ApplyFailure, apply_and_notify};
use crate::state::AppState;

#[derive(Debug, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "kebab-case",
    rename_all_fields = "camelCase"
)]
pub(crate) enum ClientMessage {
    Presence {
        editing_line_id: Option<String>,
    },
    Operation {
        operation_id: String,
        client_id: Option<String>,
        base_revision: Option<i64>,
        mutations: Vec<Mutation>,
    },
    Resync {
        revision: i64,
    },
    Ping,
}

/// Upgrade an authenticated WebSocket connection.
///
/// # Errors
///
/// Returns forbidden for disallowed origins or non-members.
pub(crate) async fn upgrade(
    ws: WebSocketUpgrade,
    State(state): State<AppState>,
    user: CurrentUser,
    headers: HeaderMap,
    Path(project_id): Path<String>,
) -> Result<Response, AppError> {
    if !origin_allowed(&state.config, &headers) {
        return Err(AppError::Forbidden("origin is not allowed".to_owned()));
    }
    crate::auth::require_project(&state, &user, &project_id, Role::Viewer).await?;
    Ok(ws
        .max_message_size(4 * 1024 * 1024)
        .on_upgrade(move |socket| handle(socket, state, user, project_id)))
}

async fn handle(socket: WebSocket, state: AppState, user: CurrentUser, project_id: String) {
    let revision = crate::service::project_revision(&state.db.pool, &project_id)
        .await
        .unwrap_or(0);
    let self_presence = PresenceUser {
        id: user.id.clone(),
        name: user.display_name.clone(),
        color: color_for(&user.id),
        is_self: true,
        editing_line_id: None,
        last_active_at: crate::auth::now_ms(),
    };
    let (tx, mut rx) = tokio::sync::mpsc::channel::<ServerMessage>(256);
    let connection = state
        .realtime
        .register(&project_id, &self_presence, tx.clone());
    let hello = ServerMessage::Hello {
        user: self_presence,
        revision,
        users: state.realtime.presence(&project_id, Some(&user.id)),
    };
    if tx.send(hello).await.is_err() {
        state.realtime.unregister(&project_id, connection);
        return;
    }
    state.realtime.broadcast_presence(&project_id);

    let (mut sink, mut stream) = socket.split();
    let writer = tokio::spawn(async move {
        while let Some(message) = rx.recv().await {
            let Ok(text) = serde_json::to_string(&message) else {
                continue;
            };
            if sink.send(Message::Text(text.into())).await.is_err() {
                break;
            }
        }
    });

    while let Some(message) = stream.next().await {
        match message {
            Ok(Message::Text(text)) => {
                let Ok(parsed) = serde_json::from_str::<ClientMessage>(&text) else {
                    continue;
                };
                handle_client_message(&state, &user, &project_id, connection, &tx, parsed).await;
            }
            Ok(Message::Close(_)) | Err(_) => break,
            _ => {}
        }
    }

    state.realtime.unregister(&project_id, connection);
    state.realtime.broadcast_presence(&project_id);
    drop(tx);
    let _ = writer.await;
}

async fn handle_client_message(
    state: &AppState,
    user: &CurrentUser,
    project_id: &str,
    connection: uuid::Uuid,
    tx: &tokio::sync::mpsc::Sender<ServerMessage>,
    message: ClientMessage,
) {
    match message {
        ClientMessage::Ping => {
            let _ = tx.send(ServerMessage::Pong).await;
        }
        ClientMessage::Presence { editing_line_id } => {
            state
                .realtime
                .set_editing(project_id, connection, editing_line_id);
            state.realtime.broadcast_presence(project_id);
        }
        ClientMessage::Resync { revision } => {
            let current = crate::service::project_revision(&state.db.pool, project_id)
                .await
                .unwrap_or(0);
            if revision < current {
                let _ = tx
                    .send(ServerMessage::ResyncRequired { revision: current })
                    .await;
            } else {
                let _ = tx.send(ServerMessage::Pong).await;
            }
        }
        ClientMessage::Operation {
            operation_id,
            client_id,
            base_revision,
            mutations,
        } => {
            let request = ApplyRequest {
                operation_id: operation_id.clone(),
                client_id,
                base_revision,
                mutations,
                meta: None,
                strict_versions: false,
                expected_versions: std::collections::BTreeMap::new(),
            };
            match apply_and_notify(state, user, project_id, request).await {
                Ok(applied) => {
                    let _ = tx
                        .send(ServerMessage::OperationAck {
                            operation_id,
                            revision: applied.revision,
                            duplicate: applied.duplicate,
                        })
                        .await;
                }
                Err(ApplyFailure::Conflict(conflicts)) => {
                    let _ = tx
                        .send(ServerMessage::OperationRejected {
                            operation_id,
                            reason: "conflict".to_owned(),
                            message: format!("row version conflict on {} line(s)", conflicts.len()),
                            conflicts: Some(conflicts),
                        })
                        .await;
                }
                Err(ApplyFailure::App(error)) => {
                    let _ = tx
                        .send(ServerMessage::OperationRejected {
                            operation_id,
                            reason: error.code().to_owned(),
                            message: error.to_string(),
                            conflicts: None,
                        })
                        .await;
                }
            }
        }
    }
}
