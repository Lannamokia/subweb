//! In-memory WebSocket presence and broadcast hub.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use serde::Serialize;
use tokio::sync::mpsc;
use uuid::Uuid;

use crate::models::{ApplyConflict, Mutation, OperationEntry, PresenceUser};

/// Message pushed to WebSocket clients.
#[derive(Debug, Clone, Serialize)]
#[serde(
    tag = "type",
    rename_all = "kebab-case",
    rename_all_fields = "camelCase"
)]
pub enum ServerMessage {
    /// Initial handshake.
    Hello {
        /// Self user.
        user: PresenceUser,
        /// Current project revision.
        revision: i64,
        /// All online users.
        users: Vec<PresenceUser>,
    },
    /// Presence update.
    Presence {
        /// All online users.
        users: Vec<PresenceUser>,
    },
    /// Operation applied by another client.
    Operation {
        /// Audit entry.
        entry: OperationEntry,
        /// Mutations.
        mutations: Vec<Mutation>,
    },
    /// Direct acknowledgement.
    OperationAck {
        /// Operation id.
        operation_id: String,
        /// New revision.
        revision: i64,
        /// Idempotent replay.
        duplicate: bool,
    },
    /// Rejected operation.
    OperationRejected {
        /// Operation id.
        operation_id: String,
        /// Reason code.
        reason: String,
        /// Human-readable message.
        message: String,
        /// Structured conflicts when `reason == "conflict"`.
        #[serde(skip_serializing_if = "Option::is_none")]
        conflicts: Option<Vec<ApplyConflict>>,
    },
    /// Client must reload the snapshot.
    ResyncRequired {
        /// Current revision.
        revision: i64,
    },
    /// Heartbeat response.
    Pong,
}

struct Client {
    user_id: String,
    display_name: String,
    color: String,
    editing_line_id: Option<String>,
    last_active_at: i64,
    sender: mpsc::Sender<ServerMessage>,
}

type ProjectClients = HashMap<Uuid, Client>;

/// Presence and broadcast hub.
#[derive(Clone, Default)]
pub struct Hub {
    projects: Arc<Mutex<HashMap<String, ProjectClients>>>,
}

impl Hub {
    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<String, ProjectClients>> {
        self.projects
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// Register a client and return its connection id.
    #[must_use]
    pub fn register(
        &self,
        project_id: &str,
        user: &PresenceUser,
        sender: mpsc::Sender<ServerMessage>,
    ) -> Uuid {
        let id = Uuid::new_v4();
        let mut projects = self.lock();
        projects.entry(project_id.to_owned()).or_default().insert(
            id,
            Client {
                user_id: user.id.clone(),
                display_name: user.name.clone(),
                color: user.color.clone(),
                editing_line_id: None,
                last_active_at: now_ms(),
                sender,
            },
        );
        id
    }

    /// Remove a client.
    pub fn unregister(&self, project_id: &str, connection: Uuid) {
        let mut projects = self.lock();
        if let Some(clients) = projects.get_mut(project_id) {
            clients.remove(&connection);
            if clients.is_empty() {
                projects.remove(project_id);
            }
        }
    }

    /// Update the line a client is editing.
    pub fn set_editing(&self, project_id: &str, connection: Uuid, line_id: Option<String>) {
        let mut projects = self.lock();
        if let Some(client) = projects
            .get_mut(project_id)
            .and_then(|clients| clients.get_mut(&connection))
        {
            client.editing_line_id = line_id;
            client.last_active_at = now_ms();
        }
    }

    /// Presence list, optionally marking one user as self.
    #[must_use]
    pub fn presence(&self, project_id: &str, self_user: Option<&str>) -> Vec<PresenceUser> {
        let projects = self.lock();
        projects
            .get(project_id)
            .map(|clients| {
                clients
                    .values()
                    .map(|client| PresenceUser {
                        id: client.user_id.clone(),
                        name: client.display_name.clone(),
                        color: client.color.clone(),
                        is_self: self_user.is_some_and(|id| id == client.user_id),
                        editing_line_id: client.editing_line_id.clone(),
                        last_active_at: client.last_active_at,
                    })
                    .collect()
            })
            .unwrap_or_default()
    }

    /// Broadcast a message to every client of a project.
    pub fn broadcast(&self, project_id: &str, message: &ServerMessage) {
        let projects = self.lock();
        if let Some(clients) = projects.get(project_id) {
            for client in clients.values() {
                if client.sender.try_send(message.clone()).is_err() {
                    tracing::debug!("dropping WebSocket message for a slow client");
                }
            }
        }
    }

    /// Broadcast a message to every client except one connection.
    pub fn broadcast_except(&self, project_id: &str, except: Uuid, message: &ServerMessage) {
        let projects = self.lock();
        if let Some(clients) = projects.get(project_id) {
            for (id, client) in clients {
                if *id != except && client.sender.try_send(message.clone()).is_err() {
                    tracing::debug!("dropping WebSocket message for a slow client");
                }
            }
        }
    }

    /// Broadcast a fresh presence snapshot.
    pub fn broadcast_presence(&self, project_id: &str) {
        let users = self.presence(project_id, None);
        self.broadcast(project_id, &ServerMessage::Presence { users });
    }

    /// Number of connected clients for a project.
    #[must_use]
    pub fn connection_count(&self, project_id: &str) -> usize {
        self.lock().get(project_id).map_or(0, HashMap::len)
    }
}

/// Deterministic avatar colour from a user id.
#[must_use]
pub fn color_for(user_id: &str) -> String {
    const COLORS: [&str; 8] = [
        "#22c55e", "#3b82f6", "#f59e0b", "#ef4444", "#a855f7", "#06b6d4", "#84cc16", "#f97316",
    ];
    let hash = user_id.bytes().fold(0_u32, |acc, byte| {
        acc.wrapping_mul(31).wrapping_add(u32::from(byte))
    });
    let index = usize::try_from(hash % 8).unwrap_or(0);
    COLORS[index].to_owned()
}

fn now_ms() -> i64 {
    let duration = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default();
    i64::try_from(duration.as_millis()).unwrap_or(i64::MAX)
}
