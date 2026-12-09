#![allow(clippy::pedantic)]
// Numeric shaping/layout code intentionally uses f32 metrics and compact formatting.
use crate::models::{Style, SubtitleLine};
use crate::vertical::shape::Unit;
use crate::vertical::tags::MoveTag;

pub type MoveLayout = (f32, f32, f32, f32, Option<f32>, Option<f32>);

#[derive(Debug, Clone)]
pub struct PositionedUnit {
    pub unit: Unit,
    pub x: f32,
    pub y: f32,
    pub move_to: Option<MoveLayout>,
}

#[derive(Debug, Clone)]
pub struct LayoutConfig {
    pub play_res_x: u32,
    pub play_res_y: u32,
    pub style: Style,
    pub line: SubtitleLine,
    pub spacing_ratio: f32,
    pub alignment: Option<u8>,
    pub center_x: Option<f32>,
    pub center_y: Option<f32>,
}

#[derive(Debug, Clone, Default)]
pub struct LayoutOutcome {
    pub units: Vec<PositionedUnit>,
    pub block_center: Option<(f32, f32)>,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone)]
struct Anchor {
    align: u8,
    pos: Option<(f32, f32)>,
    move_tag: Option<MoveTag>,
}

#[derive(Debug, Clone)]
struct ColumnLayout {
    units: Vec<ColumnUnit>,
    width: f32,
    height: f32,
}

#[derive(Debug, Clone)]
struct ColumnUnit {
    unit: Unit,
    /// Vertical extent after \frz rotation.
    height: f32,
    /// Extra spacing below this unit.
    gap_after: f32,
}

fn margins(config: &LayoutConfig) -> (f32, f32, f32) {
    let margin_l = if config.line.margin_l > 0 {
        config.line.margin_l as f32
    } else {
        config.style.margin_l as f32
    };
    let margin_r = if config.line.margin_r > 0 {
        config.line.margin_r as f32
    } else {
        config.style.margin_r as f32
    };
    let margin_v = if config.line.margin_v > 0 {
        config.line.margin_v as f32
    } else {
        config.style.margin_v as f32
    };
    (margin_l, margin_r, margin_v)
}

fn line_anchor(config: &LayoutConfig, columns: &[Vec<Unit>]) -> Anchor {
    let mut pos = None;
    let mut move_tag = None;
    let mut align = columns
        .first()
        .and_then(|column| column.first())
        .map_or(config.style.alignment.clamp(1, 9) as u8, |unit| {
            unit.style.align
        });
    // \pos/\move are line-level tags in ASS. If they appear mid-line, use the
    // last occurrence (the value libass would apply to the whole line).
    for unit in columns.iter().flatten() {
        if unit.style.pos.is_some() {
            pos = unit.style.pos;
            align = unit.style.align;
        }
        if unit.style.move_tag.is_some() {
            move_tag = unit.style.move_tag.clone();
            align = unit.style.align;
        }
    }
    Anchor {
        align: config.alignment.unwrap_or(align).clamp(1, 9),
        pos,
        move_tag,
    }
}

fn horizontal_origin(align: u8, block_w: f32, config: &LayoutConfig) -> f32 {
    let (margin_l, margin_r, _) = margins(config);
    let play_w = config.play_res_x as f32;
    match align % 3 {
        1 => margin_l,
        2 => (margin_l + play_w - margin_r) / 2.0 - block_w / 2.0,
        _ => play_w - margin_r - block_w,
    }
}

fn vertical_origin(align: u8, block_h: f32, config: &LayoutConfig) -> f32 {
    let (_, _, margin_v) = margins(config);
    let play_h = config.play_res_y as f32;
    match align.div_ceil(3) {
        3 => margin_v,
        2 => play_h / 2.0 - block_h / 2.0,
        _ => play_h - margin_v - block_h,
    }
}

fn anchored_origin(align: u8, block_w: f32, block_h: f32, anchor: (f32, f32)) -> (f32, f32) {
    let (x, y) = anchor;
    let left = match align % 3 {
        1 => x,
        2 => x - block_w / 2.0,
        _ => x - block_w,
    };
    let top = match align.div_ceil(3) {
        3 => y,
        2 => y - block_h / 2.0,
        _ => y - block_h,
    };
    (left, top)
}

fn column_layout(units: &[Unit], spacing_ratio: f32) -> ColumnLayout {
    let mut laid_out = Vec::with_capacity(units.len());
    let mut width: f32 = 0.0;
    let mut height: f32 = 0.0;
    for (index, unit) in units.iter().enumerate() {
        let scale_y = unit.style.scale_y.abs().max(0.01);
        let angle = unit.style.angle_z.to_radians();
        let cos = angle.cos().abs();
        let sin = angle.sin().abs();
        let line_h = (unit.font_size * scale_y).max(unit.metrics.bounds_h);
        let unit_w = unit.metrics.width.abs().max(1.0);
        let height_eff = line_h * cos + unit_w * sin;
        let width_eff = unit_w * cos + line_h * sin;
        let gap_after = if index + 1 < units.len() {
            spacing_ratio * unit.font_size * scale_y
        } else {
            0.0
        };
        height += height_eff + gap_after;
        width = width.max(width_eff);
        laid_out.push(ColumnUnit {
            unit: unit.clone(),
            height: height_eff,
            gap_after,
        });
    }
    ColumnLayout {
        units: laid_out,
        width,
        height,
    }
}

fn block_size(columns: &[ColumnLayout], column_gap: f32) -> (f32, f32) {
    let width = columns.iter().map(|column| column.width).sum::<f32>()
        + column_gap * columns.len().saturating_sub(1) as f32;
    let height = columns
        .iter()
        .map(|column| column.height)
        .fold(0.0f32, f32::max);
    (width, height)
}

fn unit_offsets(columns: &[ColumnLayout], column_gap: f32) -> Vec<Vec<(f32, f32)>> {
    let mut offsets = Vec::with_capacity(columns.len());
    let mut column_x = 0.0f32;
    for column in columns {
        let mut rows = Vec::with_capacity(column.units.len());
        let mut y = 0.0f32;
        for unit in &column.units {
            rows.push((column_x + column.width / 2.0, y + unit.height / 2.0));
            y += unit.height + unit.gap_after;
        }
        offsets.push(rows);
        column_x += column.width + column_gap;
    }
    offsets
}

pub fn layout_columns(columns: Vec<Vec<Unit>>, config: &LayoutConfig) -> LayoutOutcome {
    let mut warnings = Vec::new();
    if columns.is_empty() {
        return LayoutOutcome {
            units: Vec::new(),
            block_center: None,
            warnings,
        };
    }
    let anchor = line_anchor(config, &columns);
    let max_font = columns
        .iter()
        .flatten()
        .map(|unit| unit.font_size)
        .fold(config.style.fontsize as f32, f32::max);
    let column_gap = max_font * 0.5;
    let layouts: Vec<ColumnLayout> = columns
        .iter()
        .map(|units| column_layout(units, config.spacing_ratio))
        .collect();
    let (block_w, block_h) = block_size(&layouts, column_gap);

    let (mut start_left, mut start_top) = if let Some(mv) = &anchor.move_tag {
        anchored_origin(anchor.align, block_w, block_h, (mv.x1, mv.y1))
    } else if let Some(pos) = anchor.pos {
        anchored_origin(anchor.align, block_w, block_h, pos)
    } else {
        (
            horizontal_origin(anchor.align, block_w, config),
            vertical_origin(anchor.align, block_h, config),
        )
    };
    let (mut end_left, mut end_top) = if let Some(mv) = &anchor.move_tag {
        anchored_origin(anchor.align, block_w, block_h, (mv.x2, mv.y2))
    } else {
        (start_left, start_top)
    };

    let offsets = unit_offsets(&layouts, column_gap);
    if let Some(center_x) = config.center_x {
        let dx = center_x - (start_left + block_w / 2.0);
        start_left += dx;
        end_left += dx;
    }
    if let Some(center_y) = config.center_y {
        let dy = center_y - (start_top + block_h / 2.0);
        start_top += dy;
        end_top += dy;
    }

    let play_w = config.play_res_x as f32;
    let play_h = config.play_res_y as f32;
    for (label, value, limit) in [
        ("centerX", config.center_x, play_w),
        ("centerY", config.center_y, play_h),
    ] {
        if let Some(value) = value {
            if !value.is_finite() || value < 0.0 || value > limit {
                warnings.push(format!(
                    "{label}={value:.1} 超出 PlayRes 范围 0..={limit:.0}；已按输入保留，可能被画面裁切"
                ));
            }
        }
    }
    let start_right = start_left + block_w;
    let start_bottom = start_top + block_h;
    if start_left < 0.0 || start_top < 0.0 || start_right > play_w || start_bottom > play_h {
        warnings.push(format!(
            "竖排块边界超出画面（x {:.1}..{:.1} / y {:.1}..{:.1}，PlayRes {}×{}）；未自动裁切",
            start_left, start_right, start_top, start_bottom, config.play_res_x, config.play_res_y
        ));
    }

    let mut out = Vec::new();
    let block_center = Some((start_left + block_w / 2.0, start_top + block_h / 2.0));
    for (column_index, column) in layouts.iter().enumerate() {
        for (row_index, column_unit) in column.units.iter().enumerate() {
            let (dx, dy) = offsets[column_index][row_index];
            let sx = start_left + dx;
            let sy = start_top + dy;
            let ex = end_left + dx;
            let ey = end_top + dy;
            let move_to = anchor
                .move_tag
                .as_ref()
                .map(|mv| (sx, sy, ex, ey, mv.t1, mv.t2));
            out.push(PositionedUnit {
                unit: column_unit.unit.clone(),
                x: sx,
                y: sy,
                move_to,
            });
        }
    }
    LayoutOutcome {
        units: out,
        block_center,
        warnings,
    }
}
