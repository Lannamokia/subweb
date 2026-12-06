//! ASS/SSA parsing and semantic export.

mod export;
mod parser;

pub use export::export_ass;
pub use parser::{AssParseError, decode_ass_bytes, parse_ass};

/// Format an integer millisecond value as ASS `H:MM:SS.cc`.
#[must_use]
pub fn format_ass_time(ms: i64) -> String {
    let total_cs = (ms.max(0) + 5) / 10;
    let hours = total_cs / 360_000;
    let minutes = (total_cs % 360_000) / 6_000;
    let seconds = (total_cs % 6_000) / 100;
    let centis = total_cs % 100;
    format!("{hours}:{minutes:02}:{seconds:02}.{centis:02}")
}

/// Parse an ASS `H:MM:SS.cc` time into milliseconds.
///
/// # Errors
///
/// Returns an error for malformed or negative values.
pub fn parse_ass_time(input: &str) -> Result<i64, String> {
    let value = input.trim();
    if value.is_empty() {
        return Err("empty time".to_owned());
    }
    let (negative, value) = value
        .strip_prefix('-')
        .map_or((false, value), |rest| (true, rest));
    let parts: Vec<&str> = value.split(':').collect();
    if parts.is_empty() || parts.len() > 3 {
        return Err(format!("invalid time {input:?}"));
    }
    let seconds_text = parts
        .last()
        .copied()
        .ok_or_else(|| format!("invalid time {input:?}"))?;
    let seconds: f64 = seconds_text
        .parse()
        .map_err(|_| format!("invalid time {input:?}"))?;
    if !seconds.is_finite() || seconds < 0.0 {
        return Err(format!("invalid time {input:?}"));
    }
    let mut total = seconds;
    if parts.len() >= 2 {
        let minutes: u32 = parts[parts.len() - 2]
            .parse()
            .map_err(|_| format!("invalid time {input:?}"))?;
        total += f64::from(minutes) * 60.0;
    }
    if parts.len() == 3 {
        let hours: u32 = parts[0]
            .parse()
            .map_err(|_| format!("invalid time {input:?}"))?;
        total += f64::from(hours) * 3600.0;
    }
    let ms = (total * 1000.0).round();
    if negative {
        Err(format!("negative time {input:?}"))
    } else if ms > 9.0e15 {
        Err(format!("time out of range {input:?}"))
    } else {
        #[expect(
            clippy::cast_possible_truncation,
            reason = "value was bounded above; fractional part already rounded away"
        )]
        Ok(ms as i64)
    }
}
