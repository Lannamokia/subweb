//! Semantic ASS export built from the current database state.

use std::borrow::Cow;
use std::collections::BTreeMap;
use std::fmt::Write as _;

use crate::models::{ProjectMeta, Style, SubtitleLine};

use super::{format_ass_time, is_aegisub_generated_comment};

fn is_project_garbage_section(section: &str) -> bool {
    let Some(header) = section.lines().next().map(str::trim) else {
        return false;
    };
    header
        .strip_prefix('[')
        .and_then(|value| value.strip_suffix(']'))
        .is_some_and(|name| name.trim().eq_ignore_ascii_case("aegisub project garbage"))
}

fn number(value: f64) -> String {
    if value.fract().abs() < f64::EPSILON {
        #[expect(
            clippy::cast_possible_truncation,
            reason = "style numbers are bounded configuration values"
        )]
        let rounded = value.round() as i64;
        rounded.to_string()
    } else {
        let mut text = format!("{value:.4}");
        while text.ends_with('0') {
            text.pop();
        }
        if text.ends_with('.') {
            text.pop();
        }
        text
    }
}

fn boolean(value: bool) -> &'static str {
    if value { "-1" } else { "0" }
}

fn style_line(style: &Style, zero_negative_spacing: bool) -> String {
    let spacing = if zero_negative_spacing {
        0.0
    } else {
        style.spacing
    };
    format!(
        "Style: {}, {}, {}, {}, {}, {}, {}, {}, {}, {}, {}, {}, {}, {}, {}, {}, {}, {}, {}, {}, {}, {}, {}",
        style.name,
        style.fontname,
        number(style.fontsize),
        style.primary_color,
        style.secondary_color,
        style.outline_color,
        style.back_color,
        boolean(style.bold),
        boolean(style.italic),
        boolean(style.underline),
        boolean(style.strikeout),
        number(style.scale_x),
        number(style.scale_y),
        number(spacing),
        number(style.angle),
        style.border_style,
        number(style.outline),
        number(style.shadow),
        style.alignment,
        style.margin_l,
        style.margin_r,
        style.margin_v,
        style.encoding,
    )
}

fn contains_fsp(text: &str) -> bool {
    text.as_bytes()
        .windows(4)
        .any(|tag| tag[0] == b'\\' && tag[1..].eq_ignore_ascii_case(b"fsp"))
}

fn apply_negative_spacing(
    text: &str,
    line_style: &str,
    negative_styles: &BTreeMap<&str, f64>,
) -> String {
    let mut output = String::with_capacity(text.len() + 16);
    if let Some(spacing) = negative_styles.get(line_style) {
        let _ = write!(output, "{{\\fsp{}}}", number(*spacing));
    }
    let mut text_offset = 0;
    while let Some(relative_open) = text[text_offset..].find('{') {
        let open = text_offset + relative_open;
        let Some(relative_close) = text[open + 1..].find('}') else {
            break;
        };
        let close = open + 1 + relative_close;
        output.push_str(&text[text_offset..open]);
        let content = &text[open..=close];
        let bytes = content.as_bytes();
        let mut search = 0;
        let mut content_offset = 0;
        while search + 1 < bytes.len() {
            if bytes[search] == b'\\' && bytes[search + 1].eq_ignore_ascii_case(&b'r') {
                let value_start = search + 2;
                let value_end = content[value_start..]
                    .find(['\\', '}'])
                    .map_or(content.len(), |index| value_start + index);
                let target_style = content[value_start..value_end].trim();
                let target_style = if target_style.is_empty() {
                    line_style
                } else {
                    target_style
                };
                if let Some(spacing) = negative_styles.get(target_style) {
                    if !contains_fsp(&content[value_end..]) {
                        output.push_str(&content[content_offset..value_end]);
                        let _ = write!(output, "\\fsp{}", number(*spacing));
                        content_offset = value_end;
                    }
                }
                search = value_end;
            } else {
                search += 1;
            }
        }
        output.push_str(&content[content_offset..]);
        text_offset = close + 1;
    }
    output.push_str(&text[text_offset..]);
    output
}

fn event_line(line: &SubtitleLine, negative_styles: &BTreeMap<&str, f64>) -> String {
    let kind = if line.comment { "Comment" } else { "Dialogue" };
    let text = if line.comment || negative_styles.is_empty() {
        Cow::Borrowed(line.text.as_str())
    } else {
        Cow::Owned(apply_negative_spacing(
            &line.text,
            &line.style,
            negative_styles,
        ))
    };
    let text = text.replace("\r\n", "\\N").replace(['\r', '\n'], "\\N");
    format!(
        "{kind}: {},{},{},{},{},{},{},{},{},{}",
        line.layer,
        format_ass_time(line.start_ms),
        format_ass_time(line.end_ms),
        line.style,
        line.actor,
        line.margin_l,
        line.margin_r,
        line.margin_v,
        line.effect,
        text,
    )
}

/// Export a complete ASS document from current project state.
#[must_use]
pub fn export_ass(
    meta: &ProjectMeta,
    styles: &[Style],
    lines: &[SubtitleLine],
    preamble: &[String],
) -> String {
    let negative_styles: BTreeMap<&str, f64> = styles
        .iter()
        .filter(|style| style.spacing.is_finite() && style.spacing < 0.0)
        .map(|style| (style.name.as_str(), style.spacing))
        .collect();
    let mut out = String::new();
    let mut preamble_started = false;
    for line in preamble {
        if is_aegisub_generated_comment(line) {
            continue;
        }
        if !preamble_started && line.trim().is_empty() {
            continue;
        }
        preamble_started = true;
        out.push_str(line);
        out.push('\n');
    }
    out.push_str("[Script Info]\n");
    for (key, value) in &meta.script_info {
        out.push_str(key);
        out.push_str(": ");
        out.push_str(value);
        out.push('\n');
    }
    out.push_str("\n[V4+ Styles]\n");
    out.push_str("Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding\n");
    for style in styles {
        out.push_str(&style_line(
            style,
            negative_styles.contains_key(style.name.as_str()),
        ));
        out.push('\n');
    }
    out.push_str("\n[Events]\n");
    out.push_str(
        "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n",
    );
    for line in lines {
        out.push_str(&event_line(line, &negative_styles));
        out.push('\n');
    }
    for section in &meta.extra_sections {
        if is_project_garbage_section(section) {
            continue;
        }
        out.push('\n');
        out.push_str(section.trim_end());
        out.push('\n');
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn meta() -> ProjectMeta {
        ProjectMeta {
            id: "project".to_owned(),
            name: "project".to_owned(),
            chinese_style: "Compact".to_owned(),
            foreign_style: "Normal".to_owned(),
            script_info: BTreeMap::new(),
            extra_sections: Vec::new(),
            created_by: "test".to_owned(),
            watermark_enabled: false,
            audit_enabled: false,
        }
    }

    fn line(style: &str, text: &str) -> SubtitleLine {
        SubtitleLine {
            id: format!("line-{style}"),
            comment: false,
            layer: 0,
            start_ms: 0,
            end_ms: 1000,
            style: style.to_owned(),
            actor: String::new(),
            margin_l: 0,
            margin_r: 0,
            margin_v: 0,
            effect: String::new(),
            text: text.to_owned(),
            version: 1,
            updated_by: "test".to_owned(),
            updated_at: 0,
        }
    }

    #[test]
    fn negative_style_spacing_is_exported_as_inline_fsp() {
        let mut compact = Style::default_style("Compact");
        compact.spacing = -8.5;
        let mut normal = Style::default_style("Normal");
        normal.spacing = 8.0;
        let styles = vec![compact, normal];
        let lines = vec![
            line(
                "Compact",
                "{\\fsp3}A{\\rCompact}B{\\rNormal}C{\\rCompact\\fsp4}D",
            ),
            line("Normal", "positive"),
        ];

        let ass = export_ass(&meta(), &styles, &lines, &[]);
        let compact_style = ass
            .lines()
            .find(|line| line.starts_with("Style: Compact,"))
            .expect("compact style");
        let normal_style = ass
            .lines()
            .find(|line| line.starts_with("Style: Normal,"))
            .expect("normal style");
        assert_eq!(
            compact_style
                .trim_start_matches("Style: ")
                .split(", ")
                .nth(13),
            Some("0")
        );
        assert_eq!(
            normal_style
                .trim_start_matches("Style: ")
                .split(", ")
                .nth(13),
            Some("8")
        );
        assert!(
            ass.contains(
                "{\\fsp-8.5}{\\fsp3}A{\\rCompact\\fsp-8.5}B{\\rNormal}C{\\rCompact\\fsp4}D"
            )
        );
        assert!(ass.contains("Normal,,0,0,0,,positive"));
        assert_eq!(styles[0].spacing, -8.5);
    }

    #[test]
    fn project_garbage_is_removed_from_legacy_extra_sections() {
        let mut project = meta();
        project.extra_sections = vec![
            "[ aEgIsUb PrOjEcT GaRbAgE ]\nLast Style Storage: legacy".to_owned(),
            "[Custom Metadata]\nKeep: yes".to_owned(),
        ];
        let ass = export_ass(&project, &[], &[], &[]);
        assert!(!ass.to_ascii_lowercase().contains("aegisub project garbage"));
        assert!(!ass.contains("Last Style Storage"));
        assert!(ass.contains("[Custom Metadata]\nKeep: yes"));
    }

    #[test]
    fn comments_and_projects_without_negative_spacing_keep_their_text() {
        let mut compact = Style::default_style("Compact");
        compact.spacing = -2.0;
        let mut comment = line("Compact", "comment");
        comment.comment = true;
        let ass = export_ass(&meta(), &[compact], &[comment], &[]);
        assert!(ass.contains("Comment: 0,0:00:00.00,0:00:01.00,Compact,,0,0,0,,comment"));

        let normal = Style::default_style("Compact");
        let ass = export_ass(&meta(), &[normal], &[line("Compact", "{\\b1}plain")], &[]);
        assert!(ass.contains("Compact,,0,0,0,,{\\b1}plain"));
        assert!(!ass.contains("\\fsp"));
    }
}

#[cfg(test)]
mod aegisub_preamble_tests {
    use super::export_ass;
    use crate::models::ProjectMeta;

    fn meta() -> ProjectMeta {
        let mut script_info = std::collections::BTreeMap::new();
        script_info.insert("ScriptType".to_owned(), "v4.00+".to_owned());
        script_info.insert("PlayResX".to_owned(), "640".to_owned());
        script_info.insert("PlayResY".to_owned(), "360".to_owned());
        ProjectMeta {
            id: "project".to_owned(),
            name: "project".to_owned(),
            chinese_style: "Default".to_owned(),
            foreign_style: "Default".to_owned(),
            script_info,
            extra_sections: Vec::new(),
            created_by: "test".to_owned(),
            watermark_enabled: false,
            audit_enabled: false,
        }
    }

    #[test]
    fn legacy_aegisub_preamble_is_filtered_and_script_info_is_first() {
        let ass = export_ass(
            &meta(),
            &[],
            &[],
            &[
                String::new(),
                "  ; Script generated by Aegisub 3.2.2".to_owned(),
                "; http://www.aegisub.org/".to_owned(),
                String::new(),
            ],
        );
        assert!(ass.starts_with("[Script Info]\n"), "{ass:?}");
        assert!(
            !ass.to_ascii_lowercase()
                .contains("script generated by aegisub")
        );
        assert!(!ass.to_ascii_lowercase().contains("aegisub.org"));
    }

    #[test]
    fn non_aegisub_preamble_comments_are_preserved() {
        let ass = export_ass(
            &meta(),
            &[],
            &[],
            &[
                String::new(),
                "; custom keep".to_owned(),
                "; Script generated by Aegisub".to_owned(),
            ],
        );
        assert!(ass.starts_with("; custom keep\n[Script Info]\n"), "{ass:?}");
    }
}
