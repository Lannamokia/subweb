#![allow(clippy::pedantic)]
// Numeric shaping/layout code intentionally uses f32 metrics and compact formatting.
use std::sync::Arc;

#[derive(Debug, Clone)]
pub struct FontEntry {
    pub family: String,
    pub index: u32,
    pub bold: bool,
    pub italic: bool,
    pub bytes: Arc<Vec<u8>>,
}

#[derive(Debug, Clone)]
pub struct SelectedFont {
    pub entry: usize,
    pub family: String,
    pub synthetic_bold: bool,
    pub synthetic_italic: bool,
    pub missing: Vec<char>,
}

#[derive(Debug, Clone, Default)]
pub struct FontLibrary {
    entries: Vec<FontEntry>,
    families: Vec<String>,
}

impl FontLibrary {
    pub fn new(entries: Vec<FontEntry>) -> Self {
        let mut families: Vec<String> = Vec::new();
        for entry in &entries {
            if !families
                .iter()
                .any(|family| family.eq_ignore_ascii_case(&entry.family))
            {
                families.push(entry.family.clone());
            }
        }
        Self { entries, families }
    }

    pub fn entry(&self, index: usize) -> &FontEntry {
        &self.entries[index]
    }

    pub fn with_face<R>(&self, index: usize, f: impl FnOnce(&ttf_parser::Face<'_>) -> R) -> R {
        let entry = &self.entries[index];
        let face = ttf_parser::Face::parse(&entry.bytes, entry.index).expect("validated font");
        f(&face)
    }

    pub fn face_metrics(&self, index: usize) -> FaceMetrics {
        self.with_face(index, |face| {
            let upem = f32::from(face.units_per_em());
            FaceMetrics { units_per_em: upem }
        })
    }

    fn covers(entry: &FontEntry, chars: &[char]) -> bool {
        let Ok(face) = ttf_parser::Face::parse(&entry.bytes, entry.index) else {
            return false;
        };
        chars.iter().all(|&ch| {
            if is_coverage_ignorable(ch) || ch.is_whitespace() {
                true
            } else {
                face.glyph_index(ch).is_some()
            }
        })
    }

    fn family_entries(&self, family: &str) -> Vec<usize> {
        self.entries
            .iter()
            .enumerate()
            .filter(|(_, entry)| entry.family.eq_ignore_ascii_case(family))
            .map(|(index, _)| index)
            .collect()
    }

    fn variant_order(&self, family: &str, bold: bool, italic: bool) -> Vec<usize> {
        let entries = self.family_entries(family);
        let mut ordered = Vec::new();
        for (want_bold, want_italic) in [
            (bold, italic),
            (bold, false),
            (false, italic),
            (false, false),
        ] {
            for &index in &entries {
                let entry = &self.entries[index];
                if entry.bold == want_bold
                    && entry.italic == want_italic
                    && !ordered.contains(&index)
                {
                    ordered.push(index);
                }
            }
        }
        for &index in &entries {
            if !ordered.contains(&index) {
                ordered.push(index);
            }
        }
        ordered
    }

    pub fn select(
        &self,
        family: &str,
        bold: bool,
        italic: bool,
        chars: &[char],
    ) -> Option<SelectedFont> {
        let mut order = Vec::new();
        if !family.is_empty() {
            order.push(family.to_owned());
        }
        for candidate in &self.families {
            if !order
                .iter()
                .any(|item| item.eq_ignore_ascii_case(candidate))
            {
                order.push(candidate.clone());
            }
        }

        for candidate in &order {
            for index in self.variant_order(candidate, bold, italic) {
                let entry = &self.entries[index];
                if Self::covers(entry, chars) {
                    return Some(SelectedFont {
                        entry: index,
                        family: entry.family.clone(),
                        synthetic_bold: bold && !entry.bold,
                        synthetic_italic: italic && !entry.italic,
                        missing: Vec::new(),
                    });
                }
            }
        }

        let fallback_family = order.first().cloned().unwrap_or_default();
        let index = self
            .variant_order(&fallback_family, bold, italic)
            .first()
            .copied()?;
        let entry = &self.entries[index];
        let missing = chars
            .iter()
            .copied()
            .filter(|ch| {
                !is_coverage_ignorable(*ch)
                    && !ch.is_whitespace()
                    && self.with_face(index, |face| face.glyph_index(*ch).is_none())
            })
            .collect();
        Some(SelectedFont {
            entry: index,
            family: entry.family.clone(),
            synthetic_bold: bold && !entry.bold,
            synthetic_italic: italic && !entry.italic,
            missing,
        })
    }
}

#[derive(Debug, Clone, Copy)]
pub struct FaceMetrics {
    pub units_per_em: f32,
}

pub fn is_coverage_ignorable(ch: char) -> bool {
    matches!(
        ch,
        '\u{200B}'..='\u{200F}'
            | '\u{202A}'..='\u{202E}'
            | '\u{2060}'..='\u{206F}'
            | '\u{FE00}'..='\u{FE0F}'
            | '\u{E0000}'..='\u{E01EF}'
    )
}

pub fn chars_for_token(text: &str) -> Vec<char> {
    text.chars().collect()
}

pub fn missing_glyph_warning(family: &str, missing: &[char]) -> Option<String> {
    if missing.is_empty() {
        return None;
    }
    let list: String = missing.iter().collect();
    Some(format!("font「{family}」缺少字形：{list}"))
}
