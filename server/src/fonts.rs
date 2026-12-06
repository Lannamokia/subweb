//! Real font format detection, decoding and metadata extraction.

use oxifont_webfont::detect::FontFormat;
use ttf_parser::name_id;

/// Font format accepted by the preview pipeline.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FontKind {
    /// TrueType / SFNT outlines.
    Ttf,
    /// OpenType with CFF outlines.
    Otf,
    /// WOFF 1.
    Woff,
    /// WOFF 2.
    Woff2,
}

impl FontKind {
    /// Stable database/API value.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Ttf => "ttf",
            Self::Otf => "otf",
            Self::Woff => "woff",
            Self::Woff2 => "woff2",
        }
    }

    /// MIME type for downloads.
    #[must_use]
    pub const fn mime(self) -> &'static str {
        match self {
            Self::Ttf => "font/ttf",
            Self::Otf => "font/otf",
            Self::Woff => "font/woff",
            Self::Woff2 => "font/woff2",
        }
    }
}

/// Parsed font with an SFNT representation suitable for libass/JASSUB.
#[derive(Debug)]
pub struct ParsedFont {
    /// Detected original format.
    pub kind: FontKind,
    /// Decoded SFNT bytes (identical input for TTF/OTF).
    pub sfnt: Vec<u8>,
    /// Typographic/family name when present.
    pub family: Option<String>,
    /// Typographic/subfamily name when present.
    pub subfamily: Option<String>,
}

fn first_name(face: &ttf_parser::Face<'_>, ids: &[u16]) -> Option<String> {
    for id in ids {
        if let Some(name) = face
            .names()
            .into_iter()
            .find(|name| name.name_id == *id && name.is_unicode())
            .and_then(|name| name.to_string())
        {
            let trimmed = name.trim().to_owned();
            if !trimmed.is_empty() {
                return Some(trimmed);
            }
        }
    }
    None
}

/// Validate a font and decode WOFF/WOFF2 to SFNT for JASSUB.
///
/// # Errors
///
/// Returns a user-facing diagnostic for invalid, unsupported or collection
/// fonts (TTC/OTC), including fonts that libass/freetype cannot parse.
pub fn parse_font(bytes: &[u8]) -> Result<ParsedFont, String> {
    if bytes.len() < 4 {
        return Err("字体文件过短，不是有效字体".to_owned());
    }
    if bytes.starts_with(b"ttcf") {
        return Err(
            "TTC/OTC 集合字体当前 JASSUB/libass 预览链不能可靠选择字形，已拒绝上传；请导出单个 TTF/OTF/WOFF/WOFF2"
                .to_owned(),
        );
    }
    let detected = oxifont_webfont::detect_format(bytes);
    let (kind, sfnt) = match detected {
        FontFormat::Sfnt => {
            let kind = if bytes.starts_with(b"OTTO") {
                FontKind::Otf
            } else if bytes.starts_with(&[0x00, 0x01, 0x00, 0x00])
                || bytes.starts_with(b"true")
                || bytes.starts_with(b"typ1")
            {
                FontKind::Ttf
            } else {
                return Err("未知的 SFNT 字体类型".to_owned());
            };
            (kind, bytes.to_vec())
        }
        FontFormat::Woff1 => {
            let decoded = oxifont_webfont::decode_woff1(bytes)
                .map_err(|err| format!("WOFF 解码失败：{err}"))?;
            (FontKind::Woff, decoded)
        }
        FontFormat::Woff2 => {
            let mut buffer = bytes::Bytes::copy_from_slice(bytes);
            let decoded = woff2_patched::convert_woff2_to_ttf(&mut buffer)
                .map_err(|err| format!("WOFF2 解码失败：{err}"))?;
            (FontKind::Woff2, decoded)
        }
        FontFormat::Unknown => {
            return Err("不是可识别的 TTF/OTF/WOFF/WOFF2 字体内容".to_owned());
        }
    };
    let face = ttf_parser::Face::parse(&sfnt, 0).map_err(|err| format!("字体解析失败：{err}"))?;
    if face.number_of_glyphs() == 0 {
        return Err("字体不包含任何字形".to_owned());
    }
    let family = first_name(&face, &[name_id::TYPOGRAPHIC_FAMILY, name_id::FAMILY]);
    let subfamily = first_name(&face, &[name_id::TYPOGRAPHIC_SUBFAMILY, name_id::SUBFAMILY]);
    Ok(ParsedFont {
        kind,
        sfnt,
        family,
        subfamily,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_ttf_woff_woff2_and_otf_fixtures() {
        for (name, bytes, kind, family) in [
            (
                "ttf",
                include_bytes!("../../fixtures/fonts/SubwebTestSans-Regular.ttf").as_slice(),
                FontKind::Ttf,
                Some("SubwebTest Sans"),
            ),
            (
                "woff",
                include_bytes!("../../fixtures/fonts/SubwebTestSans-Regular.woff").as_slice(),
                FontKind::Woff,
                Some("SubwebTest Sans"),
            ),
            (
                "woff2",
                include_bytes!("../../fixtures/fonts/SubwebTestSans-Regular.woff2").as_slice(),
                FontKind::Woff2,
                Some("SubwebTest Sans"),
            ),
            (
                "otf",
                include_bytes!("../../fixtures/fonts/SubwebOTF-Regular.otf").as_slice(),
                FontKind::Otf,
                Some("Subweb OTF"),
            ),
        ] {
            let parsed = parse_font(bytes).unwrap_or_else(|err| panic!("{name}: {err}"));
            assert_eq!(parsed.kind, kind);
            assert_eq!(parsed.family.as_deref(), family);
            assert!(parsed.sfnt.len() >= 4);
        }
    }

    #[test]
    fn rejects_collections_and_garbage() {
        let error = parse_font(b"ttcf\x00\x00\x00\x00").expect_err("TTC rejected");
        assert!(error.contains("TTC/OTC"));
        assert!(parse_font(b"not a font").is_err());
        assert!(parse_font(b"wOF2garbage").is_err());
    }
}
