//! Offline STFT spectrum generation with multi-level uint8 tiles.

use std::path::Path;

use rustfft::FftPlanner;
use rustfft::num_complex::Complex;
use serde::Serialize;

use crate::error::AppError;

/// Aegisub FFTW quality 3: 2 << 9 samples per transform.
pub const FFT_SIZE: usize = 1024;
/// Aegisub FFTW quality 3: 2^6 source samples between transforms.
pub const HOP_SIZE: usize = 64;
/// Linear bins including DC and excluding Nyquist.
pub const BIN_COUNT: usize = FFT_SIZE / 2;
/// Columns per tile.
pub const TILE_COLUMNS: usize = 512;
/// Tile format version; clients use it to invalidate cached tiles.
pub const FORMAT_VERSION: u32 = 3;

/// One spectrum zoom level.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SpectrumLevel {
    /// Milliseconds represented by one column.
    pub ms_per_column: f64,
    /// Total columns.
    pub columns: u32,
    /// Columns per tile.
    pub tile_columns: u32,
    /// Number of tiles.
    pub tile_count: u32,
}

/// Spectrum manifest written next to the tiles.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SpectrumManifest {
    /// Duration ms.
    pub duration_ms: i64,
    /// Sample rate.
    pub sample_rate: u32,
    /// FFT size.
    pub fft_size: u32,
    /// Hop size.
    pub hop_size: u32,
    /// Frequency bins.
    pub bin_count: u32,
    /// Zoom levels.
    pub levels: Vec<SpectrumLevel>,
    /// Format version.
    pub version: u32,
}

const LEVEL_FACTORS: [u32; 3] = [1, 4, 16];

fn bin_indices() -> Vec<usize> {
    (0..BIN_COUNT).collect()
}

#[expect(
    clippy::cast_sign_loss,
    reason = "the normalized value is clamped to a non-negative range"
)]
fn quantize(value: f32) -> u8 {
    let normalized = ((value.clamp(0.0, 1.0)) * 255.0).round();
    #[expect(
        clippy::cast_possible_truncation,
        reason = "normalized value is clamped to 0..255"
    )]
    {
        normalized as u8
    }
}

fn check_cancel(cancel: Option<&tokio_util::sync::CancellationToken>) -> Result<(), AppError> {
    if cancel.is_some_and(tokio_util::sync::CancellationToken::is_cancelled) {
        return Err(AppError::Media("media job cancelled".to_owned()));
    }
    Ok(())
}

fn compute_base(
    samples: &[i16],
    bins: &[usize],
    cancel: Option<&tokio_util::sync::CancellationToken>,
    mut progress: Option<&mut dyn FnMut(f64)>,
) -> Result<Vec<u8>, AppError> {
    let frame_count = samples.len().div_ceil(HOP_SIZE).max(1);
    let mut planner = FftPlanner::<f32>::new();
    let fft = planner.plan_fft_forward(FFT_SIZE);
    let mut buffer = vec![Complex::new(0.0_f32, 0.0_f32); FFT_SIZE];
    let fft_len = f32::from(u16::try_from(FFT_SIZE).unwrap_or(1024));
    let scale_factor = 9.0 / (2.0 * fft_len).sqrt();
    let mut output = vec![0_u8; frame_count * BIN_COUNT];
    for frame in 0..frame_count {
        if frame % 64 == 0 {
            check_cancel(cancel)?;
        }
        buffer.fill(Complex::new(0.0, 0.0));
        for (index, output_sample) in buffer.iter_mut().enumerate() {
            let offset = frame * HOP_SIZE + index;
            if offset >= FFT_SIZE / 2 {
                if let Some(sample) = samples.get(offset - FFT_SIZE / 2) {
                    output_sample.re = f32::from(*sample) / 32768.0;
                }
            }
        }
        fft.process(&mut buffer);
        for (bin, &fft_index) in bins.iter().enumerate() {
            let normalized = (buffer[fft_index].norm() * scale_factor + 1.0).log10();
            output[frame * BIN_COUNT + bin] = quantize(normalized);
        }
        if frame % 64 == 63 {
            if let Some(report) = progress.as_mut() {
                #[expect(
                    clippy::cast_precision_loss,
                    reason = "spectrum frame counts are bounded by the media duration"
                )]
                let fraction = 0.75 * (frame + 1) as f64 / frame_count as f64;
                (**report)(fraction);
            }
        }
    }
    if let Some(report) = progress {
        report(0.75);
    }
    Ok(output)
}

fn downsample(base: &[u8], base_columns: usize, factor: usize, columns: usize) -> Vec<u8> {
    let mut output = vec![0_u8; columns * BIN_COUNT];
    if base_columns == 0 {
        return output;
    }
    for column in 0..columns {
        let source = (column * factor).min(base_columns - 1);
        let source_start = source * BIN_COUNT;
        let target_start = column * BIN_COUNT;
        output[target_start..target_start + BIN_COUNT]
            .copy_from_slice(&base[source_start..source_start + BIN_COUNT]);
    }
    output
}

#[expect(
    clippy::too_many_arguments,
    reason = "tile writing shares the level, progress and cancellation context"
)]
fn write_tiles(
    directory: &Path,
    level_index: usize,
    level_columns: usize,
    data: &[u8],
    sample_rate: u32,
    cancel: Option<&tokio_util::sync::CancellationToken>,
    mut progress: Option<&mut dyn FnMut(f64)>,
    completed: &mut usize,
    total_tiles: usize,
) -> Result<SpectrumLevel, AppError> {
    let tile_count = level_columns.div_ceil(TILE_COLUMNS);
    let level_dir = directory.join(level_index.to_string());
    std::fs::create_dir_all(&level_dir)?;
    for tile in 0..tile_count {
        check_cancel(cancel)?;
        let mut bytes = vec![0_u8; TILE_COLUMNS * BIN_COUNT];
        let first = tile * TILE_COLUMNS;
        let count = (level_columns - first).min(TILE_COLUMNS);
        let start = first * BIN_COUNT;
        let end = start + count * BIN_COUNT;
        bytes[..end - start].copy_from_slice(&data[start..end]);
        std::fs::write(level_dir.join(format!("{tile}.bin")), bytes)?;
        *completed += 1;
        if let Some(report) = progress.as_mut() {
            #[expect(
                clippy::cast_precision_loss,
                reason = "spectrum tile counts are bounded by the media duration"
            )]
            let fraction = 0.75 + 0.25 * *completed as f64 / total_tiles.max(1) as f64;
            (**report)(fraction);
        }
    }
    let hop = u32::try_from(HOP_SIZE).unwrap_or(64);
    let factor = f64::from(LEVEL_FACTORS[level_index]);
    Ok(SpectrumLevel {
        ms_per_column: f64::from(hop) * 1000.0 * factor / f64::from(sample_rate),
        columns: u32::try_from(level_columns).unwrap_or(u32::MAX),
        tile_columns: u32::try_from(TILE_COLUMNS).unwrap_or(u32::MAX),
        tile_count: u32::try_from(tile_count).unwrap_or(u32::MAX),
    })
}

/// Generate spectrum tiles from native-rate mono s16le PCM.
///
/// # Errors
///
/// Returns an error when reading/writing fails or the sample rate is invalid.
pub fn generate_blocking(
    pcm: &Path,
    output: &Path,
    sample_rate: u32,
    cancel: Option<&tokio_util::sync::CancellationToken>,
    progress: Option<&dyn Fn(f64)>,
) -> Result<(), AppError> {
    if !(8_000..=192_000).contains(&sample_rate) {
        return Err(AppError::Invalid("invalid spectrum sample rate".to_owned()));
    }
    std::fs::create_dir_all(output)?;
    let bytes = std::fs::read(pcm)?;
    let samples: Vec<i16> = bytes
        .chunks_exact(2)
        .map(|pair| i16::from_le_bytes([pair[0], pair[1]]))
        .collect();
    let duration_ms = i64::try_from(samples.len())
        .unwrap_or(i64::MAX)
        .saturating_mul(1000)
        / i64::from(sample_rate);
    let bins = bin_indices();
    let mut report = |fraction: f64| {
        if let Some(callback) = progress {
            callback(fraction.clamp(0.0, 1.0));
        }
    };
    let base = compute_base(&samples, &bins, cancel, Some(&mut report))?;
    let base_columns = base.len() / BIN_COUNT;
    let total_tiles = LEVEL_FACTORS
        .iter()
        .map(|factor| {
            let factor = usize::try_from(*factor).unwrap_or(1);
            let columns = if base_columns == 0 {
                0
            } else {
                base_columns.div_ceil(factor)
            };
            columns.div_ceil(TILE_COLUMNS)
        })
        .sum::<usize>();
    let mut completed_tiles = 0_usize;
    let mut levels = Vec::with_capacity(LEVEL_FACTORS.len());
    for (index, factor) in LEVEL_FACTORS.iter().enumerate() {
        let factor = usize::try_from(*factor).unwrap_or(1);
        let columns = if base_columns == 0 {
            0
        } else {
            base_columns.div_ceil(factor)
        };
        let data = downsample(&base, base_columns, factor, columns);
        levels.push(write_tiles(
            output,
            index,
            columns,
            &data,
            sample_rate,
            cancel,
            Some(&mut report),
            &mut completed_tiles,
            total_tiles,
        )?);
    }
    report(1.0);
    let manifest = SpectrumManifest {
        duration_ms,
        sample_rate,
        fft_size: u32::try_from(FFT_SIZE).unwrap_or(u32::MAX),
        hop_size: u32::try_from(HOP_SIZE).unwrap_or(u32::MAX),
        bin_count: u32::try_from(BIN_COUNT).unwrap_or(u32::MAX),
        levels,
        version: FORMAT_VERSION,
    };
    let encoded = serde_json::to_vec_pretty(&manifest)
        .map_err(|err| AppError::internal(format!("spectrum manifest JSON: {err}")))?;
    std::fs::write(output.join("manifest.json"), encoded)?;
    Ok(())
}

/// Generate spectrum tiles on a blocking thread.
///
/// # Errors
///
/// Returns an error when generation fails or the task panics.
pub async fn generate(
    pcm: std::path::PathBuf,
    output: std::path::PathBuf,
    sample_rate: u32,
    cancel: Option<tokio_util::sync::CancellationToken>,
    progress: Option<tokio::sync::mpsc::Sender<f64>>,
) -> Result<(), AppError> {
    tokio::task::spawn_blocking(move || {
        let report = |fraction: f64| {
            if let Some(sender) = &progress {
                let _ = sender.try_send(fraction);
            }
        };
        generate_blocking(&pcm, &output, sample_rate, cancel.as_ref(), Some(&report))
    })
    .await
    .map_err(|err| AppError::internal(format!("spectrum task failed: {err}")))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn generates_native_high_resolution_tiles() {
        let root =
            std::env::temp_dir().join(format!("subweb-spectrum-test-{}", uuid::Uuid::new_v4()));
        let pcm = root.join("pcm.raw");
        let output = root.join("spectrum");
        std::fs::create_dir_all(&root).expect("create test directory");
        let samples = (0..48_000_u32)
            .map(|index| {
                if (index / 32) % 2 == 0 {
                    8_000_i16
                } else {
                    -8_000_i16
                }
            })
            .flat_map(i16::to_le_bytes)
            .collect::<Vec<_>>();
        std::fs::write(&pcm, samples).expect("write test PCM");

        generate_blocking(&pcm, &output, 48_000, None, None).expect("generate spectrum");

        let manifest: serde_json::Value = serde_json::from_slice(
            &std::fs::read(output.join("manifest.json")).expect("read manifest"),
        )
        .expect("parse manifest");
        assert_eq!(manifest["fftSize"], FFT_SIZE);
        assert_eq!(manifest["hopSize"], HOP_SIZE);
        assert_eq!(manifest["binCount"], BIN_COUNT);
        assert_eq!(manifest["version"], FORMAT_VERSION);
        let base_ms = manifest["levels"][0]["msPerColumn"]
            .as_f64()
            .expect("base column duration");
        assert!((base_ms - 64.0 / 48.0).abs() < 1.0e-9);
        assert!(
            (manifest["levels"][1]["msPerColumn"]
                .as_f64()
                .expect("level 1")
                - base_ms * 4.0)
                .abs()
                < 1.0e-9
        );
        assert!(
            (manifest["levels"][2]["msPerColumn"]
                .as_f64()
                .expect("level 2")
                - base_ms * 16.0)
                .abs()
                < 1.0e-9
        );
        assert_eq!(
            std::fs::metadata(output.join("0/0.bin"))
                .expect("read tile metadata")
                .len(),
            u64::try_from(TILE_COLUMNS * BIN_COUNT).expect("tile size")
        );
        let bins = bin_indices();
        assert_eq!(bins.first(), Some(&0));
        assert_eq!(bins.last(), Some(&(FFT_SIZE / 2 - 1)));
        assert!(bins.windows(2).all(|pair| pair[1] == pair[0] + 1));

        std::fs::remove_dir_all(root).expect("remove test directory");
    }

    #[test]
    fn reports_monotonic_work_progress() {
        let root =
            std::env::temp_dir().join(format!("subweb-spectrum-progress-{}", uuid::Uuid::new_v4()));
        let pcm = root.join("pcm.raw");
        let output = root.join("spectrum");
        std::fs::create_dir_all(&root).expect("create test directory");
        let samples = (0..96_000_u32)
            .map(|index| i16::try_from(index % 2000).unwrap_or(0))
            .flat_map(i16::to_le_bytes)
            .collect::<Vec<_>>();
        std::fs::write(&pcm, samples).expect("write test PCM");

        let values = std::cell::RefCell::new(Vec::new());
        generate_blocking(
            &pcm,
            &output,
            48_000,
            None,
            Some(&|fraction| values.borrow_mut().push(fraction)),
        )
        .expect("generate spectrum");

        let values = values.into_inner();
        assert!(values.len() > 2, "progress should expose multiple samples");
        assert!(values.windows(2).all(|pair| pair[0] <= pair[1]));
        assert_eq!(values.last().copied(), Some(1.0));

        std::fs::remove_dir_all(root).expect("remove test directory");
    }
}
