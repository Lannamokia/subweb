//! Unified locator-audio metadata (`audio.json`).
//!
//! New assets store 48 kHz stereo s16le PCM next to `pcm.raw`. Older assets
//! have no metadata and are treated as 16 kHz mono s16le.

use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::error::AppError;

/// Unified locator-audio sample rate.
pub const AUDIO_SAMPLE_RATE: u32 = 48_000;
/// Unified locator-audio channel count.
pub const AUDIO_CHANNELS: u16 = 2;
/// Legacy assets written before `audio.json`.
pub const LEGACY_SAMPLE_RATE: u32 = 16_000;
/// Legacy assets written before `audio.json`.
pub const LEGACY_CHANNELS: u16 = 1;
/// Raw sample encoding on disk and over object storage.
pub const AUDIO_FORMAT: &str = "s16le";

/// Metadata stored beside `pcm.raw`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioMetadata {
    /// Samples per second.
    pub sample_rate: u32,
    /// Interleaved channel count.
    pub channels: u16,
    /// Sample format, currently always `s16le`.
    pub format: String,
}

impl AudioMetadata {
    /// Metadata for newly generated unified PCM.
    #[must_use]
    pub fn unified() -> Self {
        Self {
            sample_rate: AUDIO_SAMPLE_RATE,
            channels: AUDIO_CHANNELS,
            format: AUDIO_FORMAT.to_owned(),
        }
    }

    /// Fallback for assets created before `audio.json`.
    #[must_use]
    pub fn legacy() -> Self {
        Self {
            sample_rate: LEGACY_SAMPLE_RATE,
            channels: LEGACY_CHANNELS,
            format: AUDIO_FORMAT.to_owned(),
        }
    }

    fn sanitized(mut self) -> Self {
        if self.sample_rate == 0 || self.sample_rate > 384_000 {
            self.sample_rate = LEGACY_SAMPLE_RATE;
        }
        if self.channels == 0 || self.channels > 8 {
            self.channels = LEGACY_CHANNELS;
        }
        if !self.format.eq_ignore_ascii_case(AUDIO_FORMAT) {
            AUDIO_FORMAT.clone_into(&mut self.format);
        }
        self
    }

    /// Bytes per interleaved frame.
    #[must_use]
    pub fn frame_bytes(&self) -> u64 {
        u64::from(self.channels) * 2
    }

    /// Bytes per second.
    #[must_use]
    pub fn bytes_per_second(&self) -> u64 {
        u64::from(self.sample_rate) * self.frame_bytes()
    }
}

/// Parse metadata bytes, falling back to the legacy layout on malformed data.
#[must_use]
pub fn parse_metadata(bytes: &[u8]) -> AudioMetadata {
    serde_json::from_slice::<AudioMetadata>(bytes)
        .map_or_else(|_| AudioMetadata::legacy(), AudioMetadata::sanitized)
}

/// Read `audio.json` from a local asset directory.
#[must_use]
pub async fn read_metadata(path: &Path) -> AudioMetadata {
    match tokio::fs::read(path).await {
        Ok(bytes) => parse_metadata(&bytes),
        Err(_) => AudioMetadata::legacy(),
    }
}

/// Write `audio.json` for a new asset.
///
/// # Errors
///
/// Returns an internal error when serialization or disk writes fail.
pub fn write_metadata(path: &Path, metadata: &AudioMetadata) -> Result<(), AppError> {
    let bytes = serde_json::to_vec(metadata)
        .map_err(|err| AppError::internal(format!("audio metadata JSON: {err}")))?;
    std::fs::write(path, bytes)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unified_metadata_has_expected_rate_channels_and_sizes() {
        let metadata = AudioMetadata::unified();
        assert_eq!(metadata.sample_rate, 48_000);
        assert_eq!(metadata.channels, 2);
        assert_eq!(metadata.format, "s16le");
        assert_eq!(metadata.frame_bytes(), 4);
        assert_eq!(metadata.bytes_per_second(), 192_000);
    }

    #[test]
    fn malformed_or_missing_metadata_falls_back_to_legacy_layout() {
        assert_eq!(AudioMetadata::legacy().sample_rate, 16_000);
        assert_eq!(AudioMetadata::legacy().channels, 1);
        assert_eq!(parse_metadata(b"not json").sample_rate, 16_000);
        assert_eq!(
            parse_metadata(br#"{"sampleRate":0,"channels":0,"format":"f32le"}"#).sample_rate,
            16_000
        );
        assert_eq!(
            parse_metadata(br#"{"sampleRate":48000,"channels":2,"format":"s16le"}"#)
                .bytes_per_second(),
            192_000
        );
    }
}
