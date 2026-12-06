//! Machine-readable `FFmpeg` progress parsing and monotonic pipeline mapping.

/// One stage of the media pipeline and its share of the user-visible progress.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Stage {
    /// ffprobe and initial setup.
    Probe,
    /// Keyframe index extraction.
    Keyframes,
    /// 16 kHz PCM extraction for waveform playback.
    WaveformPcm,
    /// Native-rate PCM extraction for spectrum analysis.
    SpectrumPcm,
    /// STFT spectrum tile generation.
    Spectrum,
    /// HLS transcoding.
    Transcode,
    /// Renaming and object-storage upload.
    Finalize,
}

impl Stage {
    /// First fraction owned by this stage.
    #[must_use]
    pub const fn base(self) -> f64 {
        match self {
            Self::Probe => 0.02,
            Self::Keyframes => 0.10,
            Self::WaveformPcm => 0.18,
            Self::SpectrumPcm => 0.24,
            Self::Spectrum => 0.30,
            Self::Transcode => 0.55,
            Self::Finalize => 0.95,
        }
    }

    /// Fraction immediately after this stage.
    #[must_use]
    pub const fn end(self) -> f64 {
        match self {
            Self::Probe => 0.10,
            Self::Keyframes => 0.18,
            Self::WaveformPcm => 0.24,
            Self::SpectrumPcm => 0.30,
            Self::Spectrum => 0.55,
            Self::Transcode => 0.95,
            Self::Finalize => 1.0,
        }
    }

    /// Width of this stage inside the global 0..1 range.
    #[must_use]
    pub const fn weight(self) -> f64 {
        self.end() - self.base()
    }
}

/// Clamp one stage fraction to a finite 0..1 value.
#[must_use]
pub fn clamp_fraction(value: f64) -> f64 {
    if value.is_finite() {
        value.clamp(0.0, 1.0)
    } else {
        0.0
    }
}

/// Parse an `FFmpeg` `out_time` timestamp (`HH:MM:SS.microseconds`).
#[must_use]
pub fn parse_ffmpeg_timestamp(value: &str) -> Option<f64> {
    let parts = value.trim().split(':').collect::<Vec<_>>();
    let (hours, minutes, seconds) = match parts.as_slice() {
        [seconds] => (0.0, 0.0, seconds.parse::<f64>().ok()?),
        [minutes, seconds] => (
            0.0,
            minutes.parse::<f64>().ok()?,
            seconds.parse::<f64>().ok()?,
        ),
        [hours, minutes, seconds] => (
            hours.parse::<f64>().ok()?,
            minutes.parse::<f64>().ok()?,
            seconds.parse::<f64>().ok()?,
        ),
        _ => return None,
    };
    if !hours.is_finite()
        || !minutes.is_finite()
        || !seconds.is_finite()
        || hours < 0.0
        || minutes < 0.0
        || minutes >= 60.0
        || seconds < 0.0
        || seconds >= 60.0
    {
        return None;
    }
    let total = hours.mul_add(3600.0, minutes.mul_add(60.0, seconds));
    total.is_finite().then_some(total)
}

/// Parse one `-progress pipe:1` line into a fraction of the media duration.
///
/// `FFmpeg` emits both `out_time_us` and the historically misnamed
/// `out_time_ms`; both carry microseconds. `out_time` carries a formatted
/// timestamp. Malformed, negative and non-finite values are ignored.
///
/// The returned value never reaches `1.0`: the caller only completes a stage
/// after `FFmpeg` exits successfully, so an encoder flushing a long tail cannot
/// make the UI report completion early.
#[must_use]
pub fn parse_ffmpeg_progress_line(line: &str, duration_ms: i64) -> Option<f64> {
    if duration_ms <= 0 || line.len() > 4096 {
        return None;
    }
    let (key, value) = line.trim().split_once('=')?;
    let seconds = match key.trim() {
        "out_time_us" | "out_time_ms" => value.trim().parse::<f64>().ok()? / 1_000_000.0,
        "out_time" => parse_ffmpeg_timestamp(value)?,
        _ => return None,
    };
    if !seconds.is_finite() || seconds < 0.0 {
        return None;
    }
    #[expect(
        clippy::cast_precision_loss,
        reason = "media durations are well below the f64 exact-integer limit"
    )]
    let duration_seconds = duration_ms as f64 / 1000.0;
    if duration_seconds <= 0.0 {
        return None;
    }
    Some((seconds / duration_seconds).clamp(0.0, 0.999))
}

/// Monotonic progression across pipeline stages.
///
/// A hardware-encoder retry restarts its own fraction at zero; this map keeps
/// the last user-visible value so the overall progress never moves backwards.
#[derive(Debug, Clone, Copy)]
pub struct ProgressMap {
    value: f64,
}

impl ProgressMap {
    /// Start at an already persisted fraction.
    #[must_use]
    pub fn new(initial: f64) -> Self {
        Self {
            value: clamp_fraction(initial),
        }
    }

    /// Current monotonic value.
    #[must_use]
    pub const fn value(self) -> f64 {
        self.value
    }

    /// Map a stage fraction into the global range without moving backwards.
    pub fn stage(&mut self, stage: Stage, fraction: f64) -> f64 {
        self.observe(stage.base() + stage.weight() * clamp_fraction(fraction))
    }

    /// Observe an absolute fraction without moving backwards.
    pub fn observe(&mut self, absolute: f64) -> f64 {
        let next = clamp_fraction(absolute);
        if next > self.value {
            self.value = next;
        }
        self.value
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_ffmpeg_progress_units() {
        assert_eq!(
            parse_ffmpeg_progress_line("out_time_us=2500000", 10_000),
            Some(0.25)
        );
        // FFmpeg's out_time_ms field is microseconds despite its name.
        assert_eq!(
            parse_ffmpeg_progress_line("out_time_ms=2500000", 10_000),
            Some(0.25)
        );
        assert_eq!(
            parse_ffmpeg_progress_line("out_time=00:00:02.500000", 10_000),
            Some(0.25)
        );
        assert_eq!(
            parse_ffmpeg_progress_line("out_time=01:02:03.000000", 3_723_000),
            Some(0.999)
        );
    }

    #[test]
    fn ignores_bad_and_truncated_progress_input() {
        for line in [
            "",
            "progress=continue",
            "out_time=N/A",
            "out_time_us=-1",
            "out_time_us=NaN",
            "out_time_us=inf",
            "out_time=00:99:00.000000",
            "out_time=not-a-time",
            "out_time_ms=12x",
            "out_time_m=12",
        ] {
            assert_eq!(parse_ffmpeg_progress_line(line, 10_000), None, "{line}");
        }
        let long = format!("out_time_us={}", "1".repeat(5000));
        assert_eq!(parse_ffmpeg_progress_line(&long, 10_000), None);
        assert_eq!(parse_ffmpeg_progress_line("out_time_us=2500000", 0), None);
    }

    #[test]
    fn clamps_long_tails_below_completion() {
        assert_eq!(
            parse_ffmpeg_progress_line("out_time_us=20000000", 10_000),
            Some(0.999)
        );
        assert_eq!(
            parse_ffmpeg_progress_line("out_time=00:00:00.000000", 10_000),
            Some(0.0)
        );
    }

    #[test]
    fn stage_mapping_is_monotonic_across_boundaries_and_retries() {
        let mut map = ProgressMap::new(Stage::Probe.base());
        assert!((map.stage(Stage::Probe, 0.5) - 0.06).abs() < 1.0e-9);
        let before_retry = map.stage(Stage::Transcode, 0.8);
        assert!((before_retry - (0.55 + 0.4 * 0.8)).abs() < 1.0e-9);
        // A retry restarts the stage fraction at zero.
        assert_eq!(map.stage(Stage::Transcode, 0.0), before_retry);
        assert_eq!(map.stage(Stage::Transcode, 0.1), before_retry);
        assert_eq!(map.observe(1.0), 1.0);
        assert_eq!(map.observe(0.5), 1.0);
    }

    #[test]
    fn stage_boundaries_are_contiguous() {
        assert_eq!(Stage::Probe.end(), Stage::Keyframes.base());
        assert_eq!(Stage::Keyframes.end(), Stage::WaveformPcm.base());
        assert_eq!(Stage::WaveformPcm.end(), Stage::SpectrumPcm.base());
        assert_eq!(Stage::SpectrumPcm.end(), Stage::Spectrum.base());
        assert_eq!(Stage::Spectrum.end(), Stage::Transcode.base());
        assert_eq!(Stage::Transcode.end(), Stage::Finalize.base());
        assert_eq!(Stage::Finalize.end(), 1.0);
    }
}
