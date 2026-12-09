//! Transactional mutation application with idempotency and version checks.

use std::collections::{HashMap, HashSet};

use sqlx::Row;

use crate::auth::{CurrentUser, now_ms};
use crate::error::AppError;
use crate::models::{
    ApplyConflict, ApplyRequest, LinePatch, LineUpdate, Mutation, OperationEntry, Role,
    SpeakerPatch, Style, SubtitleLine,
};
use crate::state::AppState;

use super::row_to_line;

/// Successful operation application.
#[derive(Debug)]
pub struct Applied {
    /// New project revision.
    pub revision: i64,
    /// Idempotent replay.
    pub duplicate: bool,
    /// Audit entry.
    pub entry: OperationEntry,
    /// Applied mutations.
    pub mutations: Vec<Mutation>,
}

/// Failure carrying either structured conflicts or a normal error.
#[derive(Debug)]
pub enum ApplyFailure {
    /// Version conflicts detected before any write.
    Conflict(Vec<ApplyConflict>),
    /// Validation, permission or database failure.
    App(AppError),
}

impl From<AppError> for ApplyFailure {
    fn from(error: AppError) -> Self {
        Self::App(error)
    }
}

impl From<sqlx::Error> for ApplyFailure {
    fn from(error: sqlx::Error) -> Self {
        Self::App(AppError::from(error))
    }
}

impl ApplyFailure {
    /// Whether the failure was a transaction that lost a race with another writer.
    fn is_busy(&self) -> bool {
        matches!(self, Self::App(error) if error.is_busy())
    }
}

fn kind_name(mutation: &Mutation) -> &'static str {
    match mutation {
        Mutation::UpdateLines { .. } => "update-lines",
        Mutation::InsertLines { .. } => "insert-lines",
        Mutation::DeleteLines { .. } => "delete-lines",
        Mutation::MoveLines { .. } => "move-lines",
        Mutation::AddSpeaker { .. } => "add-speaker",
        Mutation::UpdateSpeaker { .. } => "update-speaker",
        Mutation::RenameSpeaker { .. } => "rename-speaker",
        Mutation::MergeSpeakers { .. } => "merge-speakers",
        Mutation::DeleteSpeaker { .. } => "delete-speaker",
        Mutation::SetDefaultStyles { .. } => "set-default-styles",
        Mutation::ReplaceStyles { .. } => "replace-styles",
    }
}

fn entity(mutation: &Mutation) -> (&'static str, String) {
    match mutation {
        Mutation::UpdateLines { updates } => (
            "line",
            updates
                .first()
                .map_or_else(String::new, |update| update.id.clone()),
        ),
        Mutation::InsertLines { lines, .. } => (
            "line",
            lines
                .first()
                .map_or_else(String::new, |line| line.id.clone()),
        ),
        Mutation::DeleteLines { lines } => (
            "line",
            lines
                .first()
                .map_or_else(String::new, |line| line.id.clone()),
        ),
        Mutation::MoveLines { ids, .. } => ("line", ids.first().cloned().unwrap_or_default()),
        Mutation::AddSpeaker { speaker } => ("speaker", speaker.id.clone()),
        Mutation::UpdateSpeaker { id, .. }
        | Mutation::RenameSpeaker { id, .. }
        | Mutation::DeleteSpeaker { id, .. } => ("speaker", id.clone()),
        Mutation::MergeSpeakers { into_id, .. } => ("speaker", into_id.clone()),
        Mutation::SetDefaultStyles { .. } | Mutation::ReplaceStyles { .. } => {
            ("style", "styles".to_owned())
        }
    }
}

fn summarize(mutations: &[Mutation], is_undo: bool) -> String {
    let prefix = if is_undo { "撤销：" } else { "" };
    let Some(first) = mutations.first() else {
        return format!("{prefix}空操作");
    };
    let body = match first {
        Mutation::UpdateLines { updates } => format!("修改 {} 行", updates.len()),
        Mutation::InsertLines { lines, .. } => format!("插入 {} 行", lines.len()),
        Mutation::DeleteLines { lines } => format!("删除 {} 行", lines.len()),
        Mutation::MoveLines { ids, .. } => format!("移动 {} 行", ids.len()),
        Mutation::AddSpeaker { speaker } => format!("新建说话人「{}」", speaker.name),
        Mutation::UpdateSpeaker { .. } => "修改说话人".to_owned(),
        Mutation::RenameSpeaker { name, .. } => format!("重命名说话人为「{name}」"),
        Mutation::MergeSpeakers { from_ids, .. } => format!("合并 {} 个说话人", from_ids.len()),
        Mutation::DeleteSpeaker { .. } => "删除说话人".to_owned(),
        Mutation::SetDefaultStyles { .. } => "修改默认样式".to_owned(),
        Mutation::ReplaceStyles { styles } => format!("更新 {} 个样式", styles.len()),
    };
    format!("{prefix}{body}")
}

fn validate_name(value: &str, max_len: usize) -> Result<String, AppError> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return Err(AppError::Invalid(
            "speaker name must not be empty".to_owned(),
        ));
    }
    if trimmed.contains(',') || trimmed.contains('\n') || trimmed.contains('\r') {
        return Err(AppError::Invalid(
            "speaker name must not contain commas or newlines".to_owned(),
        ));
    }
    if trimmed.chars().count() > max_len {
        return Err(AppError::Invalid(format!(
            "speaker name is longer than {max_len} characters"
        )));
    }
    Ok(trimmed.to_owned())
}

fn validate_patch(patch: &LinePatch, state: &AppState) -> Result<(), AppError> {
    patch.validate().map_err(AppError::Invalid)?;
    if let Some(actor) = &patch.actor {
        if !actor.trim().is_empty() {
            validate_name(actor, state.config.max_speaker_name)?;
        }
    }
    Ok(())
}

fn validate_line(line: &SubtitleLine, state: &AppState) -> Result<(), AppError> {
    if line.start_ms < 0 || line.end_ms <= line.start_ms {
        return Err(AppError::Invalid(format!(
            "line {} has invalid time range",
            line.id
        )));
    }
    if line.margin_l < 0 || line.margin_r < 0 || line.margin_v < 0 || line.layer < 0 {
        return Err(AppError::Invalid(format!(
            "line {} has a negative margin, layer or time",
            line.id
        )));
    }
    if !line.actor.trim().is_empty() {
        validate_name(&line.actor, state.config.max_speaker_name)?;
    }
    Ok(())
}

fn effective_line(base: &SubtitleLine, patch: &LinePatch) -> SubtitleLine {
    let mut line = base.clone();
    patch.apply(&mut line);
    line
}

#[expect(
    clippy::too_many_lines,
    reason = "the transaction is deliberately explicit so every mutation has one auditable path"
)]
async fn apply_inner(
    state: &AppState,
    user: &CurrentUser,
    project_id: &str,
    request: &ApplyRequest,
) -> Result<Applied, ApplyFailure> {
    let mut tx = state.db.begin_write().await?;

    if let Some(existing) =
        crate::db_query!("SELECT revision, project_id FROM operations WHERE id = ?")
            .bind(&request.operation_id)
            .fetch_optional(&mut *tx)
            .await?
    {
        let revision: i64 = existing.try_get("revision")?;
        let existing_project: String = existing.try_get("project_id")?;
        if existing_project != project_id {
            return Err(AppError::Invalid(
                "operationId was already used for another project".to_owned(),
            )
            .into());
        }
        let entry = OperationEntry {
            id: request.operation_id.clone(),
            revision,
            user_id: user.id.clone(),
            user_name: user.display_name.clone(),
            action: "duplicate".to_owned(),
            entity_type: "project".to_owned(),
            entity_id: project_id.to_owned(),
            summary: "重复操作（幂等）".to_owned(),
            at: now_ms(),
            is_undo: false,
        };
        return Ok(Applied {
            revision,
            duplicate: true,
            entry,
            mutations: Vec::new(),
        });
    }

    let project_row = crate::db_query!(
        "SELECT revision, script_info, extra_sections, chinese_style, foreign_style \
         FROM projects WHERE id = ?",
    )
    .bind(project_id)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(|| AppError::NotFound("project".to_owned()))?;
    let base_revision: i64 = project_row.try_get("revision")?;
    if request.strict_versions {
        if let Some(expected) = request.base_revision {
            if expected != base_revision {
                return Err(AppError::Conflict(format!(
                    "项目已被更新（当前 revision {base_revision}，预期 {expected}）"
                ))
                .into());
            }
        }
    }

    let line_rows = crate::db_query!(
        "SELECT id, comment, layer, start_ms, end_ms, style, actor, margin_l, margin_r, \
         margin_v, effect, text, version, updated_by, updated_at \
         FROM subtitle_lines WHERE project_id = ? ORDER BY position ASC, id ASC",
    )
    .bind(project_id)
    .fetch_all(&mut *tx)
    .await?;
    let mut lines: Vec<SubtitleLine> = line_rows
        .iter()
        .map(row_to_line)
        .collect::<Result<_, _>>()?;

    let style_rows =
        crate::db_query!("SELECT data FROM styles WHERE project_id = ? ORDER BY order_index ASC")
            .bind(project_id)
            .fetch_all(&mut *tx)
            .await?;
    let mut styles: Vec<Style> = style_rows
        .iter()
        .map(|row| {
            let data = crate::service::text_field(row, "data")?;
            serde_json::from_str(&data)
                .map_err(|err| AppError::internal(format!("invalid style JSON: {err}")))
        })
        .collect::<Result<_, _>>()?;

    let speaker_rows = crate::db_query!(
        "SELECT id, name, color, order_index, 0 AS line_count FROM speakers \
         WHERE project_id = ? ORDER BY order_index ASC, name ASC",
    )
    .bind(project_id)
    .fetch_all(&mut *tx)
    .await?;
    let mut speaker_names: Vec<String> = speaker_rows
        .iter()
        .map(|row| row.try_get("name").map_err(AppError::from))
        .collect::<Result<_, _>>()?;
    let mut next_speaker_order: i64 = speaker_rows
        .iter()
        .map(|row| row.try_get::<i64, _>("order_index"))
        .collect::<Result<Vec<_>, _>>()?
        .into_iter()
        .max()
        .map_or(0, |value| value + 1);

    // Validate every mutation before the first write.
    let mut index: HashMap<String, SubtitleLine> = lines
        .iter()
        .map(|line| (line.id.clone(), line.clone()))
        .collect();
    let mut conflicts = Vec::new();
    for (line_id, expected) in &request.expected_versions {
        let Some(current) = index.get(line_id) else {
            return Err(AppError::Invalid(format!("line {line_id} does not exist")).into());
        };
        if current.version != *expected {
            conflicts.push(ApplyConflict {
                line_id: line_id.clone(),
                server_line: current.clone(),
                attempted_patch: LinePatch::default(),
            });
        }
    }
    for mutation in &request.mutations {
        match mutation {
            Mutation::UpdateLines { updates } => {
                for update in updates {
                    let Some(current) = index.get(&update.id) else {
                        return Err(AppError::Invalid(format!(
                            "line {} does not exist",
                            update.id
                        ))
                        .into());
                    };
                    if current.version != update.base_version {
                        conflicts.push(ApplyConflict {
                            line_id: update.id.clone(),
                            server_line: current.clone(),
                            attempted_patch: update.patch.clone(),
                        });
                        continue;
                    }
                    validate_patch(&update.patch, state)?;
                    validate_line(&effective_line(current, &update.patch), state)?;
                }
            }
            Mutation::InsertLines { lines: insert, .. } => {
                if index.len() + insert.len() > state.config.max_lines {
                    return Err(AppError::Invalid("project line limit exceeded".to_owned()).into());
                }
                let mut seen = HashSet::new();
                for line in insert {
                    if index.contains_key(&line.id) || !seen.insert(line.id.clone()) {
                        if request.strict_versions {
                            return Err(AppError::Conflict(format!(
                                "行 id {} 已被占用，无法回滚",
                                line.id
                            ))
                            .into());
                        }
                        return Err(AppError::Invalid(format!(
                            "line id {} already exists",
                            line.id
                        ))
                        .into());
                    }
                    validate_line(line, state)?;
                }
            }
            Mutation::DeleteLines { lines: deleted } => {
                if request.strict_versions {
                    for line in deleted {
                        let Some(current) = index.get(&line.id) else {
                            return Err(AppError::Conflict(format!(
                                "行 {} 已不存在，无法回滚",
                                line.id
                            ))
                            .into());
                        };
                        if current.version != line.version {
                            return Err(ApplyFailure::Conflict(vec![ApplyConflict {
                                line_id: line.id.clone(),
                                server_line: current.clone(),
                                attempted_patch: LinePatch::default(),
                            }]));
                        }
                    }
                }
            }
            Mutation::MoveLines { ids, .. } => {
                if request.strict_versions {
                    for id in ids {
                        if !index.contains_key(id) {
                            return Err(
                                AppError::Conflict(format!("行 {id} 已不存在，无法回滚")).into()
                            );
                        }
                    }
                }
            }
            Mutation::AddSpeaker { speaker } => {
                let name = validate_name(&speaker.name, state.config.max_speaker_name)?;
                if speaker_names.contains(&name) {
                    return Err(
                        AppError::Conflict(format!("speaker {name:?} already exists")).into(),
                    );
                }
                if request.strict_versions {
                    let exists: i64 = crate::db_query_scalar!(
                        "SELECT COUNT(*) FROM speakers WHERE project_id = ? AND id = ?",
                    )
                    .bind(project_id)
                    .bind(&speaker.id)
                    .fetch_one(&mut *tx)
                    .await?;
                    if exists > 0 {
                        return Err(AppError::Conflict(format!(
                            "说话人 id {} 已被占用，无法回滚",
                            speaker.id
                        ))
                        .into());
                    }
                }
            }
            Mutation::UpdateSpeaker { patch, .. } => {
                if let Some(name) = &patch.name {
                    validate_name(name, state.config.max_speaker_name)?;
                }
            }
            Mutation::RenameSpeaker { id, name } => {
                let name = validate_name(name, state.config.max_speaker_name)?;
                if speaker_names.iter().any(|known| known == &name) {
                    let current: Option<String> = crate::db_query_scalar!(
                        "SELECT name FROM speakers WHERE project_id = ? AND id = ?",
                    )
                    .bind(project_id)
                    .bind(id)
                    .fetch_optional(&mut *tx)
                    .await?;
                    if current.as_deref() != Some(name.as_str()) {
                        return Err(
                            AppError::Conflict(format!("speaker {name:?} already exists")).into(),
                        );
                    }
                }
            }
            Mutation::MergeSpeakers { into_id, .. } => {
                let count: i64 = crate::db_query_scalar!(
                    "SELECT COUNT(*) FROM speakers WHERE project_id = ? AND id = ?",
                )
                .bind(project_id)
                .bind(into_id)
                .fetch_one(&mut *tx)
                .await?;
                if count == 0 {
                    return Err(AppError::Invalid("merge target not found".to_owned()).into());
                }
            }
            Mutation::DeleteSpeaker { id, .. } => {
                let row =
                    crate::db_query!("SELECT name FROM speakers WHERE project_id = ? AND id = ?",)
                        .bind(project_id)
                        .bind(id)
                        .fetch_optional(&mut *tx)
                        .await?;
                let Some(row) = row else {
                    if request.strict_versions {
                        return Err(
                            AppError::Conflict(format!("说话人 {id} 已不存在，无法回滚")).into(),
                        );
                    }
                    return Err(AppError::Invalid("speaker not found".to_owned()).into());
                };
                if request.strict_versions {
                    let name: String = row.try_get("name")?;
                    if index.values().any(|line| line.actor == name) {
                        return Err(AppError::Conflict(format!(
                            "说话人「{name}」仍被行引用，无法回滚删除"
                        ))
                        .into());
                    }
                }
            }
            Mutation::SetDefaultStyles { chinese, foreign } => {
                for name in [chinese, foreign].into_iter().flatten() {
                    if !styles.iter().any(|style| &style.name == name) {
                        return Err(
                            AppError::Invalid(format!("style {name:?} does not exist")).into()
                        );
                    }
                }
            }
            Mutation::ReplaceStyles { styles: next } => {
                if next.is_empty() {
                    return Err(AppError::Invalid("styles must not be empty".to_owned()).into());
                }
                let mut names = HashSet::new();
                for style in next {
                    if style.name.trim().is_empty() || !names.insert(style.name.clone()) {
                        return Err(AppError::Invalid(
                            "style names must be non-empty and unique".to_owned(),
                        )
                        .into());
                    }
                }
            }
        }
    }
    if !conflicts.is_empty() {
        return Err(ApplyFailure::Conflict(conflicts));
    }

    let now = now_ms();
    let mut inverse: Vec<Mutation> = Vec::new();
    let mut auto_speakers: Vec<String> = Vec::new();

    for mutation in &request.mutations {
        match mutation {
            Mutation::UpdateLines { updates } => {
                let before = updates
                    .iter()
                    .filter_map(|update| {
                        index
                            .get(&update.id)
                            .map(|line| (update.id.clone(), line.clone()))
                    })
                    .collect::<Vec<_>>();
                for update in updates {
                    let mut line = index
                        .get(&update.id)
                        .cloned()
                        .ok_or_else(|| AppError::Invalid("line disappeared".to_owned()))?;
                    update.patch.apply(&mut line);
                    line.version = update.base_version + 1;
                    line.updated_by.clone_from(&user.display_name);
                    line.updated_at = now;
                    let actor = line.actor.trim().to_owned();
                    if !actor.is_empty() && !speaker_names.iter().any(|name| name == &actor) {
                        auto_speakers.push(actor);
                    }
                    let result = crate::db_query!(
                        "UPDATE subtitle_lines SET comment = ?, layer = ?, start_ms = ?, end_ms = ?, \
                         style = ?, actor = ?, margin_l = ?, margin_r = ?, margin_v = ?, effect = ?, \
                         text = ?, version = ?, updated_by = ?, updated_at = ? \
                         WHERE project_id = ? AND id = ? AND version = ?",
                    )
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
                    .bind(project_id)
                    .bind(&line.id)
                    .bind(update.base_version)
                    .execute(&mut *tx)
                    .await?;
                    if result.rows_affected() != 1 {
                        return Err(ApplyFailure::Conflict(vec![ApplyConflict {
                            line_id: update.id.clone(),
                            server_line: line,
                            attempted_patch: update.patch.clone(),
                        }]));
                    }
                    index.insert(line.id.clone(), line);
                }
                let patches = before
                    .iter()
                    .map(|(id, line)| {
                        let patch = LinePatch {
                            comment: Some(line.comment),
                            layer: Some(line.layer),
                            start_ms: Some(line.start_ms),
                            end_ms: Some(line.end_ms),
                            style: Some(line.style.clone()),
                            actor: Some(line.actor.clone()),
                            margin_l: Some(line.margin_l),
                            margin_r: Some(line.margin_r),
                            margin_v: Some(line.margin_v),
                            effect: Some(line.effect.clone()),
                            text: Some(line.text.clone()),
                        };
                        LineUpdate {
                            id: id.clone(),
                            base_version: line.version + 1,
                            patch,
                        }
                    })
                    .collect();
                inverse.push(Mutation::UpdateLines { updates: patches });
            }
            Mutation::InsertLines {
                after_id,
                lines: insert,
            } => {
                let start = match after_id {
                    Some(anchor) => position_of(&mut tx, project_id, anchor).await? + 1,
                    None => 0,
                };
                crate::db_query!(
                    "UPDATE subtitle_lines SET position = position + ? WHERE project_id = ? AND position >= ?",
                )
                .bind(i64::try_from(insert.len()).unwrap_or(i64::MAX))
                .bind(project_id)
                .bind(start)
                .execute(&mut *tx)
                .await?;
                let mut inserted_lines = Vec::with_capacity(insert.len());
                for (offset, source) in insert.iter().enumerate() {
                    let mut line = source.clone();
                    line.version = 1;
                    line.updated_by.clone_from(&user.display_name);
                    line.updated_at = now;
                    let position = start + i64::try_from(offset).unwrap_or(0);
                    insert_line(&mut tx, project_id, position, &line).await?;
                    let actor = line.actor.trim().to_owned();
                    if !actor.is_empty() && !speaker_names.iter().any(|name| name == &actor) {
                        auto_speakers.push(actor);
                    }
                    index.insert(line.id.clone(), line.clone());
                    inserted_lines.push(line.clone());
                    lines.push(line);
                }
                inverse.push(Mutation::DeleteLines {
                    lines: inserted_lines,
                });
            }
            Mutation::DeleteLines { lines: deleted } => {
                let deleted_ids: HashSet<String> =
                    deleted.iter().map(|line| line.id.clone()).collect();
                let order: Vec<String> = lines.iter().map(|line| line.id.clone()).collect();
                // Preserve original positions in the stored inverse. Group deleted
                // rows into contiguous blocks and anchor each block after its last
                // surviving predecessor.
                let mut block_start = None;
                for (position, line_id) in order.iter().enumerate() {
                    let is_deleted = deleted_ids.contains(line_id);
                    match (block_start, is_deleted) {
                        (None, true) => block_start = Some(position),
                        (Some(start), false) => {
                            let block: Vec<SubtitleLine> = order[start..position]
                                .iter()
                                .filter_map(|id| index.get(id).cloned())
                                .collect();
                            let anchor = if start > 0 {
                                Some(order[start - 1].clone())
                            } else {
                                None
                            };
                            if !block.is_empty() {
                                inverse.push(Mutation::InsertLines {
                                    after_id: anchor,
                                    lines: block,
                                });
                            }
                            block_start = None;
                        }
                        _ => {}
                    }
                }
                if let Some(start) = block_start {
                    let block: Vec<SubtitleLine> = order[start..]
                        .iter()
                        .filter_map(|id| index.get(id).cloned())
                        .collect();
                    let anchor = if start > 0 {
                        Some(order[start - 1].clone())
                    } else {
                        None
                    };
                    if !block.is_empty() {
                        inverse.push(Mutation::InsertLines {
                            after_id: anchor,
                            lines: block,
                        });
                    }
                }
                for id in &deleted_ids {
                    crate::db_query!("DELETE FROM subtitle_lines WHERE project_id = ? AND id = ?")
                        .bind(project_id)
                        .bind(id)
                        .execute(&mut *tx)
                        .await?;
                    index.remove(id);
                }
                lines.retain(|line| !deleted_ids.contains(&line.id));
            }
            Mutation::MoveLines { ids, direction } => {
                let mut order: Vec<String> = crate::db_query_scalar!(
                    "SELECT id FROM subtitle_lines WHERE project_id = ? ORDER BY position ASC, id ASC",
                )
                .bind(project_id)
                .fetch_all(&mut *tx)
                .await?;
                apply_move_order(&mut order, ids, *direction);
                for (position, id) in order.iter().enumerate() {
                    crate::db_query!(
                        "UPDATE subtitle_lines SET position = ? WHERE project_id = ? AND id = ?",
                    )
                    .bind(i64::try_from(position).unwrap_or(i64::MAX))
                    .bind(project_id)
                    .bind(id)
                    .execute(&mut *tx)
                    .await?;
                }
                inverse.push(Mutation::MoveLines {
                    ids: ids.clone(),
                    direction: -direction,
                });
            }
            Mutation::AddSpeaker { speaker } => {
                let name = validate_name(&speaker.name, state.config.max_speaker_name)?;
                crate::db_query!(
                    "INSERT INTO speakers (id, project_id, name, color, order_index, created_at, updated_at) \
                     VALUES (?, ?, ?, ?, ?, ?, ?)",
                )
                .bind(&speaker.id)
                .bind(project_id)
                .bind(&name)
                .bind(&speaker.color)
                .bind(if speaker.order < 0 { next_speaker_order } else { speaker.order })
                .bind(now)
                .bind(now)
                .execute(&mut *tx)
                .await
                .map_err(|err| {
                    if is_unique_violation(&err) {
                        ApplyFailure::App(AppError::Conflict(format!(
                            "speaker {name:?} already exists"
                        )))
                    } else {
                        ApplyFailure::App(AppError::from(err))
                    }
                })?;
                speaker_names.push(name);
                next_speaker_order += 1;
                inverse.push(Mutation::DeleteSpeaker {
                    id: speaker.id.clone(),
                    mode: "clear".to_owned(),
                });
            }
            Mutation::UpdateSpeaker { id, patch } => {
                let previous = crate::db_query!(
                    "SELECT name, color, order_index FROM speakers WHERE project_id = ? AND id = ?",
                )
                .bind(project_id)
                .bind(id)
                .fetch_optional(&mut *tx)
                .await?;
                let Some(previous) = previous else {
                    return Err(AppError::Invalid("speaker not found".to_owned()).into());
                };
                let old_name: String = previous.try_get("name")?;
                let old_color: String = previous.try_get("color")?;
                let old_order: i64 = previous.try_get("order_index")?;
                if let Some(name) = &patch.name {
                    let name = validate_name(name, state.config.max_speaker_name)?;
                    if name != old_name {
                        rename_speaker(
                            &mut tx,
                            project_id,
                            id,
                            &old_name,
                            &name,
                            &user.display_name,
                            now,
                        )
                        .await?;
                    }
                }
                if let Some(color) = &patch.color {
                    crate::db_query!(
                        "UPDATE speakers SET color = ?, updated_at = ? WHERE project_id = ? AND id = ?",
                    )
                    .bind(color)
                    .bind(now)
                    .bind(project_id)
                    .bind(id)
                    .execute(&mut *tx)
                    .await?;
                }
                if let Some(order) = patch.order {
                    crate::db_query!(
                        "UPDATE speakers SET order_index = ?, updated_at = ? WHERE project_id = ? AND id = ?",
                    )
                    .bind(order)
                    .bind(now)
                    .bind(project_id)
                    .bind(id)
                    .execute(&mut *tx)
                    .await?;
                }
                let mut reverse = SpeakerPatch {
                    name: Some(old_name.clone()),
                    color: Some(old_color),
                    order: Some(old_order),
                    line_count: None,
                };
                if patch.name.is_none() {
                    reverse.name = None;
                }
                if patch.color.is_none() {
                    reverse.color = None;
                }
                if patch.order.is_none() {
                    reverse.order = None;
                }
                inverse.push(Mutation::UpdateSpeaker {
                    id: id.clone(),
                    patch: reverse,
                });
            }
            Mutation::RenameSpeaker { id, name } => {
                let name = validate_name(name, state.config.max_speaker_name)?;
                let previous: Option<String> = crate::db_query_scalar!(
                    "SELECT name FROM speakers WHERE project_id = ? AND id = ?"
                )
                .bind(project_id)
                .bind(id)
                .fetch_optional(&mut *tx)
                .await?;
                let Some(previous) = previous else {
                    return Err(AppError::Invalid("speaker not found".to_owned()).into());
                };
                rename_speaker(
                    &mut tx,
                    project_id,
                    id,
                    &previous,
                    &name,
                    &user.display_name,
                    now,
                )
                .await?;
                inverse.push(Mutation::RenameSpeaker {
                    id: id.clone(),
                    name: previous,
                });
            }
            Mutation::MergeSpeakers {
                from_ids, into_id, ..
            } => {
                let target: Option<String> = crate::db_query_scalar!(
                    "SELECT name FROM speakers WHERE project_id = ? AND id = ?"
                )
                .bind(project_id)
                .bind(into_id)
                .fetch_optional(&mut *tx)
                .await?;
                let Some(target) = target else {
                    return Err(AppError::Invalid("merge target not found".to_owned()).into());
                };
                let mut restored_speakers = Vec::new();
                let mut restored_lines = Vec::new();
                for source in from_ids {
                    if source == into_id {
                        continue;
                    }
                    let old = crate::db_query!(
                        "SELECT name, color, order_index FROM speakers WHERE project_id = ? AND id = ?",
                    )
                    .bind(project_id)
                    .bind(source)
                    .fetch_optional(&mut *tx)
                    .await?;
                    let Some(old) = old else {
                        continue;
                    };
                    let old_name: String = old.try_get("name")?;
                    let old_color: String = old.try_get("color")?;
                    let old_order: i64 = old.try_get("order_index")?;
                    let affected = crate::db_query!(
                        "SELECT id, version FROM subtitle_lines WHERE project_id = ? AND actor = ?",
                    )
                    .bind(project_id)
                    .bind(&old_name)
                    .fetch_all(&mut *tx)
                    .await?;
                    crate::db_query!(
                        "UPDATE subtitle_lines SET actor = ?, version = version + 1, updated_by = ?, updated_at = ? \
                         WHERE project_id = ? AND actor = ?",
                    )
                    .bind(&target)
                    .bind(&user.display_name)
                    .bind(now)
                    .bind(project_id)
                    .bind(&old_name)
                    .execute(&mut *tx)
                    .await?;
                    crate::db_query!("DELETE FROM speakers WHERE project_id = ? AND id = ?")
                        .bind(project_id)
                        .bind(source)
                        .execute(&mut *tx)
                        .await?;
                    for line in affected {
                        let patch = LinePatch {
                            actor: Some(old_name.clone()),
                            ..LinePatch::default()
                        };
                        restored_lines.push(LineUpdate {
                            id: line.try_get("id")?,
                            base_version: line.try_get::<i64, _>("version")? + 1,
                            patch,
                        });
                    }
                    restored_speakers.push(crate::models::Speaker {
                        id: source.clone(),
                        name: old_name,
                        color: old_color,
                        order: old_order,
                        line_count: 0,
                    });
                }
                for speaker in restored_speakers {
                    inverse.push(Mutation::AddSpeaker { speaker });
                }
                if !restored_lines.is_empty() {
                    inverse.push(Mutation::UpdateLines {
                        updates: restored_lines,
                    });
                }
            }
            Mutation::DeleteSpeaker { id, mode } => {
                let row = crate::db_query!(
                    "SELECT name, color, order_index FROM speakers WHERE project_id = ? AND id = ?"
                )
                .bind(project_id)
                .bind(id)
                .fetch_optional(&mut *tx)
                .await?;
                let Some(row) = row else {
                    return Err(AppError::Invalid("speaker not found".to_owned()).into());
                };
                let name: String = row.try_get("name")?;
                let color: String = row.try_get("color")?;
                let order: i64 = row.try_get("order_index")?;
                let affected = crate::db_query!(
                    "SELECT id, version FROM subtitle_lines WHERE project_id = ? AND actor = ?",
                )
                .bind(project_id)
                .bind(&name)
                .fetch_all(&mut *tx)
                .await?;
                if mode == "clear" {
                    crate::db_query!(
                        "UPDATE subtitle_lines SET actor = '', version = version + 1, updated_by = ?, updated_at = ? \
                         WHERE project_id = ? AND actor = ?",
                    )
                    .bind(&user.display_name)
                    .bind(now)
                    .bind(project_id)
                    .bind(&name)
                    .execute(&mut *tx)
                    .await?;
                }
                crate::db_query!("DELETE FROM speakers WHERE project_id = ? AND id = ?")
                    .bind(project_id)
                    .bind(id)
                    .execute(&mut *tx)
                    .await?;
                inverse.push(Mutation::AddSpeaker {
                    speaker: crate::models::Speaker {
                        id: id.clone(),
                        name: name.clone(),
                        color,
                        order,
                        line_count: 0,
                    },
                });
                if mode == "clear" && !affected.is_empty() {
                    let patch = LinePatch {
                        actor: Some(name),
                        ..LinePatch::default()
                    };
                    let updates = affected
                        .iter()
                        .map(|line| {
                            Ok(LineUpdate {
                                id: line.try_get("id")?,
                                base_version: line.try_get::<i64, _>("version")? + 1,
                                patch: patch.clone(),
                            })
                        })
                        .collect::<Result<Vec<_>, AppError>>()?;
                    inverse.push(Mutation::UpdateLines { updates });
                }
            }
            Mutation::SetDefaultStyles { chinese, foreign } => {
                let old_chinese: String = project_row.try_get("chinese_style")?;
                let old_foreign: String = project_row.try_get("foreign_style")?;
                if let Some(value) = chinese {
                    crate::db_query!("UPDATE projects SET chinese_style = ? WHERE id = ?")
                        .bind(value)
                        .bind(project_id)
                        .execute(&mut *tx)
                        .await?;
                }
                if let Some(value) = foreign {
                    crate::db_query!("UPDATE projects SET foreign_style = ? WHERE id = ?")
                        .bind(value)
                        .bind(project_id)
                        .execute(&mut *tx)
                        .await?;
                }
                inverse.push(Mutation::SetDefaultStyles {
                    chinese: Some(old_chinese),
                    foreign: Some(old_foreign),
                });
            }
            Mutation::ReplaceStyles { styles: next } => {
                let previous = styles.clone();
                crate::db_query!("DELETE FROM styles WHERE project_id = ?")
                    .bind(project_id)
                    .execute(&mut *tx)
                    .await?;
                for (order, style) in next.iter().enumerate() {
                    let data = serde_json::to_string(style)
                        .map_err(|err| AppError::internal(format!("style JSON: {err}")))?;
                    crate::db_query!(
                        "INSERT INTO styles (id, project_id, name, order_index, data) VALUES (?, ?, ?, ?, ?)",
                    )
                    .bind(uuid::Uuid::new_v4().to_string())
                    .bind(project_id)
                    .bind(&style.name)
                    .bind(i64::try_from(order).unwrap_or(i64::MAX))
                    .bind(data)
                    .execute(&mut *tx)
                    .await?;
                }
                styles.clone_from(next);
                inverse.push(Mutation::ReplaceStyles { styles: previous });
            }
        }
    }

    // Auto-create speakers referenced by edited/inserted lines.
    let mut created = Vec::new();
    for name in auto_speakers {
        if speaker_names.iter().any(|known| known == &name) {
            continue;
        }
        crate::db_query!(
            "INSERT INTO speakers (id, project_id, name, color, order_index, created_at, updated_at) \
             VALUES (?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(uuid::Uuid::new_v4().to_string())
        .bind(project_id)
        .bind(&name)
        .bind("#94a3b8")
        .bind(next_speaker_order)
        .bind(now)
        .bind(now)
        .execute(&mut *tx)
        .await?;
        next_speaker_order += 1;
        created.push(name.clone());
        speaker_names.push(name);
    }

    let revision = base_revision + 1;
    crate::db_query!("UPDATE projects SET revision = ?, updated_at = ? WHERE id = ?")
        .bind(revision)
        .bind(now)
        .bind(project_id)
        .execute(&mut *tx)
        .await?;

    let action = request
        .mutations
        .iter()
        .map(kind_name)
        .collect::<Vec<_>>()
        .join("+");
    let (entity_type, entity_id) = request
        .mutations
        .first()
        .map_or(("project", project_id.to_owned()), entity);
    let server_summary = summarize(
        &request.mutations,
        request.meta.as_ref().is_some_and(|m| m.is_undo),
    );
    let summary = request
        .meta
        .as_ref()
        .and_then(|meta| meta.summary.as_deref())
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map_or(server_summary, |value| value.chars().take(500).collect());
    let forward_json = serde_json::to_string(&request.mutations)
        .map_err(|err| AppError::internal(format!("mutation JSON: {err}")))?;
    let inverse_json = serde_json::to_string(&inverse)
        .map_err(|err| AppError::internal(format!("inverse JSON: {err}")))?;
    let client_id = request.client_id.clone().unwrap_or_default();
    crate::db_query!(
        "INSERT INTO operations (id, project_id, revision, client_id, user_id, user_name, action, \
         entity_type, entity_id, summary, forward, inverse, is_undo, at) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&request.operation_id)
    .bind(project_id)
    .bind(revision)
    .bind(&client_id)
    .bind(&user.id)
    .bind(&user.display_name)
    .bind(&action)
    .bind(entity_type)
    .bind(&entity_id)
    .bind(&summary)
    .bind(forward_json)
    .bind(inverse_json)
    .bind(i64::from(i32::from(
        request.meta.as_ref().is_some_and(|m| m.is_undo),
    )))
    .bind(now)
    .execute(&mut *tx)
    .await?;

    if revision % 50 == 0 {
        snapshot_in_tx(&mut tx, project_id, revision).await?;
    }

    tx.commit().await?;

    let entry = OperationEntry {
        id: request.operation_id.clone(),
        revision,
        user_id: user.id.clone(),
        user_name: user.display_name.clone(),
        action,
        entity_type: entity_type.to_owned(),
        entity_id,
        summary,
        at: now,
        is_undo: request.meta.as_ref().is_some_and(|m| m.is_undo),
    };
    if !created.is_empty() {
        tracing::debug!(count = created.len(), "auto-created speakers");
    }
    Ok(Applied {
        revision,
        duplicate: false,
        entry,
        mutations: request.mutations.clone(),
    })
}

async fn position_of(
    tx: &mut sqlx::Transaction<'_, sqlx::Any>,
    project_id: &str,
    line_id: &str,
) -> Result<i64, AppError> {
    crate::db_query_scalar!("SELECT position FROM subtitle_lines WHERE project_id = ? AND id = ?")
        .bind(project_id)
        .bind(line_id)
        .fetch_optional(&mut **tx)
        .await?
        .ok_or_else(|| AppError::Invalid(format!("anchor line {line_id} does not exist")))
}

async fn insert_line(
    tx: &mut sqlx::Transaction<'_, sqlx::Any>,
    project_id: &str,
    position: i64,
    line: &SubtitleLine,
) -> Result<(), AppError> {
    crate::db_query!(
        "INSERT INTO subtitle_lines (id, project_id, position, comment, layer, start_ms, end_ms, \
         style, actor, margin_l, margin_r, margin_v, effect, text, extradata, version, updated_by, \
         updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?, ?)",
    )
    .bind(&line.id)
    .bind(project_id)
    .bind(position)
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
    .execute(&mut **tx)
    .await?;
    Ok(())
}

async fn rename_speaker(
    tx: &mut sqlx::Transaction<'_, sqlx::Any>,
    project_id: &str,
    id: &str,
    old_name: &str,
    new_name: &str,
    user_name: &str,
    now: i64,
) -> Result<(), AppError> {
    crate::db_query!(
        "UPDATE speakers SET name = ?, updated_at = ? WHERE project_id = ? AND id = ?"
    )
    .bind(new_name)
    .bind(now)
    .bind(project_id)
    .bind(id)
    .execute(&mut **tx)
    .await?;
    crate::db_query!(
        "UPDATE subtitle_lines SET actor = ?, version = version + 1, updated_by = ?, updated_at = ? \
         WHERE project_id = ? AND actor = ?",
    )
    .bind(new_name)
    .bind(user_name)
    .bind(now)
    .bind(project_id)
    .bind(old_name)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

fn apply_move_order(order: &mut [String], ids: &[String], direction: i64) {
    let selected: HashSet<&String> = ids.iter().collect();
    if direction < 0 {
        for index in 1..order.len() {
            if selected.contains(&order[index]) && !selected.contains(&order[index - 1]) {
                order.swap(index - 1, index);
            }
        }
    } else {
        for index in (0..order.len().saturating_sub(1)).rev() {
            if selected.contains(&order[index]) && !selected.contains(&order[index + 1]) {
                order.swap(index, index + 1);
            }
        }
    }
}

fn is_unique_violation(error: &sqlx::Error) -> bool {
    error
        .as_database_error()
        .and_then(sqlx::error::DatabaseError::code)
        .is_some_and(|code| {
            let code = code.as_ref();
            code == "2067" || code == "1555" || code == "23505" || code == "1062"
        })
}

async fn snapshot_in_tx(
    tx: &mut sqlx::Transaction<'_, sqlx::Any>,
    project_id: &str,
    revision: i64,
) -> Result<(), AppError> {
    let meta = crate::service::load_meta(&mut **tx, project_id).await?;
    let styles = crate::service::load_styles(&mut **tx, project_id).await?;
    let speakers = crate::service::load_speakers(&mut **tx, project_id).await?;
    let line_rows = crate::db_query!(
        "SELECT id, comment, layer, start_ms, end_ms, style, actor, margin_l, margin_r, \
         margin_v, effect, text, version, updated_by, updated_at \
         FROM subtitle_lines WHERE project_id = ? ORDER BY position ASC, id ASC",
    )
    .bind(project_id)
    .fetch_all(&mut **tx)
    .await?;
    let lines: Vec<SubtitleLine> = line_rows
        .iter()
        .map(row_to_line)
        .collect::<Result<_, _>>()?;
    let preamble = crate::service::load_preamble(&mut **tx, project_id).await?;
    let data = serde_json::json!({
        "revision": revision,
        "meta": meta,
        "styles": styles,
        "speakers": speakers,
        "lines": lines,
        "preamble": preamble,
    });
    let encoded = serde_json::to_string(&data)
        .map_err(|err| AppError::internal(format!("snapshot JSON: {err}")))?;
    crate::db_query!(
        "INSERT INTO project_snapshots (id, project_id, revision, data, created_at) \
         VALUES (?, ?, ?, ?, ?)",
    )
    .bind(uuid::Uuid::new_v4().to_string())
    .bind(project_id)
    .bind(revision)
    .bind(encoded)
    .bind(now_ms())
    .execute(&mut **tx)
    .await?;
    crate::db_query!("DELETE FROM project_snapshots WHERE project_id = ? AND revision < ?")
        .bind(project_id)
        .bind(revision - 500)
        .execute(&mut **tx)
        .await?;
    Ok(())
}

/// Apply a mutation batch for an authenticated user.
///
/// # Errors
///
/// Returns `ApplyFailure` for conflicts, permission problems and database errors.
pub async fn apply(
    state: &AppState,
    user: &CurrentUser,
    project_id: &str,
    request: ApplyRequest,
) -> Result<Applied, ApplyFailure> {
    if request.operation_id.trim().is_empty() {
        return Err(AppError::Invalid("operationId is required".to_owned()).into());
    }
    if request.mutations.is_empty() {
        return Err(AppError::Invalid("mutations must not be empty".to_owned()).into());
    }
    let role = crate::auth::project_role(state, user, project_id).await?;
    if !role.can_edit() {
        return Err(AppError::Forbidden("viewers cannot modify the project".to_owned()).into());
    }
    // A write transaction that lost a race with another writer can be
    // replayed; `operationId` keeps the replay idempotent.
    crate::db::retry_busy(
        || apply_inner(state, user, project_id, &request),
        ApplyFailure::is_busy,
    )
    .await
}

/// Apply a batch and broadcast the resulting operation to connected clients.
///
/// # Errors
///
/// Returns the same failures as [`apply`].
pub async fn apply_and_notify(
    state: &AppState,
    user: &CurrentUser,
    project_id: &str,
    request: ApplyRequest,
) -> Result<Applied, ApplyFailure> {
    let applied = apply(state, user, project_id, request).await?;
    if !applied.duplicate {
        state.realtime.broadcast(
            project_id,
            &crate::realtime::ServerMessage::Operation {
                entry: applied.entry.clone(),
                mutations: applied.mutations.clone(),
            },
        );
    }
    Ok(applied)
}

/// Read operation history after a revision.
///
/// # Errors
///
/// Returns an error when the query fails.
pub async fn list_operations(
    state: &AppState,
    project_id: &str,
    after: i64,
) -> Result<Vec<OperationEntry>, AppError> {
    let rows = crate::db_query!(
        "SELECT id, revision, user_id, user_name, action, entity_type, entity_id, summary, \
         is_undo, at FROM operations WHERE project_id = ? AND revision > ? \
         ORDER BY revision ASC LIMIT 1000",
    )
    .bind(project_id)
    .bind(after)
    .fetch_all(&state.db.pool)
    .await?;
    rows.iter()
        .map(|row| {
            Ok(OperationEntry {
                id: row.try_get("id")?,
                revision: row.try_get("revision")?,
                user_id: row.try_get("user_id")?,
                user_name: row.try_get("user_name")?,
                action: row.try_get("action")?,
                entity_type: row.try_get("entity_type")?,
                entity_id: row.try_get("entity_id")?,
                summary: crate::service::text_field(row, "summary")?,
                at: row.try_get("at")?,
                is_undo: row.try_get::<i64, _>("is_undo")? != 0,
            })
        })
        .collect()
}

/// Forward and inverse payload for one operation.
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OperationPayload {
    /// Forward mutations.
    pub forward: Vec<Mutation>,
    /// Server-computed inverse mutations, when available.
    pub inverse: Option<Vec<Mutation>>,
}

/// Read the decoded forward/inverse payload for one operation.
///
/// # Errors
///
/// Returns an error when the query or JSON decode fails.
pub async fn operation_payload(
    state: &AppState,
    project_id: &str,
    operation_id: &str,
) -> Result<Option<OperationPayload>, AppError> {
    let row = crate::db_query!(
        "SELECT forward, inverse FROM operations WHERE project_id = ? AND id = ?",
    )
    .bind(project_id)
    .bind(operation_id)
    .fetch_optional(&state.db.pool)
    .await?;
    let Some(row) = row else {
        return Ok(None);
    };
    let forward_raw = crate::service::text_field(&row, "forward")?;
    let inverse_raw = crate::service::text_field(&row, "inverse")?;
    let forward = serde_json::from_str(&forward_raw)
        .map_err(|err| AppError::internal(format!("operation forward JSON: {err}")))?;
    let inverse: Vec<Mutation> = serde_json::from_str(&inverse_raw)
        .map_err(|err| AppError::internal(format!("operation inverse JSON: {err}")))?;
    Ok(Some(OperationPayload {
        forward,
        inverse: if inverse.is_empty() {
            None
        } else {
            Some(inverse)
        },
    }))
}

#[expect(
    clippy::too_many_lines,
    reason = "forward-state checks mirror every mutation kind in one place"
)]
async fn verify_forward_state(
    state: &AppState,
    project_id: &str,
    forward: &[Mutation],
) -> Result<(), AppError> {
    let project =
        crate::db_query!("SELECT chinese_style, foreign_style FROM projects WHERE id = ?",)
            .bind(project_id)
            .fetch_optional(&state.db.pool)
            .await?
            .ok_or_else(|| AppError::NotFound("project".to_owned()))?;
    let current_chinese: String = project.try_get("chinese_style")?;
    let current_foreign: String = project.try_get("foreign_style")?;
    let current_styles = crate::service::load_styles(&state.db.pool, project_id).await?;
    for mutation in forward {
        match mutation {
            Mutation::SetDefaultStyles { chinese, foreign } => {
                if let Some(value) = chinese {
                    if value != &current_chinese {
                        return Err(AppError::Conflict(format!(
                            "中文默认样式已被后续修改（当前 {current_chinese}，回溯预期 {value}）"
                        )));
                    }
                }
                if let Some(value) = foreign {
                    if value != &current_foreign {
                        return Err(AppError::Conflict(format!(
                            "外文默认样式已被后续修改（当前 {current_foreign}，回溯预期 {value}）"
                        )));
                    }
                }
            }
            Mutation::ReplaceStyles { styles } => {
                if current_styles != *styles {
                    return Err(AppError::Conflict(
                        "样式表已被后续修改，无法静默覆盖".to_owned(),
                    ));
                }
            }
            Mutation::RenameSpeaker { id, name } => {
                let current: Option<String> = crate::db_query_scalar!(
                    "SELECT name FROM speakers WHERE project_id = ? AND id = ?",
                )
                .bind(project_id)
                .bind(id)
                .fetch_optional(&state.db.pool)
                .await?;
                if current.as_deref() != Some(name.as_str()) {
                    return Err(AppError::Conflict(format!(
                        "说话人 {id} 已被后续重命名或删除，无法回滚"
                    )));
                }
            }
            Mutation::UpdateSpeaker { id, patch } => {
                let row = crate::db_query!(
                    "SELECT name, color, order_index FROM speakers WHERE project_id = ? AND id = ?",
                )
                .bind(project_id)
                .bind(id)
                .fetch_optional(&state.db.pool)
                .await?;
                let Some(row) = row else {
                    return Err(AppError::Conflict(format!(
                        "说话人 {id} 已不存在，无法回滚"
                    )));
                };
                let current_name: String = row.try_get("name")?;
                let current_color: String = row.try_get("color")?;
                let current_order: i64 = row.try_get("order_index")?;
                if patch
                    .name
                    .as_deref()
                    .is_some_and(|value| value != current_name)
                    || patch
                        .color
                        .as_deref()
                        .is_some_and(|value| value != current_color)
                    || patch.order.is_some_and(|value| value != current_order)
                {
                    return Err(AppError::Conflict(format!(
                        "说话人 {id} 已被后续修改，无法静默覆盖"
                    )));
                }
            }
            Mutation::DeleteSpeaker { id, .. } => {
                let count: i64 = crate::db_query_scalar!(
                    "SELECT COUNT(*) FROM speakers WHERE project_id = ? AND id = ?",
                )
                .bind(project_id)
                .bind(id)
                .fetch_one(&state.db.pool)
                .await?;
                if count != 0 {
                    return Err(AppError::Conflict(format!(
                        "说话人 {id} 仍存在（可能被重新创建），无法回滚删除"
                    )));
                }
            }
            Mutation::MergeSpeakers {
                from_ids, into_id, ..
            } => {
                let target: i64 = crate::db_query_scalar!(
                    "SELECT COUNT(*) FROM speakers WHERE project_id = ? AND id = ?",
                )
                .bind(project_id)
                .bind(into_id)
                .fetch_one(&state.db.pool)
                .await?;
                if target == 0 {
                    return Err(AppError::Conflict(
                        "合并目标说话人已不存在，无法回滚".to_owned(),
                    ));
                }
                for source in from_ids {
                    if source == into_id {
                        continue;
                    }
                    let exists: i64 = crate::db_query_scalar!(
                        "SELECT COUNT(*) FROM speakers WHERE project_id = ? AND id = ?",
                    )
                    .bind(project_id)
                    .bind(source)
                    .fetch_one(&state.db.pool)
                    .await?;
                    if exists != 0 {
                        return Err(AppError::Conflict(format!(
                            "合并源说话人 {source} 仍存在，无法回滚"
                        )));
                    }
                }
            }
            Mutation::AddSpeaker { .. }
            | Mutation::UpdateLines { .. }
            | Mutation::InsertLines { .. }
            | Mutation::DeleteLines { .. }
            | Mutation::MoveLines { .. } => {}
        }
    }
    Ok(())
}

/// Revert one stored operation as a new operation.
///
/// # Errors
///
/// Returns not-found for unknown operations, conflict when later edits exist,
/// and the same failures as [`apply_and_notify`].
pub async fn revert(
    state: &AppState,
    user: &CurrentUser,
    project_id: &str,
    target_id: &str,
    new_id: &str,
    base_revision: i64,
) -> Result<Applied, ApplyFailure> {
    if new_id.trim().is_empty() {
        return Err(AppError::Invalid("operationId is required".to_owned()).into());
    }
    if let Some(existing) =
        crate::db_query!("SELECT revision, project_id FROM operations WHERE id = ?",)
            .bind(new_id)
            .fetch_optional(&state.db.pool)
            .await?
    {
        let existing_project: String = existing.try_get("project_id")?;
        if existing_project != project_id {
            return Err(AppError::Invalid(
                "operationId was already used for another project".to_owned(),
            )
            .into());
        }
        let revision: i64 = existing.try_get("revision")?;
        return Ok(Applied {
            revision,
            duplicate: true,
            entry: OperationEntry {
                id: new_id.to_owned(),
                revision,
                user_id: user.id.clone(),
                user_name: user.display_name.clone(),
                action: "duplicate".to_owned(),
                entity_type: "project".to_owned(),
                entity_id: project_id.to_owned(),
                summary: "重复操作（幂等）".to_owned(),
                at: now_ms(),
                is_undo: false,
            },
            mutations: Vec::new(),
        });
    }

    let target = crate::db_query!(
        "SELECT forward, inverse, summary FROM operations WHERE project_id = ? AND id = ?",
    )
    .bind(project_id)
    .bind(target_id)
    .fetch_optional(&state.db.pool)
    .await?
    .ok_or_else(|| AppError::NotFound("operation".to_owned()))?;
    let forward_raw: String = crate::service::text_field(&target, "forward")?;
    let inverse_raw: String = crate::service::text_field(&target, "inverse")?;
    let forward: Vec<Mutation> = serde_json::from_str(&forward_raw)
        .map_err(|err| AppError::internal(format!("operation forward JSON: {err}")))?;
    let inverse: Vec<Mutation> = serde_json::from_str(&inverse_raw)
        .map_err(|err| AppError::internal(format!("operation inverse JSON: {err}")))?;
    if inverse.is_empty() {
        return Err(AppError::Conflict("该操作没有可用的逆操作数据，无法回溯".to_owned()).into());
    }
    let revision = crate::service::project_revision(&state.db.pool, project_id).await?;
    if revision != base_revision {
        return Err(AppError::Conflict(format!(
            "项目已被更新（当前 revision {revision}，客户端 {base_revision}），请刷新后再回滚"
        ))
        .into());
    }
    verify_forward_state(state, project_id, &forward).await?;
    let target_summary = crate::service::text_field(&target, "summary")?;
    let summary = format!(
        "回溯：{}",
        target_summary.chars().take(480).collect::<String>()
    );
    let request = ApplyRequest {
        operation_id: new_id.to_owned(),
        client_id: None,
        base_revision: Some(base_revision),
        mutations: inverse,
        meta: Some(crate::models::ApplyMeta {
            user_id: None,
            user_name: None,
            is_undo: true,
            operation_id: Some(new_id.to_owned()),
            summary: Some(summary),
            inverse_mutations: None,
        }),
        strict_versions: true,
        expected_versions: std::collections::BTreeMap::new(),
    };
    apply_and_notify(state, user, project_id, request).await
}

/// Verify the role can manage a project.
///
/// # Errors
///
/// Returns forbidden when the user is not an owner or administrator.
pub async fn ensure_manager(
    state: &AppState,
    user: &CurrentUser,
    project_id: &str,
) -> Result<(), AppError> {
    let role = crate::auth::project_role(state, user, project_id).await?;
    if role == Role::Owner {
        Ok(())
    } else {
        Err(AppError::Forbidden(
            "only the project owner can perform this action".to_owned(),
        ))
    }
}
