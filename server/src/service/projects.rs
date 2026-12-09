//! Project import, creation, membership and snapshots.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use sqlx::Row;
use uuid::Uuid;

use crate::ass::{AssParseError, parse_ass};
use crate::auth::{CurrentUser, now_ms};
use crate::error::AppError;
use crate::models::{Role, Speaker, Style, SubtitleLine};
use crate::service::load_snapshot;
use crate::state::AppState;

const SPEAKER_COLORS: [&str; 8] = [
    "#e57373", "#64b5f6", "#81c784", "#ffb74d", "#ba68c8", "#4dd0e1", "#f06292", "#a1887f",
];

/// One dialogue row in the import preview.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DialoguePreview {
    /// Start ms.
    pub start_ms: i64,
    /// End ms.
    pub end_ms: i64,
    /// Style.
    pub style: String,
    /// Actor.
    pub actor: String,
    /// Text.
    pub text: String,
    /// Comment flag.
    pub comment: bool,
}

/// Import preview returned to the wizard.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportPreview {
    /// Draft token used by project creation.
    pub upload_id: String,
    /// Original name hint.
    pub name: String,
    /// Script Info.
    pub script_info: BTreeMap<String, String>,
    /// Parsed styles.
    pub styles: Vec<Style>,
    /// Parsed dialogues (first 200 entries to bound the response).
    pub dialogues: Vec<DialoguePreview>,
    /// Actors in first-seen order.
    pub actors: Vec<String>,
    /// Total dialogue count.
    pub line_count: usize,
    /// Unknown sections preserved verbatim, except Aegisub Project Garbage.
    pub extra_sections: Vec<String>,
    /// Non-fatal parse warnings.
    pub warnings: Vec<String>,
    /// Detected encoding.
    pub encoding: String,
}

/// Parse an uploaded document and persist a draft.
///
/// # Errors
///
/// Returns an error when the document is too large or cannot be parsed.
pub async fn preview_import(
    state: &AppState,
    user: &CurrentUser,
    name: &str,
    ass_text: &str,
) -> Result<ImportPreview, AppError> {
    if ass_text.len() > 64 * 1024 * 1024 {
        return Err(AppError::PayloadTooLarge);
    }
    let document =
        parse_ass(ass_text).map_err(|err: AssParseError| AppError::Invalid(err.to_string()))?;
    if document.lines.len() > state.config.max_lines {
        return Err(AppError::Invalid(format!(
            "document has more than {} lines",
            state.config.max_lines
        )));
    }
    let upload_id = Uuid::new_v4().to_string();
    crate::db_query!(
        "INSERT INTO import_drafts (id, user_id, name, ass_text, created_at) VALUES (?, ?, ?, ?, ?)",
    )
    .bind(&upload_id)
    .bind(&user.id)
    .bind(name)
    .bind(ass_text)
    .bind(now_ms())
    .execute(&state.db.pool)
    .await?;
    crate::db_query!("DELETE FROM import_drafts WHERE created_at < ?")
        .bind(now_ms() - 24 * 3600 * 1000)
        .execute(&state.db.pool)
        .await?;
    Ok(ImportPreview {
        upload_id,
        name: name.to_owned(),
        script_info: document.script_info,
        dialogues: document
            .lines
            .iter()
            .take(200)
            .map(|line| DialoguePreview {
                start_ms: line.start_ms,
                end_ms: line.end_ms,
                style: line.style.clone(),
                actor: line.actor.clone(),
                text: line.text.clone(),
                comment: line.comment,
            })
            .collect(),
        styles: document.styles,
        actors: document.actors,
        line_count: document.lines.len(),
        extra_sections: document.extra_sections,
        warnings: document.warnings,
        encoding: document.encoding,
    })
}

/// Payload for project creation.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateProjectRequest {
    /// Display name.
    pub name: String,
    /// Draft token from the preview.
    pub upload_id: Option<String>,
    /// Inline ASS text alternative to a draft.
    pub ass: Option<String>,
    /// Chinese default style.
    pub chinese_style: String,
    /// Foreign default style.
    pub foreign_style: String,
    /// Visible + steganographic watermark enabled.
    #[serde(default)]
    pub watermark_enabled: bool,
    /// Project audit enabled.
    #[serde(default)]
    pub audit_enabled: bool,
}

/// Created project handle.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CreatedProject {
    /// Project id.
    pub id: String,
    /// Initial revision.
    pub revision: i64,
}

/// Create a project from an ASS draft.
///
/// # Errors
///
/// Returns an error for invalid styles, missing drafts or database failures.
#[expect(
    clippy::too_many_lines,
    reason = "creating a project is one atomic import transaction"
)]
pub async fn create_project(
    state: &AppState,
    user: &CurrentUser,
    request: &CreateProjectRequest,
) -> Result<CreatedProject, AppError> {
    let name = request.name.trim();
    if name.is_empty() || name.chars().count() > 300 {
        return Err(AppError::Invalid(
            "project name must contain 1-300 characters".to_owned(),
        ));
    }
    let ass_text = if let Some(upload_id) = &request.upload_id {
        let row =
            crate::db_query!("SELECT ass_text FROM import_drafts WHERE id = ? AND user_id = ?",)
                .bind(upload_id)
                .bind(&user.id)
                .fetch_optional(&state.db.pool)
                .await?
                .ok_or_else(|| AppError::NotFound("import draft".to_owned()))?;
        crate::service::text_field(&row, "ass_text")?
    } else {
        request
            .ass
            .clone()
            .ok_or_else(|| AppError::Invalid("uploadId or ass is required".to_owned()))?
    };
    let document = parse_ass(&ass_text).map_err(|err| AppError::Invalid(err.to_string()))?;
    if document.lines.is_empty() {
        return Err(AppError::Invalid(
            "the document contains no dialogue lines".to_owned(),
        ));
    }
    if !document
        .styles
        .iter()
        .any(|style| style.name == request.chinese_style)
    {
        return Err(AppError::Invalid(format!(
            "Chinese style {:?} does not exist in the document",
            request.chinese_style
        )));
    }
    if !document
        .styles
        .iter()
        .any(|style| style.name == request.foreign_style)
    {
        return Err(AppError::Invalid(format!(
            "foreign style {:?} does not exist in the document",
            request.foreign_style
        )));
    }

    let project_id = Uuid::new_v4().to_string();
    let now = now_ms();
    let revision = 1_i64;
    let watermark_enabled = request.watermark_enabled;
    let audit_enabled = request.audit_enabled;
    let script_info = serde_json::to_string(&document.script_info)
        .map_err(|err| AppError::internal(format!("script info JSON: {err}")))?;
    let extra_sections = serde_json::to_string(&document.extra_sections)
        .map_err(|err| AppError::internal(format!("extra sections JSON: {err}")))?;
    let preamble = serde_json::to_string(&document.preamble)
        .map_err(|err| AppError::internal(format!("preamble JSON: {err}")))?;
    let mut tx = state.db.begin_write().await?;
    crate::db_query!(
        "INSERT INTO projects (id, name, created_by, chinese_style, foreign_style, revision, \
         script_info, extra_sections, preamble, original_ass, watermark_enabled, audit_enabled, \
         created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&project_id)
    .bind(name)
    .bind(&user.id)
    .bind(&request.chinese_style)
    .bind(&request.foreign_style)
    .bind(revision)
    .bind(script_info)
    .bind(extra_sections)
    .bind(preamble)
    .bind(&ass_text)
    .bind(i64::from(i32::from(watermark_enabled)))
    .bind(i64::from(i32::from(audit_enabled)))
    .bind(now)
    .bind(now)
    .execute(&mut *tx)
    .await?;
    crate::db_query!(
        "INSERT INTO project_members (project_id, user_id, role, created_at) VALUES (?, ?, 'owner', ?)",
    )
    .bind(&project_id)
    .bind(&user.id)
    .bind(now)
    .execute(&mut *tx)
    .await?;

    for (order, style) in document.styles.iter().enumerate() {
        let data = serde_json::to_string(style)
            .map_err(|err| AppError::internal(format!("style JSON: {err}")))?;
        crate::db_query!(
            "INSERT INTO styles (id, project_id, name, order_index, data) VALUES (?, ?, ?, ?, ?)",
        )
        .bind(Uuid::new_v4().to_string())
        .bind(&project_id)
        .bind(&style.name)
        .bind(i64::try_from(order).unwrap_or(i64::MAX))
        .bind(data)
        .execute(&mut *tx)
        .await?;
    }

    let mut speaker_index: BTreeMap<String, usize> = BTreeMap::new();
    for (index, actor) in document.actors.iter().enumerate() {
        let trimmed = actor.trim().to_owned();
        if trimmed.is_empty() || speaker_index.contains_key(&trimmed) {
            continue;
        }
        speaker_index.insert(trimmed.clone(), index);
        crate::db_query!(
            "INSERT INTO speakers (id, project_id, name, color, order_index, created_at, updated_at) \
             VALUES (?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(Uuid::new_v4().to_string())
        .bind(&project_id)
        .bind(&trimmed)
        .bind(SPEAKER_COLORS[index % SPEAKER_COLORS.len()])
        .bind(i64::try_from(index).unwrap_or(i64::MAX))
        .bind(now)
        .bind(now)
        .execute(&mut *tx)
        .await?;
    }

    for (position, line) in document.lines.iter().enumerate() {
        let mut stored: SubtitleLine = line.clone();
        "import".clone_into(&mut stored.updated_by);
        stored.updated_at = now;
        crate::db_query!(
            "INSERT INTO subtitle_lines (id, project_id, position, comment, layer, start_ms, \
             end_ms, style, actor, margin_l, margin_r, margin_v, effect, text, extradata, version, \
             updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?, ?)",
        )
        .bind(&stored.id)
        .bind(&project_id)
        .bind(i64::try_from(position).unwrap_or(i64::MAX))
        .bind(i64::from(i32::from(stored.comment)))
        .bind(stored.layer)
        .bind(stored.start_ms)
        .bind(stored.end_ms)
        .bind(&stored.style)
        .bind(&stored.actor)
        .bind(stored.margin_l)
        .bind(stored.margin_r)
        .bind(stored.margin_v)
        .bind(&stored.effect)
        .bind(&stored.text)
        .bind(stored.version)
        .bind(&stored.updated_by)
        .bind(stored.updated_at)
        .execute(&mut *tx)
        .await?;
    }

    for attachment in &document.attachments {
        crate::db_query!(
            "INSERT INTO attachments (id, project_id, kind, name, data, created_at) \
             VALUES (?, ?, ?, ?, ?, ?)",
        )
        .bind(Uuid::new_v4().to_string())
        .bind(&project_id)
        .bind(&attachment.kind)
        .bind(&attachment.name)
        .bind(&attachment.data)
        .bind(now)
        .execute(&mut *tx)
        .await?;
    }

    let operation_id = Uuid::new_v4().to_string();
    let summary = format!("导入 ASS（{} 行）", document.lines.len());
    crate::db_query!(
        "INSERT INTO operations (id, project_id, revision, client_id, user_id, user_name, action, \
         entity_type, entity_id, summary, forward, inverse, is_undo, at) \
         VALUES (?, ?, ?, '', ?, ?, 'import', 'project', ?, ?, '[]', '[]', 0, ?)",
    )
    .bind(&operation_id)
    .bind(&project_id)
    .bind(revision)
    .bind(&user.id)
    .bind(&user.display_name)
    .bind(&project_id)
    .bind(&summary)
    .bind(now)
    .execute(&mut *tx)
    .await?;

    if let Some(upload_id) = &request.upload_id {
        crate::db_query!("DELETE FROM import_drafts WHERE id = ?")
            .bind(upload_id)
            .execute(&mut *tx)
            .await?;
    }
    tx.commit().await?;
    Ok(CreatedProject {
        id: project_id,
        revision,
    })
}

/// List projects visible to a user.
///
/// # Errors
///
/// Returns an error when the query fails.
pub async fn list_projects(
    state: &AppState,
    user: &CurrentUser,
) -> Result<Vec<crate::models::ProjectSummary>, AppError> {
    let rows = if user.is_admin {
        crate::db_query!(
            "SELECT p.id, p.name, p.revision, p.updated_at, p.cover_version, COALESCE(pm.role, 'owner') AS role, \
             (SELECT COUNT(*) FROM subtitle_lines l WHERE l.project_id = p.id) AS line_count \
             FROM projects p LEFT JOIN project_members pm ON pm.project_id = p.id AND pm.user_id = ? \
             ORDER BY p.updated_at DESC",
        )
        .bind(&user.id)
        .fetch_all(&state.db.pool)
        .await?
    } else {
        crate::db_query!(
            "SELECT p.id, p.name, p.revision, p.updated_at, p.cover_version, pm.role, \
             (SELECT COUNT(*) FROM subtitle_lines l WHERE l.project_id = p.id) AS line_count \
             FROM projects p JOIN project_members pm ON pm.project_id = p.id \
             WHERE pm.user_id = ? ORDER BY p.updated_at DESC",
        )
        .bind(&user.id)
        .fetch_all(&state.db.pool)
        .await?
    };
    rows.iter()
        .map(|row| {
            Ok(crate::models::ProjectSummary {
                id: row.try_get("id")?,
                name: row.try_get("name")?,
                role: row.try_get("role")?,
                revision: row.try_get("revision")?,
                line_count: row.try_get("line_count")?,
                updated_at: row.try_get("updated_at")?,
                cover_version: row.try_get("cover_version")?,
            })
        })
        .collect()
}

/// List project members.
///
/// # Errors
///
/// Returns an error when the query fails.
pub async fn list_members(
    state: &AppState,
    project_id: &str,
) -> Result<Vec<crate::models::MemberEntry>, AppError> {
    let rows = crate::db_query!(
        "SELECT u.id AS user_id, u.username, u.display_name, pm.role \
         FROM project_members pm JOIN users u ON u.id = pm.user_id \
         WHERE pm.project_id = ? ORDER BY pm.created_at ASC",
    )
    .bind(project_id)
    .fetch_all(&state.db.pool)
    .await?;
    rows.iter()
        .map(|row| {
            Ok(crate::models::MemberEntry {
                user_id: row.try_get("user_id")?,
                username: row.try_get("username")?,
                display_name: row.try_get("display_name")?,
                role: row.try_get("role")?,
            })
        })
        .collect()
}

/// Add a member by username.
///
/// # Errors
///
/// Returns an error when the user is unknown or already a member.
pub async fn add_member(
    state: &AppState,
    project_id: &str,
    username: &str,
    role: Role,
) -> Result<(), AppError> {
    let user_id: Option<String> =
        crate::db_query_scalar!("SELECT id FROM users WHERE username = ? AND status = 'active'")
            .bind(username.trim())
            .fetch_optional(&state.db.pool)
            .await?;
    let user_id = user_id.ok_or_else(|| AppError::NotFound("user".to_owned()))?;
    let exists: i64 = crate::db_query_scalar!(
        "SELECT COUNT(*) FROM project_members WHERE project_id = ? AND user_id = ?",
    )
    .bind(project_id)
    .bind(&user_id)
    .fetch_one(&state.db.pool)
    .await?;
    if exists > 0 {
        return Err(AppError::Conflict("user is already a member".to_owned()));
    }
    crate::db_query!(
        "INSERT INTO project_members (project_id, user_id, role, created_at) VALUES (?, ?, ?, ?)",
    )
    .bind(project_id)
    .bind(&user_id)
    .bind(role.as_str())
    .bind(now_ms())
    .execute(&state.db.pool)
    .await?;
    Ok(())
}

/// Change a member's role.
///
/// # Errors
///
/// Returns an error when the membership is unknown or the last owner would be demoted.
pub async fn set_member_role(
    state: &AppState,
    project_id: &str,
    target_user_id: &str,
    role: Role,
) -> Result<(), AppError> {
    let current: Option<String> = crate::db_query_scalar!(
        "SELECT role FROM project_members WHERE project_id = ? AND user_id = ?"
    )
    .bind(project_id)
    .bind(target_user_id)
    .fetch_optional(&state.db.pool)
    .await?;
    let Some(current) = current else {
        return Err(AppError::NotFound("member".to_owned()));
    };
    if current == Role::Owner.as_str() && role != Role::Owner {
        let owners: i64 = crate::db_query_scalar!(
            "SELECT COUNT(*) FROM project_members WHERE project_id = ? AND role = 'owner'",
        )
        .bind(project_id)
        .fetch_one(&state.db.pool)
        .await?;
        if owners <= 1 {
            return Err(AppError::Conflict(
                "cannot demote the last project owner".to_owned(),
            ));
        }
    }
    crate::db_query!("UPDATE project_members SET role = ? WHERE project_id = ? AND user_id = ?")
        .bind(role.as_str())
        .bind(project_id)
        .bind(target_user_id)
        .execute(&state.db.pool)
        .await?;
    Ok(())
}

/// Remove a member.
///
/// # Errors
///
/// Returns an error when the membership is unknown or it is the last owner.
pub async fn remove_member(
    state: &AppState,
    project_id: &str,
    target_user_id: &str,
) -> Result<(), AppError> {
    let current: Option<String> = crate::db_query_scalar!(
        "SELECT role FROM project_members WHERE project_id = ? AND user_id = ?"
    )
    .bind(project_id)
    .bind(target_user_id)
    .fetch_optional(&state.db.pool)
    .await?;
    let Some(current) = current else {
        return Err(AppError::NotFound("member".to_owned()));
    };
    if current == Role::Owner.as_str() {
        let owners: i64 = crate::db_query_scalar!(
            "SELECT COUNT(*) FROM project_members WHERE project_id = ? AND role = 'owner'",
        )
        .bind(project_id)
        .fetch_one(&state.db.pool)
        .await?;
        if owners <= 1 {
            return Err(AppError::Conflict(
                "cannot remove the last project owner".to_owned(),
            ));
        }
    }
    crate::db_query!("DELETE FROM project_members WHERE project_id = ? AND user_id = ?")
        .bind(project_id)
        .bind(target_user_id)
        .execute(&state.db.pool)
        .await?;
    Ok(())
}

/// Delete a project and all of its data.
///
/// # Errors
///
/// Returns an error when the delete fails.
pub async fn delete_project(state: &AppState, project_id: &str) -> Result<(), AppError> {
    let jobs = crate::db_query!(
        "SELECT id FROM processing_jobs WHERE project_id = ? AND state IN ('queued', 'running')",
    )
    .bind(project_id)
    .fetch_all(&state.db.pool)
    .await?;
    for row in &jobs {
        let job_id: String = row.try_get("id")?;
        crate::db_query!(
            "UPDATE processing_jobs SET cancel_requested = 1, updated_at = ? WHERE id = ?",
        )
        .bind(crate::auth::now_ms())
        .bind(&job_id)
        .execute(&state.db.pool)
        .await?;
        state.jobs.cancel(&job_id);
    }
    for _ in 0..50 {
        if jobs.iter().all(|row| !state.jobs.is_running(row.get("id"))) {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    if jobs.iter().any(|row| state.jobs.is_running(row.get("id"))) {
        return Err(AppError::Conflict(
            "媒体任务正在停止，请稍后重试项目删除".to_owned(),
        ));
    }
    let assets = crate::db_query!("SELECT id FROM media_assets WHERE project_id = ?")
        .bind(project_id)
        .fetch_all(&state.db.pool)
        .await?;
    let aborted = crate::api::uploads::abort_project_uploads(state, project_id).await;
    match crate::storage::delete_project_objects(state, project_id).await {
        Ok(deleted) => {
            tracing::info!(%project_id, aborted, deleted, "project object storage cleaned");
        }
        Err(error) => {
            tracing::warn!(%project_id, %error, "project object storage cleanup failed");
        }
    }
    crate::db_query!("DELETE FROM projects WHERE id = ?")
        .bind(project_id)
        .execute(&state.db.pool)
        .await?;
    crate::service::fonts::remove_project_fonts(state, project_id);
    crate::service::covers::remove(state, project_id);
    for row in assets {
        let asset_id: String = row.try_get("id")?;
        if let Err(error) = tokio::fs::remove_dir_all(state.config.asset_dir(&asset_id)).await {
            tracing::warn!(%asset_id, %error, "project local media cleanup failed");
        }
    }
    Ok(())
}

/// Snapshot descriptor.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotInfo {
    /// Snapshot id.
    pub id: String,
    /// Revision.
    pub revision: i64,
    /// Creation time.
    pub created_at: i64,
}

/// Create a snapshot at the current revision.
///
/// # Errors
///
/// Returns an error when the snapshot cannot be stored.
pub async fn create_snapshot(state: &AppState, project_id: &str) -> Result<SnapshotInfo, AppError> {
    let Some(snapshot) = load_snapshot(&state.db.pool, project_id).await? else {
        return Err(AppError::NotFound("project".to_owned()));
    };
    let preamble = crate::service::load_preamble(&state.db.pool, project_id).await?;
    let encoded = serde_json::to_string(&serde_json::json!({
        "revision": snapshot.revision,
        "meta": snapshot.meta,
        "styles": snapshot.styles,
        "speakers": snapshot.speakers,
        "lines": snapshot.lines,
        "media": snapshot.media,
        "preamble": preamble,
    }))
    .map_err(|err| AppError::internal(format!("snapshot JSON: {err}")))?;
    let id = Uuid::new_v4().to_string();
    let created_at = now_ms();
    crate::db_query!(
        "INSERT INTO project_snapshots (id, project_id, revision, data, created_at) \
         VALUES (?, ?, ?, ?, ?)",
    )
    .bind(&id)
    .bind(project_id)
    .bind(snapshot.revision)
    .bind(encoded)
    .bind(created_at)
    .execute(&state.db.pool)
    .await?;
    Ok(SnapshotInfo {
        id,
        revision: snapshot.revision,
        created_at,
    })
}

/// List snapshots newest first.
///
/// # Errors
///
/// Returns an error when the query fails.
pub async fn list_snapshots(
    state: &AppState,
    project_id: &str,
) -> Result<Vec<SnapshotInfo>, AppError> {
    let rows = crate::db_query!(
        "SELECT id, revision, created_at FROM project_snapshots WHERE project_id = ? \
         ORDER BY revision DESC LIMIT 100",
    )
    .bind(project_id)
    .fetch_all(&state.db.pool)
    .await?;
    rows.iter()
        .map(|row| {
            Ok(SnapshotInfo {
                id: row.try_get("id")?,
                revision: row.try_get("revision")?,
                created_at: row.try_get("created_at")?,
            })
        })
        .collect()
}

/// Restore a snapshot as a new revision.
///
/// # Errors
///
/// Returns an error when the snapshot is missing, malformed or cannot be applied.
#[expect(
    clippy::too_many_lines,
    reason = "restoring is one atomic replacement transaction"
)]
pub async fn restore_snapshot(
    state: &AppState,
    user: &CurrentUser,
    project_id: &str,
    snapshot_id: &str,
) -> Result<i64, AppError> {
    let row =
        crate::db_query!("SELECT data FROM project_snapshots WHERE id = ? AND project_id = ?")
            .bind(snapshot_id)
            .bind(project_id)
            .fetch_optional(&state.db.pool)
            .await?
            .ok_or_else(|| AppError::NotFound("snapshot".to_owned()))?;
    let raw = crate::service::text_field(&row, "data")?;
    let snapshot: serde_json::Value = serde_json::from_str(&raw)
        .map_err(|err| AppError::internal(format!("snapshot JSON: {err}")))?;
    let styles: Vec<Style> = serde_json::from_value(
        snapshot
            .get("styles")
            .cloned()
            .unwrap_or_else(|| serde_json::json!([])),
    )
    .map_err(|err| AppError::internal(format!("snapshot styles: {err}")))?;
    let speakers: Vec<Speaker> = serde_json::from_value(
        snapshot
            .get("speakers")
            .cloned()
            .unwrap_or_else(|| serde_json::json!([])),
    )
    .map_err(|err| AppError::internal(format!("snapshot speakers: {err}")))?;
    let lines: Vec<SubtitleLine> = serde_json::from_value(
        snapshot
            .get("lines")
            .cloned()
            .unwrap_or_else(|| serde_json::json!([])),
    )
    .map_err(|err| AppError::internal(format!("snapshot lines: {err}")))?;
    let meta = snapshot.get("meta");
    let chinese = meta
        .and_then(|meta| meta.get("chineseStyle"))
        .and_then(serde_json::Value::as_str);
    let foreign = meta
        .and_then(|meta| meta.get("foreignStyle"))
        .and_then(serde_json::Value::as_str);
    let script_info = meta
        .and_then(|meta| meta.get("scriptInfo"))
        .map(serde_json::to_string)
        .transpose()
        .map_err(|err| AppError::internal(format!("snapshot script info: {err}")))?;
    let extra_sections = meta
        .and_then(|meta| meta.get("extraSections"))
        .map(serde_json::to_string)
        .transpose()
        .map_err(|err| AppError::internal(format!("snapshot extra sections: {err}")))?;
    let preamble = snapshot
        .get("preamble")
        .map(serde_json::to_string)
        .transpose()
        .map_err(|err| AppError::internal(format!("snapshot preamble: {err}")))?;
    let current: i64 = crate::db_query_scalar!("SELECT revision FROM projects WHERE id = ?")
        .bind(project_id)
        .fetch_one(&state.db.pool)
        .await?;
    let revision = current + 1;
    let now = now_ms();
    let mut tx = state.db.begin_write().await?;
    crate::db_query!("DELETE FROM subtitle_lines WHERE project_id = ?")
        .bind(project_id)
        .execute(&mut *tx)
        .await?;
    crate::db_query!("DELETE FROM speakers WHERE project_id = ?")
        .bind(project_id)
        .execute(&mut *tx)
        .await?;
    crate::db_query!("DELETE FROM styles WHERE project_id = ?")
        .bind(project_id)
        .execute(&mut *tx)
        .await?;
    for (order, style) in styles.iter().enumerate() {
        let data = serde_json::to_string(style)
            .map_err(|err| AppError::internal(format!("style JSON: {err}")))?;
        crate::db_query!(
            "INSERT INTO styles (id, project_id, name, order_index, data) VALUES (?, ?, ?, ?, ?)",
        )
        .bind(Uuid::new_v4().to_string())
        .bind(project_id)
        .bind(&style.name)
        .bind(i64::try_from(order).unwrap_or(i64::MAX))
        .bind(data)
        .execute(&mut *tx)
        .await?;
    }
    for speaker in &speakers {
        crate::db_query!(
            "INSERT INTO speakers (id, project_id, name, color, order_index, created_at, updated_at) \
             VALUES (?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(&speaker.id)
        .bind(project_id)
        .bind(&speaker.name)
        .bind(&speaker.color)
        .bind(speaker.order)
        .bind(now)
        .bind(now)
        .execute(&mut *tx)
        .await?;
    }
    for (position, line) in lines.iter().enumerate() {
        crate::db_query!(
            "INSERT INTO subtitle_lines (id, project_id, position, comment, layer, start_ms, \
             end_ms, style, actor, margin_l, margin_r, margin_v, effect, text, extradata, version, \
             updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?, ?)",
        )
        .bind(&line.id)
        .bind(project_id)
        .bind(i64::try_from(position).unwrap_or(i64::MAX))
        .bind(i64::from(i32::from(line.comment)))
        .bind(line.layer)
        .bind(line.start_ms)
        .bind(line.end_ms)
        .bind(&line.style)
        .bind(&line.actor)
        .bind(line.margin_l)
        .bind(line.margin_r)
        .bind(line.margin_v)
        .bind(&line.effect)
        .bind(&line.text)
        .bind(line.version)
        .bind(&line.updated_by)
        .bind(line.updated_at)
        .execute(&mut *tx)
        .await?;
    }
    if let Some(chinese) = chinese {
        crate::db_query!("UPDATE projects SET chinese_style = ? WHERE id = ?")
            .bind(chinese)
            .bind(project_id)
            .execute(&mut *tx)
            .await?;
    }
    if let Some(foreign) = foreign {
        crate::db_query!("UPDATE projects SET foreign_style = ? WHERE id = ?")
            .bind(foreign)
            .bind(project_id)
            .execute(&mut *tx)
            .await?;
    }
    if let Some(script_info) = script_info {
        crate::db_query!("UPDATE projects SET script_info = ? WHERE id = ?")
            .bind(script_info)
            .bind(project_id)
            .execute(&mut *tx)
            .await?;
    }
    if let Some(extra_sections) = extra_sections {
        crate::db_query!("UPDATE projects SET extra_sections = ? WHERE id = ?")
            .bind(extra_sections)
            .bind(project_id)
            .execute(&mut *tx)
            .await?;
    }
    if let Some(preamble) = preamble {
        crate::db_query!("UPDATE projects SET preamble = ? WHERE id = ?")
            .bind(preamble)
            .bind(project_id)
            .execute(&mut *tx)
            .await?;
    }
    crate::db_query!("UPDATE projects SET revision = ?, updated_at = ? WHERE id = ?")
        .bind(revision)
        .bind(now)
        .bind(project_id)
        .execute(&mut *tx)
        .await?;
    crate::db_query!(
        "INSERT INTO operations (id, project_id, revision, client_id, user_id, user_name, action, \
         entity_type, entity_id, summary, forward, inverse, is_undo, at) \
         VALUES (?, ?, ?, '', ?, ?, 'restore-snapshot', 'project', ?, ?, '[]', '[]', 0, ?)",
    )
    .bind(Uuid::new_v4().to_string())
    .bind(project_id)
    .bind(revision)
    .bind(&user.id)
    .bind(&user.display_name)
    .bind(project_id)
    .bind(format!("恢复快照 {snapshot_id}"))
    .bind(now)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(revision)
}
