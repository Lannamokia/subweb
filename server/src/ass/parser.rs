//! Streaming-friendly ASS text parser that preserves unknown sections.

use std::collections::BTreeMap;

use thiserror::Error;
use uuid::Uuid;

use crate::models::{Attachment, ImportedDocument, Style, SubtitleLine};

use super::{is_aegisub_generated_comment, parse_ass_time};

/// Parse failure with a source line number.
#[derive(Debug, Error)]
#[error("ASS parse error at line {line}: {message}")]
pub struct AssParseError {
    /// One-based line number.
    pub line: usize,
    /// Human-readable message.
    pub message: String,
}

impl AssParseError {
    fn new(line: usize, message: impl Into<String>) -> Self {
        Self {
            line,
            message: message.into(),
        }
    }
}

/// Decode ASS bytes, handling UTF-8/UTF-16 BOMs and GB18030 fallback.
///
/// # Errors
///
/// Returns an error only when every supported encoding fails.
pub fn decode_ass_bytes(bytes: &[u8]) -> Result<(String, String), AssParseError> {
    if bytes.starts_with(&[0xEF, 0xBB, 0xBF]) {
        let text = std::str::from_utf8(&bytes[3..])
            .map_err(|err| AssParseError::new(1, format!("invalid UTF-8: {err}")))?;
        return Ok((text.to_owned(), "UTF-8".to_owned()));
    }
    if bytes.starts_with(&[0xFF, 0xFE]) {
        let (text, _, _) = encoding_rs::UTF_16LE.decode(&bytes[2..]);
        return Ok((text.into_owned(), "UTF-16LE".to_owned()));
    }
    if bytes.starts_with(&[0xFE, 0xFF]) {
        let (text, _, _) = encoding_rs::UTF_16BE.decode(&bytes[2..]);
        return Ok((text.into_owned(), "UTF-16BE".to_owned()));
    }
    if let Ok(text) = std::str::from_utf8(bytes) {
        return Ok((text.to_owned(), "UTF-8".to_owned()));
    }
    let (text, _, had_errors) = encoding_rs::GB18030.decode(bytes);
    if had_errors {
        return Err(AssParseError::new(
            1,
            "unsupported encoding (expected UTF-8, UTF-16 with BOM, or GB18030)",
        ));
    }
    Ok((text.into_owned(), "GB18030".to_owned()))
}

struct Section {
    header: String,
    name: String,
    lines: Vec<String>,
    start_line: usize,
}

fn split_sections(text: &str) -> (Vec<String>, Vec<Section>) {
    let mut preamble = Vec::new();
    let mut sections: Vec<Section> = Vec::new();
    for (index, raw) in text.lines().enumerate() {
        let line_no = index + 1;
        let trimmed = raw.trim();
        if trimmed.starts_with('[') && trimmed.ends_with(']') && trimmed.len() >= 2 {
            let name = trimmed[1..trimmed.len() - 1].trim().to_ascii_lowercase();
            sections.push(Section {
                header: raw.to_owned(),
                name,
                lines: Vec::new(),
                start_line: line_no,
            });
        } else if let Some(section) = sections.last_mut() {
            section.lines.push(raw.to_owned());
        } else {
            preamble.push(raw.to_owned());
        }
    }
    (preamble, sections)
}

fn parse_format(line: &str) -> Option<Vec<String>> {
    let (key, value) = line.split_once(':')?;
    if !key.trim().eq_ignore_ascii_case("format") {
        return None;
    }
    Some(
        value
            .split(',')
            .map(|item| item.trim().to_ascii_lowercase())
            .filter(|item| !item.is_empty())
            .collect(),
    )
}

fn field<'a>(values: &'a [String], format: &[String], name: &str) -> Option<&'a str> {
    let index = format.iter().position(|item| item == name)?;
    values.get(index).map(String::as_str)
}

fn number(values: &[String], format: &[String], name: &str, default: f64) -> f64 {
    field(values, format, name)
        .and_then(|value| value.trim().parse::<f64>().ok())
        .filter(|value| value.is_finite())
        .unwrap_or(default)
}

fn integer(values: &[String], format: &[String], name: &str, default: i64) -> i64 {
    #[expect(
        clippy::cast_possible_truncation,
        reason = "ASS integer fields are small values; a rounded float is intentional"
    )]
    {
        let default = f64::from(i32::try_from(default).unwrap_or(0));
        number(values, format, name, default).round() as i64
    }
}

fn boolean(values: &[String], format: &[String], name: &str) -> bool {
    field(values, format, name).is_some_and(|value| {
        matches!(
            value.trim().to_ascii_lowercase().as_str(),
            "-1" | "1" | "true" | "yes"
        )
    })
}

fn text_value(values: &[String], format: &[String], name: &str, default: &str) -> String {
    field(values, format, name).map_or_else(|| default.to_owned(), str::to_owned)
}

fn parse_style(line: &str, format: &[String], index: usize) -> Style {
    let values: Vec<String> = line
        .split(',')
        .map(|value| value.trim().to_owned())
        .collect();
    let default = Style::default_style(&format!("Style{index}"));
    Style {
        name: text_value(&values, format, "name", &default.name),
        fontname: text_value(&values, format, "fontname", &default.fontname),
        fontsize: number(&values, format, "fontsize", default.fontsize),
        primary_color: text_value(&values, format, "primarycolour", &default.primary_color),
        secondary_color: text_value(&values, format, "secondarycolour", &default.secondary_color),
        outline_color: text_value(&values, format, "outlinecolour", &default.outline_color),
        back_color: text_value(&values, format, "backcolour", &default.back_color),
        bold: boolean(&values, format, "bold"),
        italic: boolean(&values, format, "italic"),
        underline: boolean(&values, format, "underline"),
        strikeout: boolean(&values, format, "strikeout"),
        scale_x: number(&values, format, "scalex", default.scale_x),
        scale_y: number(&values, format, "scaley", default.scale_y),
        spacing: number(&values, format, "spacing", default.spacing),
        angle: number(&values, format, "angle", default.angle),
        border_style: integer(&values, format, "borderstyle", default.border_style),
        outline: number(&values, format, "outline", default.outline),
        shadow: number(&values, format, "shadow", default.shadow),
        alignment: integer(&values, format, "alignment", default.alignment),
        margin_l: integer(&values, format, "marginl", default.margin_l),
        margin_r: integer(&values, format, "marginr", default.margin_r),
        margin_v: integer(&values, format, "marginv", default.margin_v),
        encoding: integer(&values, format, "encoding", default.encoding),
    }
}

fn split_event_fields(body: &str, text_index: usize) -> Option<Vec<String>> {
    let mut parts = Vec::with_capacity(text_index + 1);
    let mut rest = body;
    for _ in 0..text_index {
        let (head, tail) = rest.split_once(',')?;
        parts.push(head.trim().to_owned());
        rest = tail;
    }
    parts.push(rest.to_owned());
    Some(parts)
}

fn parse_events(
    section: &Section,
    warnings: &mut Vec<String>,
    actors: &mut Vec<String>,
    out: &mut Vec<SubtitleLine>,
    event_format_out: &mut Vec<String>,
) {
    let mut format = vec![
        "layer".to_owned(),
        "start".to_owned(),
        "end".to_owned(),
        "style".to_owned(),
        "name".to_owned(),
        "marginl".to_owned(),
        "marginr".to_owned(),
        "marginv".to_owned(),
        "effect".to_owned(),
        "text".to_owned(),
    ];
    let mut text_index = format.len() - 1;
    for (offset, raw) in section.lines.iter().enumerate() {
        let line_no = section.start_line + offset + 1;
        let trimmed = raw.trim();
        if trimmed.is_empty() || trimmed.starts_with(';') {
            continue;
        }
        if let Some(parsed) = parse_format(trimmed) {
            if parsed.iter().any(|item| item == "text") {
                text_index = parsed.iter().position(|item| item == "text").unwrap_or(0);
                format = parsed;
                event_format_out.clone_from(&format);
            } else {
                warnings.push(format!("line {line_no}: Events Format has no Text field"));
            }
            continue;
        }
        let Some((kind, body)) = trimmed.split_once(':') else {
            warnings.push(format!("line {line_no}: event line has no ':' separator"));
            continue;
        };
        let kind = kind.trim().to_ascii_lowercase();
        if kind != "dialogue" && kind != "comment" {
            continue;
        }
        let Some(values) = split_event_fields(body, text_index) else {
            warnings.push(format!(
                "line {line_no}: expected at least {} comma-separated fields",
                text_index + 1
            ));
            continue;
        };
        let start = match field(&values, &format, "start")
            .ok_or_else(|| "missing Start".to_owned())
            .and_then(parse_ass_time)
        {
            Ok(value) => value,
            Err(err) => {
                warnings.push(format!("line {line_no}: {err}; line skipped"));
                continue;
            }
        };
        let mut end = match field(&values, &format, "end")
            .ok_or_else(|| "missing End".to_owned())
            .and_then(parse_ass_time)
        {
            Ok(value) => value,
            Err(err) => {
                warnings.push(format!("line {line_no}: {err}; line skipped"));
                continue;
            }
        };
        if end <= start {
            warnings.push(format!(
                "line {line_no}: end ({end}ms) <= start ({start}ms); clamped"
            ));
            end = start + 10;
        }
        let actor = field(&values, &format, "name")
            .map(str::trim)
            .unwrap_or_default()
            .to_owned();
        if !actor.is_empty() && !actors.iter().any(|known| known == &actor) {
            actors.push(actor.clone());
        }
        let text = values.last().cloned().unwrap_or_default();
        out.push(SubtitleLine {
            id: Uuid::new_v4().to_string(),
            comment: kind == "comment",
            layer: integer(&values, &format, "layer", 0),
            start_ms: start,
            end_ms: end,
            style: text_value(&values, &format, "style", "Default"),
            actor,
            margin_l: integer(&values, &format, "marginl", 0),
            margin_r: integer(&values, &format, "marginr", 0),
            margin_v: integer(&values, &format, "marginv", 0),
            effect: text_value(&values, &format, "effect", ""),
            text,
            version: 1,
            updated_by: "import".to_owned(),
            updated_at: now_ms(),
        });
    }
}

fn now_ms() -> i64 {
    let duration = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default();
    i64::try_from(duration.as_millis()).unwrap_or(i64::MAX)
}

/// Parse an ASS/SSA document.
///
/// # Errors
///
/// Returns an error when the input has no sections or a known section cannot
/// be understood at all. Per-line problems are reported as warnings.
#[expect(
    clippy::too_many_lines,
    reason = "section dispatch and preservation logic are deliberately kept together"
)]
pub fn parse_ass(text: &str) -> Result<ImportedDocument, AssParseError> {
    let normalized = text
        .trim_start_matches('\u{feff}')
        .replace("\r\n", "\n")
        .replace('\r', "\n");
    let (preamble, sections) = split_sections(&normalized);
    let mut preamble: Vec<String> = preamble
        .into_iter()
        .filter(|line| !is_aegisub_generated_comment(line))
        .collect();
    if sections.is_empty() {
        return Err(AssParseError::new(1, "no [Section] headers found"));
    }
    let mut script_info = BTreeMap::new();
    let mut styles = Vec::new();
    let mut lines = Vec::new();
    let mut actors = Vec::new();
    let mut extra_sections = Vec::new();
    let mut attachments = Vec::new();
    let mut warnings = Vec::new();
    let mut event_format = Vec::new();
    let mut style_format = Vec::new();

    for section in &sections {
        match section.name.as_str() {
            "script info" => {
                for (offset, raw) in section.lines.iter().enumerate() {
                    let line_no = section.start_line + offset + 1;
                    let trimmed = raw.trim();
                    if trimmed.is_empty() {
                        continue;
                    }
                    if trimmed.starts_with(';') {
                        if !is_aegisub_generated_comment(raw) {
                            preamble.push(raw.clone());
                        }
                        continue;
                    }
                    if let Some((key, value)) = trimmed.split_once(':') {
                        script_info.insert(key.trim().to_owned(), value.trim().to_owned());
                    } else {
                        warnings.push(format!("line {line_no}: Script Info entry has no ':'"));
                    }
                }
            }
            "v4+ styles" | "v4 styles" => {
                let mut format = vec![
                    "name".to_owned(),
                    "fontname".to_owned(),
                    "fontsize".to_owned(),
                    "primarycolour".to_owned(),
                    "secondarycolour".to_owned(),
                    "outlinecolour".to_owned(),
                    "backcolour".to_owned(),
                    "bold".to_owned(),
                    "italic".to_owned(),
                    "underline".to_owned(),
                    "strikeout".to_owned(),
                    "scalex".to_owned(),
                    "scaley".to_owned(),
                    "spacing".to_owned(),
                    "angle".to_owned(),
                    "borderstyle".to_owned(),
                    "outline".to_owned(),
                    "shadow".to_owned(),
                    "alignment".to_owned(),
                    "marginl".to_owned(),
                    "marginr".to_owned(),
                    "marginv".to_owned(),
                    "encoding".to_owned(),
                ];
                for (offset, raw) in section.lines.iter().enumerate() {
                    let line_no = section.start_line + offset + 1;
                    let trimmed = raw.trim();
                    if trimmed.is_empty() || trimmed.starts_with(';') {
                        continue;
                    }
                    if let Some(parsed) = parse_format(trimmed) {
                        if parsed.iter().any(|item| item == "name") {
                            format = parsed;
                            style_format.clone_from(&format);
                        }
                        continue;
                    }
                    if let Some((kind, body)) = trimmed.split_once(':') {
                        if kind.trim().eq_ignore_ascii_case("style") {
                            styles.push(parse_style(body, &format, styles.len()));
                        } else {
                            warnings.push(format!("line {line_no}: unknown style record"));
                        }
                    }
                }
            }
            "events" => {
                parse_events(
                    section,
                    &mut warnings,
                    &mut actors,
                    &mut lines,
                    &mut event_format,
                );
            }
            "aegisub project garbage" => {}
            "fonts" | "graphics" => {
                let kind = if section.name == "fonts" {
                    "font"
                } else {
                    "graphic"
                };
                for raw in &section.lines {
                    let trimmed = raw.trim();
                    if trimmed.is_empty() || trimmed.starts_with(';') {
                        continue;
                    }
                    let (name, data) = trimmed
                        .split_once(':')
                        .map_or((trimmed.to_owned(), String::new()), |(name, data)| {
                            (name.trim().to_owned(), data.trim().to_owned())
                        });
                    attachments.push(Attachment {
                        kind: kind.to_owned(),
                        name,
                        data,
                    });
                }
                extra_sections.push(render_section(section));
            }
            _ => extra_sections.push(render_section(section)),
        }
    }

    if styles.is_empty() {
        warnings.push("no styles found; inserted a Default style".to_owned());
        styles.push(Style::default_style("Default"));
    }

    Ok(ImportedDocument {
        script_info,
        styles,
        lines,
        actors,
        extra_sections,
        raw: text.to_owned(),
        attachments,
        warnings,
        event_format,
        style_format,
        encoding: "UTF-8".to_owned(),
        preamble,
    })
}

fn render_section(section: &Section) -> String {
    let mut text = section.header.clone();
    for line in &section.lines {
        text.push('\n');
        text.push_str(line);
    }
    text
}

#[cfg(test)]
mod tests {
    use super::parse_ass;

    #[test]
    fn project_garbage_is_discarded_and_other_unknown_sections_survive() {
        let document = parse_ass(
            "[Script Info]\nTitle: Test\n\n[ aEgIsUb PrOjEcT GaRbAgE ]\n\
             Last Style Storage: legacy\n\n[Custom Metadata]\nKeep: yes\n",
        )
        .expect("valid ASS");
        assert_eq!(document.extra_sections, ["[Custom Metadata]\nKeep: yes"]);
        assert!(
            !document
                .extra_sections
                .join("\n")
                .contains("Last Style Storage")
        );
    }
}

#[cfg(test)]
mod aegisub_header_tests {
    use super::parse_ass;

    #[test]
    fn aegisub_header_comments_are_dropped_from_file_head_and_script_info() {
        let text = "\u{feff}  ; Script generated by Aegisub 3.2.2\r\n\t; HTTP://WWW.AEGISUB.ORG/\r\n\r\n[Script Info]\r\n; Script generated by Aegisub 3.2.2\r\n; http://www.aegisub.org/\r\nTitle: Header\r\nScriptType: v4.00+\r\n\r\n[Events]\r\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\r\nComment: 0,0:00:00.00,0:00:02.00,Default,,0,0,0,,Comment event mentions Aegisub\r\nDialogue: 0,0:00:01.00,0:00:03.00,Default,,0,0,0,,Aegisub text stays\r\n";
        let document = parse_ass(text).expect("valid ASS");
        assert!(
            document.preamble.iter().all(|line| line.trim().is_empty()),
            "{:?}",
            document.preamble
        );
        assert_eq!(
            document.script_info.get("Title"),
            Some(&"Header".to_owned())
        );
        assert_eq!(document.lines.len(), 2);
        assert!(document.lines[0].comment);
        assert!(document.lines[0].text.contains("Aegisub"));
        assert!(document.lines[1].text.contains("Aegisub text stays"));
    }

    #[test]
    fn only_aegisub_comments_are_dropped_custom_comments_survive() {
        let text = "[Script Info]\n; keep custom note\n; Script generated by Aegisub\n; https://www.aegisub.org/\nTitle: Custom\n";
        let document = parse_ass(text).expect("valid ASS");
        assert_eq!(document.preamble, ["; keep custom note"]);
    }
}
