#![allow(clippy::pedantic)]
// Numeric shaping/layout code intentionally uses f32 metrics and compact formatting.
//! Vertical text conversion (ASS split + HarfBuzz shaping + atomic operation).

mod fontlib;
mod layout;
mod shape;
mod tags;

use std::collections::{BTreeMap, HashSet};
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::auth::{CurrentUser, now_ms};
use crate::error::AppError;
use crate::fonts::parse_font;
use crate::models::{ApplyMeta, ApplyRequest, Mutation, Style, SubtitleLine};
use crate::service::{self, fonts as project_fonts, operations};
use crate::state::AppState;

use self::fontlib::{FontEntry, FontLibrary};
use self::layout::{LayoutConfig, layout_columns};
use self::shape::{UnitMode, shape_column};
use self::tags::{TokenKind, VtError, parse_line_text, render_extra_tags};

pub const MAX_SELECTED_LINES: usize = 200;
pub const MAX_GENERATED_LINES: usize = 20_000;
pub const MAX_INPUT_CHARS: usize = 200_000;
pub const MIN_SPACING_RATIO: f32 = -1.0;
pub const MAX_SPACING_RATIO: f32 = 2.0;
pub const MAX_COORDINATE: f32 = 1_000_000.0;

#[derive(Debug, Clone, Copy, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum VerticalTextMode {
    #[default]
    Auto,
    Text,
    Drawing,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VerticalTextRequest {
    /// Apply only; preview may omit it and gets a random, non-persisted id.
    #[serde(default)]
    pub operation_id: String,
    pub line_ids: Vec<String>,
    #[serde(default)]
    pub expected_versions: BTreeMap<String, i64>,
    #[serde(default)]
    pub base_revision: Option<i64>,
    #[serde(default = "default_spacing_ratio")]
    pub spacing_ratio: f32,
    #[serde(default)]
    pub mode: VerticalTextMode,
    #[serde(default)]
    pub allow_missing_glyphs: bool,
    /// Optional 1..9 override applied to the whole vertical block.
    #[serde(default)]
    pub alignment: Option<u8>,
    /// Exact whole-block center in PlayRes coordinates.
    #[serde(default)]
    pub center_x: Option<f32>,
    #[serde(default)]
    pub center_y: Option<f32>,
}

fn default_spacing_ratio() -> f32 {
    0.0
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct VerticalPoint {
    pub x: f32,
    pub y: f32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VerticalTextResult {
    pub operation_id: String,
    pub revision: i64,
    pub generated_lines: Vec<SubtitleLine>,
    /// Generated rows grouped by source line, preserving source order.
    pub generated_by_source: BTreeMap<String, Vec<SubtitleLine>>,
    pub warnings: Vec<String>,
    pub text_units: usize,
    pub drawing_units: usize,
    /// Actual whole-block center (start position for \move) per source.
    pub block_centers: BTreeMap<String, VerticalPoint>,
}

struct PreparedLine {
    source: SubtitleLine,
    generated: Vec<SubtitleLine>,
}

struct Conversion {
    revision: i64,
    prepared: Vec<PreparedLine>,
    warnings: Vec<String>,
    text_units: usize,
    drawing_units: usize,
    generated_total: usize,
    block_centers: BTreeMap<String, VerticalPoint>,
}

fn play_res(script_info: &BTreeMap<String, String>) -> (u32, u32) {
    let read = |name: &str, fallback: u32| {
        script_info
            .iter()
            .find(|(key, _)| key.eq_ignore_ascii_case(name))
            .and_then(|(_, value)| value.trim().parse::<u32>().ok())
            .filter(|value| *value > 0)
            .unwrap_or(fallback)
    };
    (read("PlayResX", 384), read("PlayResY", 288))
}

fn style_for<'a>(styles: &'a [Style], name: &str) -> Option<&'a Style> {
    styles.iter().find(|style| style.name == name)
}

fn is_bold(subfamily: &str) -> bool {
    let lower = subfamily.to_ascii_lowercase();
    lower.contains("bold") || lower.contains("black") || lower.contains("heavy")
}

fn is_italic(subfamily: &str) -> bool {
    let lower = subfamily.to_ascii_lowercase();
    lower.contains("italic") || lower.contains("oblique")
}

async fn load_fonts(state: &AppState, project_id: &str) -> Result<FontLibrary, AppError> {
    let fonts = project_fonts::list(state, project_id).await?;
    if fonts.is_empty() {
        return Err(AppError::Invalid(
            "项目没有可用字体；请先在项目字体中上传 TTF/OTF/WOFF 字体".to_owned(),
        ));
    }
    let mut entries = Vec::new();
    for font in fonts.into_iter().take(128) {
        let bytes = project_fonts::read_bytes(state, project_id, &font).await?;
        let parsed = parse_font(&bytes).map_err(|err| {
            AppError::Invalid(format!("字体「{}」不可用：{err}", font.original_name))
        })?;
        let family = font
            .family
            .or(parsed.family)
            .unwrap_or_else(|| font.original_name.clone());
        let subfamily = font.subfamily.or(parsed.subfamily).unwrap_or_default();
        entries.push(FontEntry {
            family,
            index: 0,
            bold: is_bold(&subfamily),
            italic: is_italic(&subfamily),
            bytes: Arc::new(parsed.sfnt),
        });
    }
    Ok(FontLibrary::new(entries))
}

fn unsafe_transform(raw: &str) -> Option<String> {
    let mut i = 0;
    let bytes = raw.as_bytes();
    while i < bytes.len() {
        if bytes[i] != b'\\' {
            i += 1;
            continue;
        }
        i += 1;
        let start = i;
        while i < bytes.len() && (bytes[i].is_ascii_alphabetic() || bytes[i] == b'_') {
            i += 1;
        }
        let name = &raw[start..i];
        if matches!(
            name,
            "fn" | "fs"
                | "fscx"
                | "fscy"
                | "fsp"
                | "b"
                | "i"
                | "frx"
                | "fry"
                | "frz"
                | "fax"
                | "fay"
                | "pos"
                | "move"
                | "org"
                | "an"
                | "p"
        ) {
            return Some(name.to_owned());
        }
    }
    None
}

fn format_bool(value: bool) -> u8 {
    u8::from(value)
}

fn format_tags(positioned: &layout::PositionedUnit) -> String {
    let unit = &positioned.unit;
    let style = &unit.style;
    let mut tags = String::from("{\\an5");
    if let Some((x1, y1, x2, y2, t1, t2)) = positioned.move_to {
        if let (Some(t1), Some(t2)) = (t1, t2) {
            tags.push_str(&format!(
                "\\move({x1:.3},{y1:.3},{x2:.3},{y2:.3},{t1:.3},{t2:.3})"
            ));
        } else {
            tags.push_str(&format!("\\move({x1:.3},{y1:.3},{x2:.3},{y2:.3})"));
        }
    } else {
        tags.push_str(&format!("\\pos({:.3},{:.3})", positioned.x, positioned.y));
    }
    tags.push_str(&format!(
        "\\fn{}\\fs{:.3}\\fscx{:.3}\\fscy{:.3}\\fsp{:.3}\\b{}\\i{}\\u{}\\s{}",
        unit.font_family,
        style.font_size,
        style.scale_x * 100.0,
        style.scale_y * 100.0,
        style.spacing,
        format_bool(style.bold),
        format_bool(style.italic),
        format_bool(style.underline),
        format_bool(style.strikeout)
    ));
    if style.angle_x != 0.0 {
        tags.push_str(&format!("\\frx{:.3}", style.angle_x));
    }
    if style.angle_y != 0.0 {
        tags.push_str(&format!("\\fry{:.3}", style.angle_y));
    }
    if style.angle_z != 0.0 {
        tags.push_str(&format!("\\frz{:.3}", style.angle_z));
    }
    if style.shear_x != 0.0 {
        tags.push_str(&format!("\\fax{:.3}", style.shear_x));
    }
    if style.shear_y != 0.0 {
        tags.push_str(&format!("\\fay{:.3}", style.shear_y));
    }
    tags.push_str(&render_extra_tags(style));
    if unit.mode == UnitMode::Drawing {
        tags.push_str("\\p1");
    }
    tags.push('}');
    tags
}

fn generated_line(
    source: &SubtitleLine,
    positioned: &layout::PositionedUnit,
    user: &CurrentUser,
    now: i64,
) -> SubtitleLine {
    let mut text = format_tags(positioned);
    if let Some(drawing) = &positioned.unit.drawing {
        text.push_str(drawing);
    } else if let Some(body) = &positioned.unit.text {
        text.push_str(body);
    }
    SubtitleLine {
        id: Uuid::new_v4().to_string(),
        comment: source.comment,
        layer: source.layer,
        start_ms: source.start_ms,
        end_ms: source.end_ms,
        style: source.style.clone(),
        actor: source.actor.clone(),
        margin_l: source.margin_l,
        margin_r: source.margin_r,
        margin_v: source.margin_v,
        effect: source.effect.clone(),
        text,
        version: 1,
        updated_by: user.display_name.clone(),
        updated_at: now,
    }
}

fn validate_request(request: &VerticalTextRequest, apply: bool) -> Result<(), AppError> {
    if apply && request.operation_id.trim().is_empty() {
        return Err(AppError::Invalid("operationId 不能为空".to_owned()));
    }
    if request.line_ids.is_empty() {
        return Err(AppError::Invalid("请选择要转换的字幕行".to_owned()));
    }
    if request.line_ids.len() > MAX_SELECTED_LINES {
        return Err(AppError::Invalid(format!(
            "一次最多转换 {MAX_SELECTED_LINES} 行"
        )));
    }
    let mut seen = HashSet::new();
    for id in &request.line_ids {
        if id.trim().is_empty() || !seen.insert(id) {
            return Err(AppError::Invalid("lineIds 不能为空或重复".to_owned()));
        }
    }
    if apply
        && (request.expected_versions.len() != request.line_ids.len()
            || request
                .line_ids
                .iter()
                .any(|id| !request.expected_versions.contains_key(id)))
    {
        return Err(AppError::Invalid(
            "expectedVersions 必须覆盖全部 lineIds".to_owned(),
        ));
    }
    if !request.spacing_ratio.is_finite()
        || request.spacing_ratio < MIN_SPACING_RATIO
        || request.spacing_ratio > MAX_SPACING_RATIO
    {
        return Err(AppError::Invalid(format!(
            "spacingRatio 必须在 {MIN_SPACING_RATIO}..={MAX_SPACING_RATIO} 之间"
        )));
    }
    if let Some(alignment) = request.alignment {
        if !(1..=9).contains(&alignment) {
            return Err(AppError::Invalid(
                "alignment 必须是 1..=9 的九宫格对齐".to_owned(),
            ));
        }
    }
    for (name, value) in [("centerX", request.center_x), ("centerY", request.center_y)] {
        if let Some(value) = value {
            if !value.is_finite() || value.abs() > MAX_COORDINATE {
                return Err(AppError::Invalid(format!(
                    "{name} 必须是有限数值（绝对值不超过 {MAX_COORDINATE}）"
                )));
            }
        }
    }
    Ok(())
}

fn vertical_error(line: &SubtitleLine, index: usize, message: impl Into<String>) -> String {
    format!("第 {} 行（id {}）: {}", index + 1, line.id, message.into())
}

/// Convert selected lines, then apply the generated replacements atomically.
///
/// # Errors
///
/// Returns invalid/conflict/forbidden errors; no row is written when any line
/// cannot be converted safely.
pub async fn convert(
    state: &AppState,
    user: &CurrentUser,
    project_id: &str,
    request: VerticalTextRequest,
) -> Result<VerticalTextResult, AppError> {
    let outcome = compute_conversion(state, user, project_id, &request, true).await?;
    let mut mutations = Vec::new();
    for item in &outcome.prepared {
        mutations.push(Mutation::InsertLines {
            after_id: Some(item.source.id.clone()),
            lines: item.generated.clone(),
        });
    }
    mutations.push(Mutation::DeleteLines {
        lines: outcome
            .prepared
            .iter()
            .map(|item| item.source.clone())
            .collect(),
    });
    let request_for_apply = ApplyRequest {
        operation_id: request.operation_id.clone(),
        client_id: None,
        base_revision: request.base_revision,
        mutations,
        meta: Some(ApplyMeta {
            user_id: None,
            user_name: None,
            is_undo: false,
            operation_id: None,
            summary: Some(format!(
                "竖排文字（{} 行 → {} 行）",
                outcome.prepared.len(),
                outcome.generated_total
            )),
            inverse_mutations: None,
        }),
        strict_versions: true,
        expected_versions: request.expected_versions.clone(),
    };
    let applied = operations::apply_and_notify(state, user, project_id, request_for_apply)
        .await
        .map_err(|failure| match failure {
            operations::ApplyFailure::Conflict(_) => {
                AppError::Conflict("源行版本冲突，竖排转换未写入任何行".to_owned())
            }
            operations::ApplyFailure::App(error) => error,
        })?;
    Ok(result_from(outcome, applied.entry.id, applied.revision))
}

/// Compute generated lines without writing, auditing or broadcasting anything.
pub async fn preview(
    state: &AppState,
    user: &CurrentUser,
    project_id: &str,
    request: &VerticalTextRequest,
) -> Result<VerticalTextResult, AppError> {
    let operation_id = if request.operation_id.trim().is_empty() {
        Uuid::new_v4().to_string()
    } else {
        request.operation_id.clone()
    };
    let outcome = compute_conversion(state, user, project_id, request, false).await?;
    let revision = outcome.revision;
    Ok(result_from(outcome, operation_id, revision))
}

fn result_from(outcome: Conversion, operation_id: String, revision: i64) -> VerticalTextResult {
    let generated_lines: Vec<SubtitleLine> = outcome
        .prepared
        .iter()
        .flat_map(|item| item.generated.iter().cloned())
        .collect();
    let generated_by_source: BTreeMap<String, Vec<SubtitleLine>> = outcome
        .prepared
        .iter()
        .map(|item| (item.source.id.clone(), item.generated.clone()))
        .collect();
    VerticalTextResult {
        operation_id,
        revision,
        generated_lines,
        generated_by_source,
        warnings: outcome.warnings,
        text_units: outcome.text_units,
        drawing_units: outcome.drawing_units,
        block_centers: outcome.block_centers,
    }
}

#[expect(
    clippy::too_many_lines,
    reason = "conversion/validation/layout are kept together so preview and apply share one path"
)]
async fn compute_conversion(
    state: &AppState,
    user: &CurrentUser,
    project_id: &str,
    request: &VerticalTextRequest,
    apply: bool,
) -> Result<Conversion, AppError> {
    validate_request(request, apply)?;
    let snapshot = service::load_snapshot(&state.db.pool, project_id)
        .await?
        .ok_or_else(|| AppError::NotFound("project".to_owned()))?;
    if apply {
        if let (Some(expected), Some(base)) = (request.base_revision, Some(snapshot.revision)) {
            if expected != base {
                return Err(AppError::Conflict(format!(
                    "项目已被更新（当前 revision {base}，预期 {expected}）"
                )));
            }
        }
    }
    let line_ids: HashSet<&str> = request.line_ids.iter().map(String::as_str).collect();
    let sources: Vec<SubtitleLine> = snapshot
        .lines
        .iter()
        .filter(|line| line_ids.contains(line.id.as_str()))
        .cloned()
        .collect();
    if sources.len() != request.line_ids.len() {
        return Err(AppError::Invalid("lineIds 包含不存在的行".to_owned()));
    }
    let total_chars: usize = sources.iter().map(|line| line.text.chars().count()).sum();
    if total_chars > MAX_INPUT_CHARS {
        return Err(AppError::Invalid(format!(
            "选中文本过长（{total_chars} 字符，上限 {MAX_INPUT_CHARS}）"
        )));
    }
    if !request.expected_versions.is_empty() {
        for source in &sources {
            if request.expected_versions.get(&source.id) != Some(&source.version) {
                return Err(AppError::Conflict(format!(
                    "第 {} 行已被其他编辑者修改，请刷新后重试",
                    source.id
                )));
            }
        }
    }

    let fonts = load_fonts(state, project_id).await?;
    let (play_res_x, play_res_y) = play_res(&snapshot.meta.script_info);
    let mut prepared = Vec::with_capacity(sources.len());
    let mut warnings = Vec::new();
    let mut errors = Vec::new();
    let mut generated_total = 0usize;
    let mut text_units = 0usize;
    let mut drawing_units = 0usize;
    let mut block_centers = BTreeMap::new();
    let now = now_ms();

    for (index, source) in sources.iter().enumerate() {
        let Some(style) = style_for(&snapshot.styles, &source.style) else {
            errors.push(vertical_error(
                source,
                index,
                format!("样式「{}」不存在", source.style),
            ));
            continue;
        };
        let tokens = match parse_line_text(&source.text, style) {
            Ok(tokens) => tokens,
            Err(VtError::Drawing(mode)) => {
                errors.push(vertical_error(
                    source,
                    index,
                    format!("源行包含 \\p{mode} vector drawing（矢量绘图），请先拆分或转换该绘图"),
                ));
                continue;
            }
            Err(error) => {
                errors.push(vertical_error(source, index, error.to_string()));
                continue;
            }
        };
        if tokens.iter().any(|token| !token.style.karaoke.is_empty()) {
            errors.push(vertical_error(
                source,
                index,
                "源行包含 karaoke 逐字计时标签（\\k/\\K/\\kf/\\ko/\\kt），无法可靠转换",
            ));
            continue;
        }
        if tokens
            .iter()
            .any(|token| token.style.extra.contains_key("org"))
        {
            errors.push(vertical_error(
                source,
                index,
                "源行包含 \\org 旋转原点标签，无法可靠转换",
            ));
            continue;
        }
        if let Some(bad) = tokens
            .iter()
            .flat_map(|token| &token.style.transforms)
            .find_map(|raw| unsafe_transform(raw))
        {
            errors.push(vertical_error(
                source,
                index,
                format!(
                    "\\t 动画包含几何标签 \\{bad}，无法可靠转换；请移除该动画或改色/透明度动画"
                ),
            ));
            continue;
        }
        if tokens
            .iter()
            .any(|token| token.style.angle_x != 0.0 || token.style.angle_y != 0.0)
        {
            warnings.push(format!(
                "第 {} 行包含 \\frx/\\fry；保留 3D 旋转标签，纵向布局仅按 \\frz 计算",
                index + 1
            ));
        }
        let columns = split_columns(tokens);
        let mut shaped_columns = Vec::new();
        let mut column_warnings = Vec::new();
        for column in columns {
            let (units, mut local_warnings) =
                match shape_column(&column, &fonts, request.mode == VerticalTextMode::Drawing) {
                    Ok(value) => value,
                    Err(error) => {
                        errors.push(vertical_error(source, index, error.to_string()));
                        shaped_columns.clear();
                        break;
                    }
                };
            column_warnings.append(&mut local_warnings);
            text_units += units
                .iter()
                .filter(|unit| unit.mode == UnitMode::Text)
                .count();
            drawing_units += units
                .iter()
                .filter(|unit| unit.mode == UnitMode::Drawing)
                .count();
            shaped_columns.push(units);
        }
        if shaped_columns.is_empty() {
            continue;
        }
        if request.mode == VerticalTextMode::Text
            && shaped_columns
                .iter()
                .flatten()
                .any(|unit| unit.mode == UnitMode::Drawing)
        {
            errors.push(vertical_error(
                source,
                index,
                "源行需要 shaping-aware 矢量输出；请使用 auto 模式或移除复杂脚本",
            ));
            continue;
        }
        if !column_warnings.is_empty() && !request.allow_missing_glyphs {
            errors.push(vertical_error(
                source,
                index,
                format!(
                    "{}；如确认接受缺字，可勾选“允许缺字”",
                    column_warnings.join("；")
                ),
            ));
            continue;
        }
        warnings.extend(
            column_warnings
                .into_iter()
                .map(|warning| format!("第 {} 行：{warning}", index + 1)),
        );
        let line_drawing_units = shaped_columns
            .iter()
            .flatten()
            .filter(|unit| unit.mode == UnitMode::Drawing)
            .count();
        if line_drawing_units > 0 {
            warnings.push(format!(
                "第 {} 行：{line_drawing_units} 个单元已转为矢量以保持字形（复杂 shaping/ZWJ）",
                index + 1
            ));
        }
        let config = LayoutConfig {
            play_res_x,
            play_res_y,
            style: style.clone(),
            line: source.clone(),
            spacing_ratio: request.spacing_ratio,
            alignment: request.alignment,
            center_x: request.center_x,
            center_y: request.center_y,
        };
        let positioned = layout_columns(shaped_columns, &config);
        warnings.extend(
            positioned
                .warnings
                .into_iter()
                .map(|warning| format!("第 {} 行：{warning}", index + 1)),
        );
        if positioned.units.is_empty() {
            errors.push(vertical_error(source, index, "没有生成可输出单元"));
            continue;
        }
        let generated: Vec<SubtitleLine> = positioned
            .units
            .iter()
            .map(|unit| generated_line(source, unit, user, now))
            .collect();
        generated_total += generated.len();
        if generated_total > MAX_GENERATED_LINES {
            errors.push(vertical_error(
                source,
                index,
                format!("生成行数超过上限 {MAX_GENERATED_LINES}"),
            ));
            break;
        }
        if let Some((x, y)) = positioned.block_center {
            block_centers.insert(source.id.clone(), VerticalPoint { x, y });
        }
        prepared.push(PreparedLine {
            source: source.clone(),
            generated,
        });
    }

    if !errors.is_empty() {
        return Err(AppError::Invalid(errors.join("；")));
    }
    if prepared.is_empty() {
        return Err(AppError::Invalid("没有可转换的字幕行".to_owned()));
    }
    let projected_lines = snapshot.lines.len() + generated_total - prepared.len();
    if projected_lines > state.config.max_lines {
        return Err(AppError::Invalid("转换后项目行数超过上限".to_owned()));
    }
    Ok(Conversion {
        revision: snapshot.revision,
        prepared,
        warnings,
        text_units,
        drawing_units,
        generated_total,
        block_centers,
    })
}

fn split_columns(tokens: Vec<self::tags::Token>) -> Vec<Vec<self::tags::Token>> {
    let mut columns = Vec::new();
    let mut current = Vec::new();
    for token in tokens {
        if matches!(token.kind, TokenKind::HardBreak | TokenKind::SoftBreak) {
            if !current.is_empty() {
                columns.push(std::mem::take(&mut current));
            }
        } else {
            current.push(token);
        }
    }
    if !current.is_empty() {
        columns.push(current);
    }
    columns
}
