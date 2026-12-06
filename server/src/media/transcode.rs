//! HLS transcoding, profile-driven renditions and real encoder probing.

use std::fmt::Write as _;
use std::path::Path;
use std::time::Duration;

use serde::{Deserialize, Serialize};

use crate::config::{AppConfig, TranscoderBackend};
use crate::error::AppError;
use crate::models::{QsvLowPower, TranscodeProfile};

use super::probe::ProbeResult;
use super::{run_command, run_command_with_progress, sanitize_message};

/// Selected encoder backend.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Encoder {
    /// NVIDIA NVENC.
    Nvenc,
    /// Intel Quick Sync.
    Qsv,
    /// VAAPI.
    Vaapi,
    /// Software x264.
    Cpu,
}

impl Encoder {
    /// Stable identifier.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Nvenc => "nvenc",
            Self::Qsv => "qsv",
            Self::Vaapi => "vaapi",
            Self::Cpu => "cpu",
        }
    }
}

/// Encoder plus the actual QSV low-power decision.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct EncoderSelection {
    /// Encoder.
    pub encoder: Encoder,
    /// Whether `-low_power 1` will be passed for QSV.
    pub qsv_low_power: bool,
}

/// Result of one HLS encode attempt.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EncodedHls {
    /// Actual encoder.
    pub backend: Encoder,
    /// Whether low-power QSV was actually used.
    pub qsv_low_power: bool,
    /// Whether the input was decoded by a hardware decoder.
    pub hardware_decode: bool,
    /// Rendition names written to disk.
    pub renditions: Vec<String>,
}

struct Rendition {
    name: String,
    height: i64,
    video_kbps: i64,
    maxrate_kbps: i64,
    bufsize_kbps: i64,
}

/// Resolve the effective policy: explicit profile values win; `auto` inherits
/// the deployment default from `QSV_LOW_POWER`.
#[must_use]
pub const fn effective_qsv_policy(profile: QsvLowPower, env: QsvLowPower) -> QsvLowPower {
    match profile {
        QsvLowPower::Auto => env,
        explicit => explicit,
    }
}

fn requested_encoder(backend: TranscoderBackend) -> Vec<Encoder> {
    match backend {
        TranscoderBackend::Auto => {
            vec![Encoder::Nvenc, Encoder::Qsv, Encoder::Vaapi, Encoder::Cpu]
        }
        TranscoderBackend::Nvenc => vec![Encoder::Nvenc],
        TranscoderBackend::Qsv => vec![Encoder::Qsv],
        TranscoderBackend::Vaapi => vec![Encoder::Vaapi],
        TranscoderBackend::Cpu => vec![Encoder::Cpu],
    }
}

/// Probe one backend with a real one-frame encode.
///
/// # Errors
///
/// Returns a media error when `FFmpeg` fails or the encoder is unavailable.
pub async fn probe_encoder(
    config: &AppConfig,
    encoder: Encoder,
    qsv_low_power: bool,
    timeout: Duration,
    cancel: Option<&tokio_util::sync::CancellationToken>,
) -> Result<(), AppError> {
    let mut args = vec![
        "-hide_banner".to_owned(),
        "-v".to_owned(),
        "error".to_owned(),
    ];
    if encoder == Encoder::Vaapi {
        args.extend(["-vaapi_device".to_owned(), "/dev/dri/renderD128".to_owned()]);
    }
    args.extend([
        "-f".to_owned(),
        "lavfi".to_owned(),
        "-i".to_owned(),
        "color=c=black:s=128x72:r=1".to_owned(),
        "-frames:v".to_owned(),
        "1".to_owned(),
    ]);
    match encoder {
        Encoder::Nvenc => args.extend([
            "-c:v".to_owned(),
            "h264_nvenc".to_owned(),
            "-f".to_owned(),
            "null".to_owned(),
            "-".to_owned(),
        ]),
        Encoder::Qsv => {
            args.extend([
                "-pix_fmt".to_owned(),
                "nv12".to_owned(),
                "-c:v".to_owned(),
                "h264_qsv".to_owned(),
            ]);
            if qsv_low_power {
                args.extend(["-low_power".to_owned(), "1".to_owned()]);
            }
            args.extend(["-f".to_owned(), "null".to_owned(), "-".to_owned()]);
        }
        Encoder::Vaapi => args.extend([
            "-vf".to_owned(),
            "format=nv12,hwupload".to_owned(),
            "-c:v".to_owned(),
            "h264_vaapi".to_owned(),
            "-f".to_owned(),
            "null".to_owned(),
            "-".to_owned(),
        ]),
        Encoder::Cpu => args.extend([
            "-c:v".to_owned(),
            "libx264".to_owned(),
            "-preset".to_owned(),
            "fast".to_owned(),
            "-pix_fmt".to_owned(),
            "yuv420p".to_owned(),
            "-f".to_owned(),
            "null".to_owned(),
            "-".to_owned(),
        ]),
    }
    tracing::debug!(program = %config.ffmpeg_path, args = ?args, "ffmpeg encoder probe");
    let output = run_command(&config.ffmpeg_path, &args, timeout, cancel).await?;
    if output.status.success() {
        Ok(())
    } else {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let label = if qsv_low_power {
            "qsv-low-power"
        } else {
            encoder.as_str()
        };
        Err(AppError::Media(format!(
            "{label} probe failed: {}",
            sanitize_message(stderr.lines().last().unwrap_or("no stderr"))
        )))
    }
}

async fn probe_qsv_policy(
    config: &AppConfig,
    policy: QsvLowPower,
    timeout: Duration,
    cancel: Option<&tokio_util::sync::CancellationToken>,
) -> Result<EncoderSelection, AppError> {
    match policy {
        QsvLowPower::Off => {
            probe_encoder(config, Encoder::Qsv, false, timeout, cancel).await?;
            Ok(EncoderSelection {
                encoder: Encoder::Qsv,
                qsv_low_power: false,
            })
        }
        QsvLowPower::On => {
            probe_encoder(config, Encoder::Qsv, true, timeout, cancel).await?;
            Ok(EncoderSelection {
                encoder: Encoder::Qsv,
                qsv_low_power: true,
            })
        }
        QsvLowPower::Auto => match probe_encoder(config, Encoder::Qsv, true, timeout, cancel).await
        {
            Ok(()) => Ok(EncoderSelection {
                encoder: Encoder::Qsv,
                qsv_low_power: true,
            }),
            Err(low_power_error) => {
                tracing::info!(
                    %low_power_error,
                    "QSV low_power probe failed; trying normal h264_qsv"
                );
                probe_encoder(config, Encoder::Qsv, false, timeout, cancel).await?;
                Ok(EncoderSelection {
                    encoder: Encoder::Qsv,
                    qsv_low_power: false,
                })
            }
        },
    }
}

/// Select an encoder and QSV low-power mode by probing real encodes.
///
/// `policy` is the effective profile/deployment policy.
///
/// # Errors
///
/// Returns an error when an explicitly requested backend or required low-power
/// mode is unavailable.
pub async fn select_encoder(
    config: &AppConfig,
    policy: QsvLowPower,
    timeout: Duration,
    cancel: Option<&tokio_util::sync::CancellationToken>,
) -> Result<EncoderSelection, AppError> {
    let candidates = requested_encoder(config.transcoder_backend);
    let probe_timeout = timeout.min(Duration::from_secs(30));
    let mut failures = Vec::new();
    for encoder in candidates {
        if encoder == Encoder::Qsv {
            match probe_qsv_policy(config, policy, probe_timeout, cancel).await {
                Ok(selection) => return Ok(selection),
                Err(error) => {
                    if policy == QsvLowPower::On {
                        return Err(error);
                    }
                    if config.transcoder_backend == TranscoderBackend::Qsv {
                        return Err(error);
                    }
                    failures.push(error.to_string());
                    tracing::info!(%error, "QSV unavailable; continuing with next backend");
                }
            }
            continue;
        }
        match probe_encoder(config, encoder, false, probe_timeout, cancel).await {
            Ok(()) => {
                return Ok(EncoderSelection {
                    encoder,
                    qsv_low_power: false,
                });
            }
            Err(error) => {
                if config.transcoder_backend != TranscoderBackend::Auto {
                    return Err(error);
                }
                if encoder != Encoder::Cpu {
                    failures.push(error.to_string());
                    tracing::info!(backend = encoder.as_str(), %error, "encoder probe failed");
                }
            }
        }
    }
    if config.transcoder_backend == TranscoderBackend::Auto {
        tracing::info!(
            attempted = failures.len(),
            "hardware encoders unavailable; using CPU"
        );
        Ok(EncoderSelection {
            encoder: Encoder::Cpu,
            qsv_low_power: false,
        })
    } else {
        Err(AppError::Media(
            "requested hardware encoder is unavailable".to_owned(),
        ))
    }
}

fn rendition_name(height: i64) -> String {
    format!("{height}p")
}

fn renditions(profile: &TranscodeProfile, source_height: i64) -> Vec<Rendition> {
    let mut chosen: Vec<Rendition> = profile
        .renditions
        .iter()
        .filter(|rendition| rendition.height <= source_height)
        .map(|rendition| Rendition {
            name: rendition_name(rendition.height),
            height: rendition.height,
            video_kbps: rendition.video_kbps,
            maxrate_kbps: rendition.maxrate_kbps,
            bufsize_kbps: rendition.bufsize_kbps,
        })
        .collect();
    chosen.sort_by_key(|rendition| std::cmp::Reverse(rendition.height));
    if chosen.is_empty() {
        // Never upscale: use the smallest profile rendition but clamp its
        // height to the source. Bitrate parameters stay as the admin set them.
        if let Some(lowest) = profile
            .renditions
            .iter()
            .min_by_key(|rendition| rendition.height)
        {
            let even_source = (source_height - source_height % 2).max(2);
            let height = lowest.height.min(even_source);
            chosen.push(Rendition {
                name: if height == lowest.height {
                    rendition_name(height)
                } else {
                    "source".to_owned()
                },
                height,
                video_kbps: lowest.video_kbps,
                maxrate_kbps: lowest.maxrate_kbps,
                bufsize_kbps: lowest.bufsize_kbps,
            });
        }
    }
    chosen
}

fn video_codec_args(encoder: Encoder, qsv_low_power: bool, hardware_decoded: bool) -> Vec<String> {
    match encoder {
        Encoder::Cpu => vec![
            "-c:v".to_owned(),
            "libx264".to_owned(),
            "-preset".to_owned(),
            "fast".to_owned(),
            "-profile:v".to_owned(),
            "main".to_owned(),
            "-pix_fmt".to_owned(),
            "yuv420p".to_owned(),
        ],
        Encoder::Nvenc => vec![
            "-c:v".to_owned(),
            "h264_nvenc".to_owned(),
            "-preset".to_owned(),
            "p4".to_owned(),
            "-rc".to_owned(),
            "vbr".to_owned(),
            "-pix_fmt".to_owned(),
            "yuv420p".to_owned(),
        ],
        Encoder::Qsv => {
            let mut args = vec![
                "-c:v".to_owned(),
                "h264_qsv".to_owned(),
                "-preset".to_owned(),
                "fast".to_owned(),
            ];
            if !hardware_decoded {
                args.extend(["-pix_fmt".to_owned(), "nv12".to_owned()]);
            }
            if qsv_low_power {
                args.extend(["-low_power".to_owned(), "1".to_owned()]);
            }
            args
        }
        Encoder::Vaapi => vec![
            "-c:v".to_owned(),
            "h264_vaapi".to_owned(),
            "-rc_mode".to_owned(),
            "VBR".to_owned(),
        ],
    }
}

fn hardware_decode_args(encoder: Encoder, codec: &str) -> Vec<String> {
    let name = match (encoder, codec) {
        (Encoder::Nvenc, "h264") => Some("h264_cuvid"),
        (Encoder::Nvenc, "hevc") => Some("hevc_cuvid"),
        (Encoder::Qsv, "h264") => Some("h264_qsv"),
        (Encoder::Qsv, "hevc") => Some("hevc_qsv"),
        _ => None,
    };
    if let Some(name) = name {
        let acceleration = match encoder {
            Encoder::Nvenc => "cuda",
            Encoder::Qsv => "qsv",
            _ => return Vec::new(),
        };
        let mut args = vec![
            "-hwaccel".to_owned(),
            acceleration.to_owned(),
            "-hwaccel_output_format".to_owned(),
            acceleration.to_owned(),
        ];
        if encoder == Encoder::Qsv {
            args.extend([
                "-hwaccel_device".to_owned(),
                "/dev/dri/renderD128".to_owned(),
            ]);
        }
        args.extend(["-c:v".to_owned(), name.to_owned()]);
        return args;
    }
    if encoder == Encoder::Vaapi {
        return vec![
            "-vaapi_device".to_owned(),
            "/dev/dri/renderD128".to_owned(),
            "-hwaccel".to_owned(),
            "vaapi".to_owned(),
            "-hwaccel_output_format".to_owned(),
            "vaapi".to_owned(),
        ];
    }
    Vec::new()
}

fn color_conversion(probe: &ProbeResult) -> String {
    let inputs = color_inputs(probe);
    let hdr = matches!(probe.color_transfer.as_str(), "smpte2084" | "arib-std-b67");
    if hdr {
        return format!(
            "zscale=transfer=linear:primaries=bt709:matrix=bt709:range=limited{inputs},\
             format=gbrpf32le,tonemap=hable:desat=0,\
             zscale=transferin=linear:primariesin=bt709:matrixin=bt709:\
             transfer=bt709:primaries=bt709:matrix=bt709:range=limited:dither=error_diffusion"
        );
    }
    format!(
        "zscale=transfer=bt709:primaries=bt709:matrix=bt709:range=limited:\
         dither=error_diffusion{inputs}"
    )
}

fn color_inputs(probe: &ProbeResult) -> String {
    let mut output = String::new();
    let standard = if probe.height < 720 {
        "smpte170m"
    } else {
        "bt709"
    };
    for (key, value, fallback) in [
        ("matrixin", probe.color_space.as_str(), standard),
        ("transferin", probe.color_transfer.as_str(), "bt709"),
        ("primariesin", probe.color_primaries.as_str(), standard),
    ] {
        let value = if value.is_empty() || matches!(value, "unknown" | "unspecified") {
            fallback
        } else {
            value
        };
        if value
            .chars()
            .all(|ch| ch.is_ascii_lowercase() || ch.is_ascii_digit() || ch == '-')
        {
            let _ = write!(output, ":{key}={value}");
        }
    }
    match probe.color_range.as_str() {
        "pc" => output.push_str(":rangein=full"),
        _ => output.push_str(":rangein=limited"),
    }
    output
}

#[expect(
    clippy::too_many_lines,
    reason = "one linear ffmpeg argument builder is easier to audit"
)]
fn build_hls_args(
    config: &AppConfig,
    selection: EncoderSelection,
    profile: &TranscodeProfile,
    source: &Path,
    output: &Path,
    probe: &ProbeResult,
    hardware_decode: bool,
) -> Result<(Vec<String>, Vec<Rendition>), AppError> {
    let renditions = renditions(profile, probe.height);
    if renditions.is_empty() {
        return Err(AppError::Media(
            "transcoding profile has no usable rendition".to_owned(),
        ));
    }
    let count = renditions.len();
    let mut args = vec![
        "-y".to_owned(),
        "-hide_banner".to_owned(),
        "-nostdin".to_owned(),
        "-loglevel".to_owned(),
        "error".to_owned(),
        "-progress".to_owned(),
        "pipe:1".to_owned(),
        "-nostats".to_owned(),
    ];
    let decode_args = if hardware_decode {
        hardware_decode_args(selection.encoder, &probe.codec)
    } else {
        Vec::new()
    };
    let hardware_decoded = !decode_args.is_empty();
    args.extend(decode_args);
    if selection.encoder == Encoder::Vaapi && !hardware_decoded {
        args.extend(["-vaapi_device".to_owned(), "/dev/dri/renderD128".to_owned()]);
    }
    args.extend(["-i".to_owned(), source.to_string_lossy().into_owned()]);

    let color_conversion = color_conversion(probe);
    let split_input = if hardware_decoded {
        "[decoded]"
    } else {
        "[0:v]"
    };
    let mut filters = String::new();
    if hardware_decoded {
        filters.push_str("[0:v]hwdownload,format=nv12[decoded];");
    }
    let _ = write!(filters, "{split_input}split={count}");
    for index in 0..count {
        let _ = write!(filters, "[v{index}]");
    }
    for (index, rendition) in renditions.iter().enumerate() {
        let _ = write!(
            filters,
            ";[v{index}]{color_conversion},scale=-2:{},format=nv12",
            rendition.height
        );
        if selection.encoder == Encoder::Vaapi
            || (selection.encoder == Encoder::Qsv && hardware_decoded)
        {
            let _ = write!(filters, ",hwupload[vout{index}]");
        } else {
            let _ = write!(filters, "[vout{index}]");
        }
    }
    args.extend(["-filter_complex".to_owned(), filters]);
    for index in 0..count {
        args.extend(["-map".to_owned(), format!("[vout{index}]")]);
    }
    let has_audio = !probe.tracks.is_empty();
    if has_audio {
        for _ in 0..count {
            args.extend(["-map".to_owned(), "0:a:0".to_owned()]);
        }
    }
    args.extend(video_codec_args(
        selection.encoder,
        selection.qsv_low_power,
        hardware_decoded,
    ));
    args.extend([
        "-color_primaries".to_owned(),
        "bt709".to_owned(),
        "-color_trc".to_owned(),
        "bt709".to_owned(),
        "-colorspace".to_owned(),
        "bt709".to_owned(),
        "-color_range".to_owned(),
        "tv".to_owned(),
    ]);
    for (index, rendition) in renditions.iter().enumerate() {
        args.extend([
            format!("-b:v:{index}"),
            format!("{}k", rendition.video_kbps),
            format!("-maxrate:v:{index}"),
            format!("{}k", rendition.maxrate_kbps),
            format!("-bufsize:v:{index}"),
            format!("{}k", rendition.bufsize_kbps),
        ]);
    }
    let fps = if probe.fps > 0.0 {
        #[expect(
            clippy::cast_possible_truncation,
            reason = "frame rates are bounded small values"
        )]
        let rounded = probe.fps.round() as i64;
        rounded.max(1)
    } else {
        25
    };
    let gop = (fps * i64::from(config.hls_segment_secs)).max(1);
    for index in 0..count {
        args.extend([
            format!("-g:v:{index}"),
            gop.to_string(),
            format!("-keyint_min:v:{index}"),
            gop.to_string(),
        ]);
    }
    args.extend(["-sc_threshold".to_owned(), "0".to_owned()]);
    if has_audio {
        args.extend([
            "-c:a".to_owned(),
            "aac".to_owned(),
            "-b:a".to_owned(),
            format!("{}k", profile.audio_kbps),
            "-ac".to_owned(),
            "2".to_owned(),
        ]);
    }
    let mut variant_map = String::new();
    for (index, rendition) in renditions.iter().enumerate() {
        if !variant_map.is_empty() {
            variant_map.push(' ');
        }
        if has_audio {
            let _ = write!(variant_map, "v:{index},a:{index},name:{}", rendition.name);
        } else {
            let _ = write!(variant_map, "v:{index},name:{}", rendition.name);
        }
    }
    args.extend([
        "-f".to_owned(),
        "hls".to_owned(),
        "-hls_time".to_owned(),
        config.hls_segment_secs.to_string(),
        "-hls_playlist_type".to_owned(),
        "vod".to_owned(),
        "-hls_segment_type".to_owned(),
        "fmp4".to_owned(),
        "-hls_fmp4_init_filename".to_owned(),
        "init.mp4".to_owned(),
        "-hls_flags".to_owned(),
        "independent_segments".to_owned(),
        "-master_pl_name".to_owned(),
        "master.m3u8".to_owned(),
        "-var_stream_map".to_owned(),
        variant_map,
        "-hls_segment_filename".to_owned(),
        output.join("%v/seg%05d.m4s").to_string_lossy().into_owned(),
        output.join("%v/stream.m3u8").to_string_lossy().into_owned(),
    ]);
    for rendition in &renditions {
        std::fs::create_dir_all(output.join(&rendition.name))?;
    }
    Ok((args, renditions))
}

/// Encode multi-bitrate fMP4 HLS with one profile snapshot.
///
/// # Errors
///
/// Returns an error when ffmpeg fails or the profile has no renditions.
#[expect(
    clippy::too_many_arguments,
    reason = "transcoding needs the encoder, profile, source, output, probe and cancellation context"
)]
pub async fn encode_hls(
    config: &AppConfig,
    selection: EncoderSelection,
    profile: &TranscodeProfile,
    source: &Path,
    output: &Path,
    probe: &ProbeResult,
    timeout: Duration,
    cancel: Option<&tokio_util::sync::CancellationToken>,
    hardware_decode: bool,
    progress: Option<tokio::sync::mpsc::Sender<f64>>,
) -> Result<EncodedHls, AppError> {
    std::fs::create_dir_all(output)?;
    let (args, renditions) = build_hls_args(
        config,
        selection,
        profile,
        source,
        output,
        probe,
        hardware_decode,
    )?;
    let actual_hardware_decode =
        hardware_decode && !hardware_decode_args(selection.encoder, &probe.codec).is_empty();
    let names_for_log = renditions
        .iter()
        .map(|rendition| format!("{}={}k", rendition.name, rendition.video_kbps))
        .collect::<Vec<_>>()
        .join(",");
    tracing::info!(
        backend = selection.encoder.as_str(),
        qsv_low_power = selection.qsv_low_power,
        hardware_decode = actual_hardware_decode,
        profile = %profile.name,
        audio_kbps = profile.audio_kbps,
        segment_secs = config.hls_segment_secs,
        renditions = %names_for_log,
        "starting HLS transcode"
    );
    tracing::debug!(program = %config.ffmpeg_path, args = ?args, "ffmpeg HLS command");
    run_command_with_progress(
        &config.ffmpeg_path,
        &args,
        timeout,
        cancel,
        probe.duration_ms,
        progress,
    )
    .await?;
    let names = renditions
        .iter()
        .map(|rendition| rendition.name.clone())
        .collect::<Vec<_>>();
    let low_power = selection.encoder == Encoder::Qsv && selection.qsv_low_power;
    let ready = serde_json::json!({
        "backend": selection.encoder.as_str(),
        "qsvLowPower": low_power,
        "hardwareDecode": actual_hardware_decode,
        "profileId": profile.id,
        "profileName": profile.name,
        "audioKbps": profile.audio_kbps,
        "renditions": names,
        "segmentSeconds": config.hls_segment_secs,
    });
    std::fs::write(
        output.join("ready.json"),
        serde_json::to_vec_pretty(&ready).unwrap_or_default(),
    )?;
    Ok(EncodedHls {
        backend: selection.encoder,
        qsv_low_power: low_power,
        hardware_decode: actual_hardware_decode,
        renditions: names,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{AudioTrackInfo, QsvLowPower, TranscodeRendition};

    fn profile() -> TranscodeProfile {
        TranscodeProfile {
            id: "p".to_owned(),
            name: "test".to_owned(),
            description: String::new(),
            enabled: true,
            sort_order: 0,
            renditions: vec![
                TranscodeRendition {
                    height: 1080,
                    video_kbps: 8000,
                    maxrate_kbps: 8800,
                    bufsize_kbps: 16000,
                },
                TranscodeRendition {
                    height: 720,
                    video_kbps: 4000,
                    maxrate_kbps: 4400,
                    bufsize_kbps: 8000,
                },
                TranscodeRendition {
                    height: 360,
                    video_kbps: 800,
                    maxrate_kbps: 880,
                    bufsize_kbps: 1600,
                },
            ],
            audio_kbps: 128,
            audience_max: 8,
            qsv_low_power: QsvLowPower::Auto,
            is_builtin: true,
            created_at: 0,
            updated_at: 0,
        }
    }

    fn probe() -> ProbeResult {
        ProbeResult {
            duration_ms: 4000,
            width: 1920,
            height: 1080,
            fps: 25.0,
            rotation: 0,
            codec: "h264".to_owned(),
            color_space: "bt2020nc".to_owned(),
            color_transfer: "smpte2084".to_owned(),
            color_primaries: "bt2020".to_owned(),
            color_range: "tv".to_owned(),
            tracks: vec![AudioTrackInfo {
                index: 1,
                language: "und".to_owned(),
                codec: "aac".to_owned(),
                channels: 2,
                sample_rate: 48_000,
            }],
        }
    }

    #[test]
    fn filters_renditions_and_never_upscales() {
        let profile = profile();
        assert_eq!(
            renditions(&profile, 1080)
                .iter()
                .map(|r| r.height)
                .collect::<Vec<_>>(),
            vec![1080, 720, 360]
        );
        assert_eq!(
            renditions(&profile, 720)
                .iter()
                .map(|r| r.height)
                .collect::<Vec<_>>(),
            vec![720, 360]
        );
        let low = renditions(&profile, 200);
        assert_eq!(low.len(), 1);
        assert_eq!(low[0].height, 200);
        assert_eq!(low[0].name, "source");
    }

    #[test]
    fn builds_profile_bitrates_and_low_power() {
        let config = AppConfig::from_env().expect("config");
        let selection = EncoderSelection {
            encoder: Encoder::Qsv,
            qsv_low_power: true,
        };
        let output = std::env::temp_dir().join("subweb-args");
        let (args, renditions) = build_hls_args(
            &config,
            selection,
            &profile(),
            Path::new("source.mp4"),
            &output,
            &probe(),
            true,
        )
        .expect("args");
        assert!(args.iter().any(|arg| arg == "-low_power"));
        assert!(args.windows(2).any(|w| w == ["-c:v", "h264_qsv"]));
        assert!(args.windows(2).any(|w| w == ["-hwaccel", "qsv"]));
        assert!(args.iter().any(|arg| arg.contains("hwdownload")));
        assert!(args.iter().any(|arg| arg.contains("tonemap=hable")));
        assert!(args.iter().any(|arg| arg.contains("transferin=smpte2084")));
        assert!(args.windows(2).any(|w| w == ["-colorspace", "bt709"]));
        assert!(args.windows(2).any(|w| w == ["-preset", "fast"]));
        assert!(args.windows(2).any(|w| w == ["-b:v:0", "8000k"]));
        assert!(args.windows(2).any(|w| w == ["-maxrate:v:1", "4400k"]));
        assert!(args.windows(2).any(|w| w == ["-bufsize:v:2", "1600k"]));
        assert!(args.windows(2).any(|w| w == ["-b:a", "128k"]));
        assert_eq!(renditions.len(), 3);
        assert!(args.iter().any(|arg| arg.contains("720p")));
    }

    #[test]
    fn qsv_policy_resolution() {
        assert_eq!(
            effective_qsv_policy(QsvLowPower::Auto, QsvLowPower::On),
            QsvLowPower::On
        );
        assert_eq!(
            effective_qsv_policy(QsvLowPower::Off, QsvLowPower::On),
            QsvLowPower::Off
        );
        assert_eq!(
            effective_qsv_policy(QsvLowPower::On, QsvLowPower::Off),
            QsvLowPower::On
        );
    }
}
