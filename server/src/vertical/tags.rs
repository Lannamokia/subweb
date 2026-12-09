#![allow(clippy::pedantic)]
// Numeric shaping/layout code intentionally uses f32 metrics and compact formatting.
use std::collections::BTreeMap;

use thiserror::Error;
use unicode_segmentation::UnicodeSegmentation;

use crate::models::Style;

#[derive(Debug, Error, Clone)]
pub enum VtError {
    #[error("vertical text cannot split vector drawing (\\p{0}); split/convert the drawing first")]
    Drawing(i32),
    #[error("invalid numeric tag value: {0}")]
    BadValue(String),
    #[error("no usable font for text {0:?}")]
    NoFont(String),
    #[error(
        "shaped cluster {0:?} has no outline (bitmap/color glyph); use a monochrome outline font"
    )]
    NoOutline(String),
    #[error("unsupported/malformed override: {0}")]
    BadTag(String),
}

pub type Result<T> = std::result::Result<T, VtError>;

#[derive(Debug, Clone, PartialEq)]
pub struct MoveTag {
    pub x1: f32,
    pub y1: f32,
    pub x2: f32,
    pub y2: f32,
    pub t1: Option<f32>,
    pub t2: Option<f32>,
    pub raw: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct RenderStyle {
    pub font_family: String,
    pub font_size: f32,
    pub scale_x: f32,
    pub scale_y: f32,
    pub spacing: f32,
    pub bold: bool,
    pub italic: bool,
    pub underline: bool,
    pub strikeout: bool,
    pub angle_x: f32,
    pub angle_y: f32,
    pub angle_z: f32,
    pub shear_x: f32,
    pub shear_y: f32,
    pub align: u8,
    pub drawing_mode: i32,
    pub pos: Option<(f32, f32)>,
    pub move_tag: Option<MoveTag>,
    pub extra: BTreeMap<String, String>,
    pub clips: Vec<String>,
    pub transforms: Vec<String>,
    pub karaoke: Vec<String>,
}

impl RenderStyle {
    pub fn from_style(style: &Style) -> Self {
        Self {
            font_family: style.fontname.clone(),
            font_size: style.fontsize as f32,
            scale_x: style.scale_x as f32 / 100.0,
            scale_y: style.scale_y as f32 / 100.0,
            spacing: style.spacing as f32,
            bold: style.bold,
            italic: style.italic,
            underline: style.underline,
            strikeout: style.strikeout,
            angle_x: 0.0,
            angle_y: 0.0,
            angle_z: style.angle as f32,
            shear_x: 0.0,
            shear_y: 0.0,
            align: style.alignment.clamp(1, 9) as u8,
            drawing_mode: 0,
            pos: None,
            move_tag: None,
            extra: BTreeMap::new(),
            clips: Vec::new(),
            transforms: Vec::new(),
            karaoke: Vec::new(),
        }
    }

    pub fn shaping_key(&self) -> (String, f32, f32, f32, f32, bool, bool, f32, f32) {
        (
            self.font_family.clone(),
            self.font_size,
            self.scale_x,
            self.scale_y,
            self.spacing,
            self.bold,
            self.italic,
            self.shear_x,
            self.shear_y,
        )
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum TokenKind {
    Grapheme,
    HardBreak,
    SoftBreak,
    Nbsp,
}

#[derive(Debug, Clone)]
pub struct Token {
    pub kind: TokenKind,
    /// Text emitted to the ASS line (`\h` for non-breaking space).
    pub text: String,
    /// Text fed to shaping/font coverage (`\h` becomes U+00A0).
    pub shape_text: String,
    pub style: RenderStyle,
}

impl Token {
    fn grapheme(text: String, style: RenderStyle) -> Self {
        Self {
            kind: TokenKind::Grapheme,
            shape_text: text.clone(),
            text,
            style,
        }
    }
}

fn parse_f32(value: &str) -> Result<f32> {
    value
        .trim()
        .parse::<f32>()
        .map_err(|_| VtError::BadValue(value.to_owned()))
}

fn parse_i32(value: &str) -> Result<i32> {
    value
        .trim()
        .parse::<i32>()
        .map_err(|_| VtError::BadValue(value.to_owned()))
}

fn parse_pair(value: &str) -> Result<(f32, f32)> {
    let parts: Vec<&str> = value.split(',').collect();
    if parts.len() != 2 {
        return Err(VtError::BadValue(value.to_owned()));
    }
    Ok((parse_f32(parts[0])?, parse_f32(parts[1])?))
}

fn find_matching_paren(s: &str, open: usize) -> Option<usize> {
    let bytes = s.as_bytes();
    if bytes.get(open) != Some(&b'(') {
        return None;
    }
    let mut depth = 0i32;
    for (idx, b) in bytes.iter().enumerate().skip(open) {
        match *b {
            b'(' => depth += 1,
            b')' => {
                depth -= 1;
                if depth == 0 {
                    return Some(idx);
                }
            }
            _ => {}
        }
    }
    None
}

fn parse_tags(block: &str, style: &mut RenderStyle) -> Result<()> {
    let mut i = 0usize;
    let bytes = block.as_bytes();
    while i < bytes.len() {
        if bytes[i] != b'\\' {
            i += 1;
            continue;
        }
        let tag_start = i;
        i += 1;
        if i >= bytes.len() {
            break;
        }
        let name_start = i;
        if bytes[i].is_ascii_digit() && i + 1 < bytes.len() && bytes[i + 1].is_ascii_alphabetic() {
            i += 2;
        } else if block[i..].starts_with("fn") {
            // Font names are the value, not part of the tag name: nArial / nDejaVu Sans
            i += 2;
        } else {
            while i < bytes.len() && (bytes[i].is_ascii_alphabetic() || bytes[i] == b'_') {
                i += 1;
            }
        }
        let name = &block[name_start..i];
        let mut raw = block[tag_start..i].to_owned();
        let value: String;
        if i < bytes.len() && bytes[i] == b'(' {
            if let Some(end) = find_matching_paren(block, i) {
                let inside = &block[i + 1..end];
                value = inside.to_owned();
                raw = block[tag_start..=end].to_owned();
                i = end + 1;
            } else {
                return Err(VtError::BadTag(raw));
            }
        } else {
            let val_start = i;
            while i < bytes.len() && bytes[i] != b'\\' {
                i += 1;
            }
            value = block[val_start..i].trim().to_owned();
            raw = block[tag_start..i].trim_end().to_owned();
        }

        match name {
            "fn" => style.font_family = value,
            "fs" => style.font_size = parse_f32(&value)?.max(0.0),
            "fscx" => style.scale_x = parse_f32(&value)? / 100.0,
            "fscy" => style.scale_y = parse_f32(&value)? / 100.0,
            "fsp" => style.spacing = parse_f32(&value)?,
            "b" => {
                style.bold = if value.is_empty() {
                    true
                } else {
                    parse_f32(&value)? > 0.0
                }
            }
            "i" => {
                style.italic = if value.is_empty() {
                    true
                } else {
                    parse_f32(&value)? > 0.0
                }
            }
            "u" => {
                style.underline = if value.is_empty() {
                    true
                } else {
                    parse_f32(&value)? > 0.0
                }
            }
            "s" => {
                style.strikeout = if value.is_empty() {
                    true
                } else {
                    parse_f32(&value)? > 0.0
                }
            }
            "frx" => style.angle_x = parse_f32(&value)?,
            "fry" => style.angle_y = parse_f32(&value)?,
            "frz" => style.angle_z = parse_f32(&value)?,
            "fax" => style.shear_x = parse_f32(&value)?,
            "fay" => style.shear_y = parse_f32(&value)?,
            "an" => style.align = parse_i32(&value)?.clamp(1, 9) as u8,
            "p" => style.drawing_mode = parse_i32(&value)?,
            "pos" => style.pos = Some(parse_pair(&value)?),
            "move" => {
                let parts: Vec<f32> = value
                    .split(',')
                    .map(parse_f32)
                    .collect::<Result<Vec<_>>>()?;
                if parts.len() != 4 && parts.len() != 6 {
                    return Err(VtError::BadValue(raw));
                }
                style.move_tag = Some(MoveTag {
                    x1: parts[0],
                    y1: parts[1],
                    x2: parts[2],
                    y2: parts[3],
                    t1: parts.get(4).copied(),
                    t2: parts.get(5).copied(),
                    raw,
                });
            }
            "k" | "K" | "kf" | "ko" | "kt" => style.karaoke.push(raw),
            "clip" | "iclip" => style.clips.push(raw),
            "t" => style.transforms.push(raw),
            _ => {
                // Preserve color/alpha/outline/shadow/unknown tags verbatim.
                style.extra.insert(name.to_owned(), raw);
            }
        }
    }
    Ok(())
}

fn push_plain_text(chunk: &str, style: &RenderStyle, out: &mut Vec<Token>) {
    let mut plain = String::new();
    let flush = |plain: &mut String, out: &mut Vec<Token>| {
        if plain.is_empty() {
            return;
        }
        for grapheme in UnicodeSegmentation::graphemes(plain.as_str(), true) {
            out.push(Token::grapheme(grapheme.to_owned(), style.clone()));
        }
        plain.clear();
    };
    let mut chars = chunk.char_indices().peekable();
    while let Some((_, ch)) = chars.next() {
        if ch == '\\' {
            if let Some((_, next)) = chars.peek().copied() {
                match next {
                    'N' => {
                        chars.next();
                        flush(&mut plain, out);
                        out.push(Token {
                            kind: TokenKind::HardBreak,
                            text: String::new(),
                            shape_text: String::new(),
                            style: style.clone(),
                        });
                        continue;
                    }
                    'n' => {
                        chars.next();
                        flush(&mut plain, out);
                        out.push(Token {
                            kind: TokenKind::SoftBreak,
                            text: String::new(),
                            shape_text: String::new(),
                            style: style.clone(),
                        });
                        continue;
                    }
                    'h' => {
                        chars.next();
                        flush(&mut plain, out);
                        out.push(Token {
                            kind: TokenKind::Nbsp,
                            text: "\\h".into(),
                            shape_text: "\u{00A0}".into(),
                            style: style.clone(),
                        });
                        continue;
                    }
                    _ => {}
                }
            }
        }
        plain.push(ch);
    }
    flush(&mut plain, out);
}

pub fn parse_line_text(raw: &str, style: &Style) -> Result<Vec<Token>> {
    let mut current = RenderStyle::from_style(style);
    let mut tokens = Vec::new();
    let mut rest = raw;
    while let Some(open) = rest.find('{') {
        push_plain_text(&rest[..open], &current, &mut tokens);
        let after = &rest[open + 1..];
        let Some(close) = after.find('}') else {
            return Err(VtError::BadTag(rest.to_owned()));
        };
        parse_tags(&after[..close], &mut current)?;
        rest = &after[close + 1..];
    }
    push_plain_text(rest, &current, &mut tokens);
    if tokens
        .iter()
        .any(|token| token.style.drawing_mode > 0 && !token.shape_text.trim().is_empty())
    {
        return Err(VtError::Drawing(
            tokens
                .iter()
                .find(|token| token.style.drawing_mode > 0)
                .map(|token| token.style.drawing_mode)
                .unwrap_or(0),
        ));
    }
    Ok(tokens)
}

pub fn render_extra_tags(style: &RenderStyle) -> String {
    let mut out = String::new();
    for raw in style.extra.values() {
        out.push_str(raw);
    }
    for raw in &style.clips {
        out.push_str(raw);
    }
    for raw in &style.transforms {
        out.push_str(raw);
    }
    for raw in &style.karaoke {
        out.push_str(raw);
    }
    out
}
