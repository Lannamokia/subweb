#![allow(clippy::pedantic)]
// Numeric shaping/layout code intentionally uses f32 metrics and compact formatting.
use rustybuzz::{Direction, UnicodeBuffer};
use unicode_bidi::{BidiInfo, Level};
use unicode_script::{Script, UnicodeScript};

use crate::vertical::fontlib::{FontLibrary, SelectedFont, chars_for_token, missing_glyph_warning};
use crate::vertical::tags::{RenderStyle, Result, Token, VtError};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UnitMode {
    Text,
    Drawing,
}

#[derive(Debug, Clone)]
pub struct ClusterMetrics {
    pub width: f32,
    pub bounds_h: f32,
}

#[derive(Debug, Clone)]
pub struct Unit {
    pub style: RenderStyle,
    pub text: Option<String>,
    pub drawing: Option<String>,
    pub metrics: ClusterMetrics,
    pub font_family: String,
    pub font_size: f32,
    pub mode: UnitMode,
}

#[derive(Debug, Clone)]
struct Glyph {
    id: u16,
    cluster: u32,
    x_advance: i32,
    x_offset: i32,
    y_offset: i32,
}

#[derive(Debug, Clone, Copy)]
struct Point {
    x: f32,
    y: f32,
}

#[derive(Debug, Clone)]
enum Seg {
    M(Point),
    L(Point),
    B(Point, Point, Point),
}

#[derive(Default)]
struct PathSink {
    segs: Vec<Seg>,
    min_x: f32,
    min_y: f32,
    max_x: f32,
    max_y: f32,
    seen: bool,
    current: Option<Point>,
    size: f32,
    upem: f32,
    sx: f32,
    sy: f32,
    shear_x: f32,
    shear_y: f32,
    ox: f32,
    oy: f32,
}

impl PathSink {
    #[allow(clippy::too_many_arguments)]
    fn new(
        size: f32,
        upem: f32,
        sx: f32,
        sy: f32,
        shear_x: f32,
        shear_y: f32,
        ox: f32,
        oy: f32,
    ) -> Self {
        Self {
            size,
            upem,
            sx,
            sy,
            shear_x,
            shear_y,
            ox,
            oy,
            ..Self::default()
        }
    }

    fn point(&mut self, x: f32, y: f32) -> Point {
        let ux = x * self.size / self.upem * self.sx;
        let uy = -y * self.size / self.upem * self.sy;
        let tx = ux + uy * self.shear_x.to_radians().tan();
        let ty = uy + ux * self.shear_y.to_radians().tan();
        let point = Point {
            x: tx + self.ox,
            y: ty + self.oy,
        };
        if !self.seen {
            self.seen = true;
            self.min_x = point.x;
            self.min_y = point.y;
            self.max_x = point.x;
            self.max_y = point.y;
        } else {
            self.min_x = self.min_x.min(point.x);
            self.min_y = self.min_y.min(point.y);
            self.max_x = self.max_x.max(point.x);
            self.max_y = self.max_y.max(point.y);
        }
        point
    }
}

impl ttf_parser::OutlineBuilder for PathSink {
    fn move_to(&mut self, x: f32, y: f32) {
        let p = self.point(x, y);
        self.segs.push(Seg::M(p));
        self.current = Some(p);
    }
    fn line_to(&mut self, x: f32, y: f32) {
        let p = self.point(x, y);
        self.segs.push(Seg::L(p));
        self.current = Some(p);
    }
    fn quad_to(&mut self, x1: f32, y1: f32, x: f32, y: f32) {
        // ASS only has cubic Béziers. Convert the quadratic control point.
        let p0 = self.current.unwrap_or(Point { x: x1, y: y1 });
        let q = self.point(x1, y1);
        let p = self.point(x, y);
        let c1 = Point {
            x: p0.x + 2.0 / 3.0 * (q.x - p0.x),
            y: p0.y + 2.0 / 3.0 * (q.y - p0.y),
        };
        let c2 = Point {
            x: p.x + 2.0 / 3.0 * (q.x - p.x),
            y: p.y + 2.0 / 3.0 * (q.y - p.y),
        };
        self.segs.push(Seg::B(c1, c2, p));
        self.current = Some(p);
    }
    fn curve_to(&mut self, x1: f32, y1: f32, x2: f32, y2: f32, x: f32, y: f32) {
        let a = self.point(x1, y1);
        let b = self.point(x2, y2);
        let p = self.point(x, y);
        self.segs.push(Seg::B(a, b, p));
        self.current = Some(p);
    }
    fn close(&mut self) {}
}

struct Shaped {
    glyphs: Vec<Glyph>,
}

fn shape_text(lib: &FontLibrary, entry: usize, text: &str, dir: Direction) -> Shaped {
    let font = &lib.entry(entry);
    let Some(face) = rustybuzz::Face::from_slice(&font.bytes, font.index) else {
        return Shaped { glyphs: Vec::new() };
    };
    let mut buffer = UnicodeBuffer::new();
    buffer.push_str(text);
    buffer.set_direction(dir);
    buffer.guess_segment_properties();
    buffer.set_direction(dir);
    let output = rustybuzz::shape(&face, &[], buffer);
    let infos = output.glyph_infos();
    let positions = output.glyph_positions();
    let glyphs = infos
        .iter()
        .zip(positions.iter())
        .map(|(info, pos)| Glyph {
            id: info.glyph_id as u16,
            cluster: info.cluster,
            x_advance: pos.x_advance,
            x_offset: pos.x_offset,
            y_offset: pos.y_offset,
        })
        .collect();
    Shaped { glyphs }
}

fn direction_for(level: Level) -> Direction {
    if level.is_rtl() {
        Direction::RightToLeft
    } else {
        Direction::LeftToRight
    }
}

fn token_directions(tokens: &[Token]) -> Vec<Direction> {
    let plain: String = tokens
        .iter()
        .map(|token| token.shape_text.as_str())
        .collect();
    let bidi = BidiInfo::new(&plain, None);
    let mut offset = 0usize;
    tokens
        .iter()
        .map(|token| {
            let level = bidi
                .levels
                .get(offset.min(bidi.levels.len().saturating_sub(1)))
                .copied()
                .unwrap_or(Level::ltr());
            offset += token.shape_text.len();
            direction_for(level)
        })
        .collect()
}

fn token_script(token: &Token) -> Script {
    token
        .shape_text
        .chars()
        .find(|ch| !ch.is_whitespace() && !crate::vertical::fontlib::is_coverage_ignorable(*ch))
        .map(|ch| ch.script())
        .unwrap_or(Script::Common)
}

#[derive(Clone)]
struct RunToken {
    token_index: usize,
    font: SelectedFont,
    dir: Direction,
    script: Script,
    style_key: (String, f32, f32, f32, f32, bool, bool, f32, f32),
}

fn build_runs(tokens: &[Token], lib: &FontLibrary) -> Result<(Vec<Vec<RunToken>>, Vec<String>)> {
    let directions = token_directions(tokens);
    let mut runs: Vec<Vec<RunToken>> = Vec::new();
    let mut warnings = Vec::new();
    for (index, token) in tokens.iter().enumerate() {
        let chars = chars_for_token(&token.shape_text);
        let font = lib
            .select(
                &token.style.font_family,
                token.style.bold,
                token.style.italic,
                &chars,
            )
            .ok_or_else(|| VtError::NoFont(token.shape_text.clone()))?;
        if let Some(warning) = missing_glyph_warning(&font.family, &font.missing) {
            warnings.push(warning);
        }
        let run_token = RunToken {
            token_index: index,
            font,
            dir: directions[index],
            script: token_script(token),
            style_key: token.style.shaping_key(),
        };
        let fits = runs.last().and_then(|run| run.last()).is_some_and(|last| {
            last.font.entry == run_token.font.entry
                && last.dir == run_token.dir
                && last.script == run_token.script
                && last.style_key == run_token.style_key
        });
        if fits {
            runs.last_mut().unwrap().push(run_token);
        } else {
            runs.push(vec![run_token]);
        }
    }
    Ok((runs, warnings))
}

fn glyphs_by_token(shaped: &[Glyph], ranges: &[(usize, usize)]) -> Vec<Vec<Glyph>> {
    let mut out = vec![Vec::new(); ranges.len()];
    for glyph in shaped {
        let cluster = glyph.cluster as usize;
        let index = ranges
            .iter()
            .position(|(start, end)| cluster >= *start && cluster < *end)
            .or_else(|| ranges.iter().rposition(|(start, _)| cluster >= *start))
            .unwrap_or(0);
        out[index].push(glyph.clone());
    }
    out
}

#[allow(clippy::too_many_arguments)]
fn path_from_glyphs(
    lib: &FontLibrary,
    entry: usize,
    glyphs: &[Glyph],
    style: &RenderStyle,
    synthetic_bold: bool,
    synthetic_italic: bool,
) -> (Option<String>, ClusterMetrics, Option<(f32, f32)>) {
    let face_metrics = lib.face_metrics(entry);
    let mut sink = PathSink::new(
        style.font_size,
        face_metrics.units_per_em,
        style.scale_x,
        style.scale_y,
        style.shear_x + if synthetic_italic { 12.0 } else { 0.0 },
        style.shear_y,
        0.0,
        0.0,
    );
    let mut pen_x = 0i32;
    let mut advance = 0i32;
    let scale_x = style.font_size / face_metrics.units_per_em * style.scale_x;
    let scale_y = style.font_size / face_metrics.units_per_em * style.scale_y;
    lib.with_face(entry, |face| {
        for glyph in glyphs {
            let ox = (pen_x + glyph.x_offset) as f32 * scale_x;
            let oy = -(glyph.y_offset as f32) * scale_y;
            sink.ox = ox;
            sink.oy = oy;
            let _ = face.outline_glyph(ttf_parser::GlyphId(glyph.id), &mut sink);
            pen_x += glyph.x_advance;
            advance += glyph.x_advance;
        }
    });
    let width = advance as f32 * scale_x + style.spacing * glyphs.len().max(1) as f32;
    let top = if sink.seen { sink.min_y } else { 0.0 };
    let bottom = if sink.seen { sink.max_y } else { 0.0 };
    let center = if sink.seen {
        Some((
            (sink.min_x + sink.max_x) / 2.0,
            (sink.min_y + sink.max_y) / 2.0,
        ))
    } else {
        None
    };
    let drawing = if sink.seen {
        let (cx, cy) = center.unwrap();
        let offsets: &[(f32, f32)] = if synthetic_bold {
            &[
                (0.0, 0.0),
                (0.55, 0.0),
                (-0.55, 0.0),
                (0.0, 0.55),
                (0.0, -0.55),
            ]
        } else {
            &[(0.0, 0.0)]
        };
        let mut out = String::new();
        for (dx, dy) in offsets {
            for seg in &sink.segs {
                match seg {
                    Seg::M(p) => {
                        out.push_str(&format!("m {:.3} {:.3} ", p.x - cx + dx, p.y - cy + dy))
                    }
                    Seg::L(p) => {
                        out.push_str(&format!("l {:.3} {:.3} ", p.x - cx + dx, p.y - cy + dy))
                    }
                    Seg::B(a, b, c) => out.push_str(&format!(
                        "b {:.3} {:.3} {:.3} {:.3} {:.3} {:.3} ",
                        a.x - cx + dx,
                        a.y - cy + dy,
                        b.x - cx + dx,
                        b.y - cy + dy,
                        c.x - cx + dx,
                        c.y - cy + dy
                    )),
                }
            }
        }
        Some(out.trim_end().to_owned())
    } else {
        None
    };
    (
        drawing,
        ClusterMetrics {
            width,
            bounds_h: bottom - top,
        },
        center,
    )
}

fn isolated_metrics(
    lib: &FontLibrary,
    entry: usize,
    text: &str,
    dir: Direction,
    style: &RenderStyle,
    synthetic_bold: bool,
    synthetic_italic: bool,
) -> (Vec<Glyph>, ClusterMetrics) {
    let shaped = shape_text(lib, entry, text, dir);
    let (_, metrics, _) = path_from_glyphs(
        lib,
        entry,
        &shaped.glyphs,
        style,
        synthetic_bold,
        synthetic_italic,
    );
    (shaped.glyphs, metrics)
}

fn same_glyphs(a: &[Glyph], b: &[Glyph]) -> bool {
    a.len() == b.len() && a.iter().zip(b.iter()).all(|(x, y)| x.id == y.id)
}

pub fn shape_column(
    tokens: &[Token],
    lib: &FontLibrary,
    force_drawing: bool,
) -> Result<(Vec<Unit>, Vec<String>)> {
    let (runs, warnings) = build_runs(tokens, lib)?;
    let mut units = Vec::new();
    for run in runs {
        let start_token = run[0].token_index;
        let end_token = run.last().unwrap().token_index;
        let run_tokens = &tokens[start_token..=end_token];
        let entry = run[0].font.entry;
        let dir = run[0].dir;
        let run_text: String = run_tokens
            .iter()
            .map(|token| token.shape_text.as_str())
            .collect();
        let mut ranges = Vec::new();
        let mut offset = 0usize;
        for token in run_tokens {
            let start = offset;
            offset += token.shape_text.len();
            ranges.push((start, offset));
        }
        let run_shaped = shape_text(lib, entry, &run_text, dir);
        let run_by_token = glyphs_by_token(&run_shaped.glyphs, &ranges);
        let mut isolated = Vec::with_capacity(run_tokens.len());
        let mut needs_drawing = false;
        for (local, token) in run_tokens.iter().enumerate() {
            let shaped = shape_text(lib, entry, &token.shape_text, dir);
            if !same_glyphs(&run_by_token[local], &shaped.glyphs) {
                needs_drawing = true;
            }
            isolated.push(shaped);
        }

        if force_drawing
            || run_tokens
                .iter()
                .any(|token| token.shape_text.contains('\u{200D}'))
        {
            // libass font servers differ in ZWJ emoji ligature support; draw the
            // HarfBuzz-shaped glyph(s) so the shaped cluster is preserved.
            needs_drawing = true;
        }
        if needs_drawing {
            for (local, token) in run_tokens.iter().enumerate() {
                let glyphs = &run_by_token[local];
                if glyphs.is_empty() {
                    continue;
                }
                let style = &token.style;
                let font = &run[local].font;
                let (drawing, metrics, _) = path_from_glyphs(
                    lib,
                    entry,
                    glyphs,
                    style,
                    font.synthetic_bold,
                    font.synthetic_italic,
                );
                if let Some(drawing) = drawing {
                    units.push(Unit {
                        style: style.clone(),
                        text: None,
                        drawing: Some(drawing),
                        metrics,
                        font_family: run[local].font.family.clone(),
                        font_size: style.font_size,
                        mode: UnitMode::Drawing,
                    });
                } else if token.shape_text.trim().is_empty() {
                    // Whitespace may legitimately have no outline.
                    let font = &run[local].font;
                    let (_, metrics) = isolated_metrics(
                        lib,
                        entry,
                        &token.shape_text,
                        dir,
                        style,
                        font.synthetic_bold,
                        font.synthetic_italic,
                    );
                    units.push(Unit {
                        style: style.clone(),
                        text: Some(token.text.clone()),
                        drawing: None,
                        metrics,
                        font_family: run[local].font.family.clone(),
                        font_size: style.font_size,
                        mode: UnitMode::Text,
                    });
                } else {
                    return Err(VtError::NoOutline(token.shape_text.clone()));
                }
            }
        } else {
            for (local, token) in run_tokens.iter().enumerate() {
                let style = &token.style;
                let font = &run[local].font;
                let (_, metrics, _) = path_from_glyphs(
                    lib,
                    entry,
                    &isolated[local].glyphs,
                    style,
                    font.synthetic_bold,
                    font.synthetic_italic,
                );
                units.push(Unit {
                    style: style.clone(),
                    text: Some(token.text.clone()),
                    drawing: None,
                    metrics,
                    font_family: run[local].font.family.clone(),
                    font_size: style.font_size,
                    mode: UnitMode::Text,
                });
            }
        }
    }
    Ok((units, warnings))
}
