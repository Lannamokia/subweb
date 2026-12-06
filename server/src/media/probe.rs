//! ffprobe wrapper.

use std::path::Path;
use std::time::Duration;

use serde_json::Value;

use crate::error::AppError;
use crate::models::AudioTrackInfo;

use super::run_command_checked;

/// Probe result needed by the pipeline and editor.
#[derive(Debug, Clone)]
pub struct ProbeResult {
    /// Duration ms.
    pub duration_ms: i64,
    /// Width.
    pub width: i64,
    /// Height.
    pub height: i64,
    /// FPS.
    pub fps: f64,
    /// Rotation in degrees.
    pub rotation: i64,
    /// Video codec name.
    pub codec: String,
    /// Input color matrix.
    pub color_space: String,
    /// Input transfer characteristic.
    pub color_transfer: String,
    /// Input color primaries.
    pub color_primaries: String,
    /// Input color range (`tv`/`pc` when known).
    pub color_range: String,
    /// Audio tracks.
    pub tracks: Vec<AudioTrackInfo>,
}

/// Probe a media file.
///
/// # Errors
///
/// Returns an error when ffprobe fails or output is not valid JSON.
pub async fn probe(
    ffprobe: &str,
    path: &Path,
    timeout: Duration,
    cancel: Option<&tokio_util::sync::CancellationToken>,
) -> Result<ProbeResult, AppError> {
    let args = vec![
        "-v".to_owned(),
        "error".to_owned(),
        "-print_format".to_owned(),
        "json".to_owned(),
        "-show_format".to_owned(),
        "-show_streams".to_owned(),
        path.to_string_lossy().into_owned(),
    ];
    let output = run_command_checked(ffprobe, &args, timeout, cancel).await?;
    parse_probe_json(&output.stdout)
}

fn text(value: &Value, path: &[&str]) -> Option<String> {
    let mut current = value;
    for key in path {
        current = current.get(*key)?;
    }
    current.as_str().map(ToOwned::to_owned)
}

fn number(value: &Value, path: &[&str]) -> Option<f64> {
    let mut current = value;
    for key in path {
        current = current.get(*key)?;
    }
    current
        .as_f64()
        .or_else(|| current.as_str()?.trim().parse::<f64>().ok())
}

fn integer(value: &Value, path: &[&str]) -> Option<i64> {
    number(value, path).and_then(|value| {
        if value.is_finite() && value >= 0.0 {
            #[expect(
                clippy::cast_possible_truncation,
                reason = "media dimensions and channel counts are small integers"
            )]
            Some(value.round() as i64)
        } else {
            None
        }
    })
}

fn parse_rate(text: &str) -> f64 {
    let (numerator, denominator) = text.split_once('/').unwrap_or((text, "1"));
    let numerator = numerator.parse::<f64>().unwrap_or(0.0);
    let denominator = denominator.parse::<f64>().unwrap_or(1.0);
    if denominator <= 0.0 || numerator <= 0.0 {
        0.0
    } else {
        numerator / denominator
    }
}

fn parse_probe_json(bytes: &[u8]) -> Result<ProbeResult, AppError> {
    let root: Value = serde_json::from_slice(bytes)
        .map_err(|err| AppError::Media(format!("invalid ffprobe JSON: {err}")))?;
    let duration_ms = number(&root, &["format", "duration"]).map_or(0, |seconds| {
        #[expect(
            clippy::cast_possible_truncation,
            reason = "media durations are far below the i64 millisecond limit"
        )]
        let ms = (seconds.max(0.0) * 1000.0).round() as i64;
        ms
    });
    let streams = root
        .get("streams")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut width = 0_i64;
    let mut height = 0_i64;
    let mut fps = 0.0_f64;
    let mut rotation = 0_i64;
    let mut codec = String::new();
    let mut color_space = String::new();
    let mut color_transfer = String::new();
    let mut color_primaries = String::new();
    let mut color_range = String::new();
    let mut tracks = Vec::new();
    for stream in &streams {
        let codec_type = text(stream, &["codec_type"]).unwrap_or_default();
        if codec_type == "video" && width == 0 {
            width = integer(stream, &["width"]).unwrap_or(0);
            height = integer(stream, &["height"]).unwrap_or(0);
            codec = text(stream, &["codec_name"]).unwrap_or_default();
            color_space = text(stream, &["color_space"]).unwrap_or_default();
            color_transfer = text(stream, &["color_transfer"]).unwrap_or_default();
            color_primaries = text(stream, &["color_primaries"]).unwrap_or_default();
            color_range = text(stream, &["color_range"]).unwrap_or_default();
            fps = text(stream, &["avg_frame_rate"])
                .or_else(|| text(stream, &["r_frame_rate"]))
                .map_or(0.0, |value| parse_rate(&value));
            rotation = text(stream, &["tags", "rotate"])
                .and_then(|value| value.parse::<i64>().ok())
                .or_else(|| {
                    stream
                        .get("side_data_list")
                        .and_then(Value::as_array)
                        .and_then(|items| items.first())
                        .and_then(|item| item.get("rotation"))
                        .and_then(Value::as_i64)
                })
                .unwrap_or(0);
        } else if codec_type == "audio" {
            tracks.push(AudioTrackInfo {
                index: integer(stream, &["index"]).unwrap_or(0),
                language: text(stream, &["tags", "language"]).unwrap_or_default(),
                codec: text(stream, &["codec_name"]).unwrap_or_default(),
                channels: integer(stream, &["channels"]).unwrap_or(0),
                sample_rate: integer(stream, &["sample_rate"])
                    .and_then(|value| u32::try_from(value).ok())
                    .unwrap_or(0),
            });
        }
    }
    if width == 0 || height == 0 {
        return Err(AppError::Media(
            "the uploaded file contains no usable video stream".to_owned(),
        ));
    }
    Ok(ProbeResult {
        duration_ms,
        width,
        height,
        fps,
        rotation,
        codec,
        color_space,
        color_transfer,
        color_primaries,
        color_range,
        tracks,
    })
}
