//! Database-driven media worker: probe, keyframes, PCM, spectrum and HLS.

use std::future::Future;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde_json::Value;
use sqlx::Row;
use tokio::sync::Semaphore;
use tokio::task::JoinSet;
use tokio_util::sync::CancellationToken;

use crate::auth::now_ms;
use crate::error::AppError;
use crate::media::probe::ProbeResult;
use crate::media::progress::{ProgressMap, Stage, clamp_fraction};
use crate::media::transcode::{
    EncodedHls, Encoder, effective_qsv_policy, encode_hls, select_encoder,
};
use crate::media::{run_command_checked, run_command_with_progress, sanitize_message, spectrum};
use crate::models::{MediaState, QsvLowPower};
use crate::state::AppState;

const JOB_LEASE_MS: i64 = 6 * 3600 * 1000;

#[derive(Debug, Clone)]
struct JobRow {
    id: String,
    project_id: String,
    asset_id: String,
}

fn media_timeout(state: &AppState) -> Duration {
    Duration::from_secs(state.config.media_timeout_secs)
}

/// Run the worker until shutdown.
///
/// # Errors
///
/// Returns an error when the worker loop fails unexpectedly.
pub async fn run_worker(state: AppState) -> Result<(), AppError> {
    let concurrency = state.config.worker_concurrency;
    let semaphore = Arc::new(Semaphore::new(concurrency));
    let mut tasks: JoinSet<()> = JoinSet::new();
    requeue_stale(&state).await;
    loop {
        if state.shutdown.is_cancelled() {
            break;
        }
        while tasks.len() < concurrency {
            match claim_job(&state).await {
                Ok(Some(job)) => {
                    let worker_state = state.clone();
                    let permit_state = semaphore.clone();
                    let permit = permit_state
                        .acquire_owned()
                        .await
                        .map_err(|err| AppError::internal(format!("worker semaphore: {err}")))?;
                    tasks.spawn(async move {
                        let job_id = job.id.clone();
                        process_job(worker_state.clone(), job).await;
                        worker_state.jobs.remove(&job_id);
                        drop(permit);
                    });
                }
                Ok(None) => break,
                Err(error) => {
                    tracing::error!(%error, "cannot claim media job");
                    break;
                }
            }
        }
        tokio::select! {
            () = state.shutdown.cancelled() => break,
            joined = tasks.join_next(), if !tasks.is_empty() => {
                if let Some(Err(error)) = joined {
                    tracing::error!(%error, "media task panicked");
                }
            }
            () = tokio::time::sleep(Duration::from_millis(750)) => {}
        }
    }
    state.jobs.cancel_all();
    let drain = async { while tasks.join_next().await.is_some() {} };
    if tokio::time::timeout(Duration::from_secs(20), drain)
        .await
        .is_err()
    {
        tracing::warn!("media tasks did not stop within the shutdown timeout");
    }
    Ok(())
}

async fn requeue_stale(state: &AppState) {
    let now = now_ms();
    if let Err(error) = crate::db_query!(
        "UPDATE processing_jobs SET state = 'queued', lease_owner = NULL, lease_expires_at = NULL, \
         updated_at = ? WHERE state = 'running' AND lease_expires_at IS NOT NULL AND lease_expires_at < ?",
    )
    .bind(now)
    .bind(now)
    .execute(&state.db.pool)
    .await
    {
        tracing::warn!(%error, "cannot requeue stale media jobs");
    }
}

async fn claim_job(state: &AppState) -> Result<Option<JobRow>, AppError> {
    let now = now_ms();
    let row = crate::db_query!(
        "SELECT id, project_id, asset_id FROM processing_jobs \
         WHERE state = 'queued' ORDER BY created_at ASC LIMIT 1",
    )
    .fetch_optional(&state.db.pool)
    .await?;
    let Some(row) = row else {
        return Ok(None);
    };
    let id: String = row.try_get("id")?;
    let updated = crate::db_query!(
        "UPDATE processing_jobs SET state = 'running', lease_owner = ?, lease_expires_at = ?, \
         attempts = attempts + 1, updated_at = ? WHERE id = ? AND state = 'queued'",
    )
    .bind(format!("worker-{}", std::process::id()))
    .bind(now + JOB_LEASE_MS)
    .bind(now)
    .bind(&id)
    .execute(&state.db.pool)
    .await?;
    if updated.rows_affected() == 0 {
        return Ok(None);
    }
    Ok(Some(JobRow {
        id,
        project_id: row.try_get("project_id")?,
        asset_id: row.try_get("asset_id")?,
    }))
}

async fn is_cancel_requested(state: &AppState, job_id: &str) -> bool {
    let value: Option<i64> =
        crate::db_query_scalar!("SELECT cancel_requested FROM processing_jobs WHERE id = ?")
            .bind(job_id)
            .fetch_optional(&state.db.pool)
            .await
            .ok()
            .flatten();
    value.is_some_and(|value| value != 0)
}

async fn check_cancel(
    state: &AppState,
    job_id: &str,
    token: &CancellationToken,
) -> Result<(), AppError> {
    if token.is_cancelled() || is_cancel_requested(state, job_id).await {
        Err(AppError::Media("media job cancelled".to_owned()))
    } else {
        Ok(())
    }
}

async fn set_asset_state(
    state: &AppState,
    asset_id: &str,
    media_state: MediaState,
    progress: f64,
) -> Result<(), AppError> {
    crate::db_query!(
        "UPDATE media_assets SET state = ?, progress = ?, updated_at = ? WHERE id = ?"
    )
    .bind(media_state.as_str())
    .bind(progress)
    .bind(now_ms())
    .bind(asset_id)
    .execute(&state.db.pool)
    .await?;
    Ok(())
}

async fn update_progress(
    state: &AppState,
    asset_id: &str,
    job_id: &str,
    progress: f64,
) -> Result<(), AppError> {
    let now = now_ms();
    crate::db_query!("UPDATE media_assets SET progress = ?, updated_at = ? WHERE id = ?")
        .bind(progress)
        .bind(now)
        .bind(asset_id)
        .execute(&state.db.pool)
        .await?;
    crate::db_query!("UPDATE processing_jobs SET progress = ?, updated_at = ? WHERE id = ?")
        .bind(progress)
        .bind(now)
        .bind(job_id)
        .execute(&state.db.pool)
        .await?;
    Ok(())
}

const PROGRESS_MIN_DELTA: f64 = 0.002;
const PROGRESS_MIN_INTERVAL: Duration = Duration::from_millis(250);

/// Throttled, monotonic writer for the user-visible media progress.
struct ProgressReporter<'a> {
    state: &'a AppState,
    asset_id: &'a str,
    job_id: &'a str,
    map: ProgressMap,
    persisted: f64,
    last_write: Instant,
}

impl<'a> ProgressReporter<'a> {
    fn new(state: &'a AppState, asset_id: &'a str, job_id: &'a str, initial: f64) -> Self {
        let initial = clamp_fraction(initial);
        Self {
            state,
            asset_id,
            job_id,
            map: ProgressMap::new(initial),
            persisted: initial,
            last_write: Instant::now(),
        }
    }

    async fn publish(&mut self, absolute: f64, force: bool) {
        let target = self.map.observe(absolute);
        if target <= self.persisted + f64::EPSILON {
            return;
        }
        if !force
            && target - self.persisted < PROGRESS_MIN_DELTA
            && self.last_write.elapsed() < PROGRESS_MIN_INTERVAL
        {
            return;
        }
        match update_progress(self.state, self.asset_id, self.job_id, target).await {
            Ok(()) => {
                self.persisted = target;
                self.last_write = Instant::now();
            }
            Err(error) => {
                tracing::warn!(
                    asset = %self.asset_id,
                    %error,
                    "cannot persist media progress; will retry on the next sample"
                );
            }
        }
    }

    async fn finish_stage(&mut self, stage: Stage) {
        self.publish(stage.end(), true).await;
    }
}

/// Poll a command future and map its streamed fractions into one stage range.
async fn await_stage<T, F>(
    reporter: &mut ProgressReporter<'_>,
    base: f64,
    weight: f64,
    mut progress: tokio::sync::mpsc::Receiver<f64>,
    future: F,
) -> Result<T, AppError>
where
    F: Future<Output = Result<T, AppError>>,
{
    tokio::pin!(future);
    let mut channel_open = true;
    let result = loop {
        tokio::select! {
            result = &mut future => break result,
            fraction = progress.recv(), if channel_open => {
                if let Some(fraction) = fraction {
                    reporter
                        .publish(base + weight * clamp_fraction(fraction), false)
                        .await;
                } else {
                    channel_open = false;
                }
            }
        }
    };
    if result.is_ok() {
        reporter.publish(base + weight, true).await;
    }
    result
}

async fn persist_probe(
    state: &AppState,
    asset_id: &str,
    probe: &ProbeResult,
) -> Result<(), AppError> {
    let tracks = serde_json::to_string(&probe.tracks)
        .map_err(|err| AppError::internal(format!("tracks JSON: {err}")))?;
    crate::db_query!(
        "UPDATE media_assets SET duration_ms = ?, width = ?, height = ?, fps = ?, tracks = ?, \
         updated_at = ? WHERE id = ?",
    )
    .bind(probe.duration_ms)
    .bind(probe.width)
    .bind(probe.height)
    .bind(probe.fps)
    .bind(tracks)
    .bind(now_ms())
    .bind(asset_id)
    .execute(&state.db.pool)
    .await?;
    Ok(())
}

async fn set_backend(state: &AppState, asset_id: &str, backend: &str) -> Result<(), AppError> {
    crate::db_query!("UPDATE media_assets SET backend = ?, updated_at = ? WHERE id = ?")
        .bind(backend)
        .bind(now_ms())
        .bind(asset_id)
        .execute(&state.db.pool)
        .await?;
    Ok(())
}

async fn persist_encode_result(
    state: &AppState,
    asset_id: &str,
    encoded: &EncodedHls,
) -> Result<(), AppError> {
    let renditions = serde_json::to_string(&encoded.renditions)
        .map_err(|err| AppError::internal(format!("renditions JSON: {err}")))?;
    crate::db_query!(
        "UPDATE media_assets SET backend = ?, qsv_low_power_used = ?, renditions = ?, updated_at = ? \
         WHERE id = ?",
    )
    .bind(encoded.backend.as_str())
    .bind(i64::from(i32::from(encoded.qsv_low_power)))
    .bind(renditions)
    .bind(now_ms())
    .bind(asset_id)
    .execute(&state.db.pool)
    .await?;
    Ok(())
}

async fn finish_job(
    state: &AppState,
    job_id: &str,
    job_state: &str,
    error: Option<&str>,
) -> Result<(), AppError> {
    if job_state == "done" {
        crate::db_query!(
            "UPDATE processing_jobs SET state = ?, error = ?, lease_owner = NULL, \
             lease_expires_at = NULL, progress = 1, updated_at = ? WHERE id = ?",
        )
        .bind(job_state)
        .bind(error)
        .bind(now_ms())
        .bind(job_id)
        .execute(&state.db.pool)
        .await?;
    } else {
        crate::db_query!(
            "UPDATE processing_jobs SET state = ?, error = ?, lease_owner = NULL, \
             lease_expires_at = NULL, updated_at = ? WHERE id = ?",
        )
        .bind(job_state)
        .bind(error)
        .bind(now_ms())
        .bind(job_id)
        .execute(&state.db.pool)
        .await?;
    }
    Ok(())
}

fn resolve_source(state: &AppState, path: &str) -> PathBuf {
    let candidate = PathBuf::from(path);
    if candidate.is_absolute() {
        candidate
    } else {
        state.config.media_dir().join(candidate)
    }
}

async fn keyframes(
    state: &AppState,
    source: &Path,
    output: &Path,
    token: &CancellationToken,
) -> Result<Vec<i64>, AppError> {
    let args = vec![
        "-v".to_owned(),
        "error".to_owned(),
        "-select_streams".to_owned(),
        "v:0".to_owned(),
        "-skip_frame".to_owned(),
        "nokey".to_owned(),
        "-show_entries".to_owned(),
        "frame=best_effort_timestamp_time,pts_time".to_owned(),
        "-of".to_owned(),
        "json".to_owned(),
        source.to_string_lossy().into_owned(),
    ];
    let result = run_command_checked(
        &state.config.ffprobe_path,
        &args,
        media_timeout(state),
        Some(token),
    )
    .await?;
    let root: Value = serde_json::from_slice(&result.stdout).unwrap_or(Value::Null);
    let mut frames: Vec<i64> = root
        .get("frames")
        .and_then(Value::as_array)
        .map(|frames| {
            frames
                .iter()
                .filter_map(|frame| {
                    frame
                        .get("best_effort_timestamp_time")
                        .or_else(|| frame.get("pts_time"))
                        .and_then(Value::as_str)
                        .and_then(|value| value.parse::<f64>().ok())
                })
                .filter(|value| value.is_finite() && *value >= 0.0)
                .map(|seconds| {
                    #[expect(
                        clippy::cast_possible_truncation,
                        reason = "keyframe timestamps are bounded by media duration"
                    )]
                    let ms = (seconds * 1000.0).round() as i64;
                    ms
                })
                .collect()
        })
        .unwrap_or_default();
    frames.sort_unstable();
    frames.dedup();
    let encoded = serde_json::to_vec(&frames)
        .map_err(|err| AppError::internal(format!("keyframes JSON: {err}")))?;
    std::fs::write(output, encoded)?;
    Ok(frames)
}

#[expect(
    clippy::too_many_arguments,
    reason = "PCM extraction needs the job, source, output and progress context"
)]
async fn extract_pcm(
    state: &AppState,
    source: &Path,
    output: &Path,
    has_audio: bool,
    sample_rate: u32,
    channels: u16,
    duration_ms: i64,
    token: &CancellationToken,
    progress: Option<tokio::sync::mpsc::Sender<f64>>,
) -> Result<(), AppError> {
    if !has_audio {
        std::fs::write(output, [])?;
        return Ok(());
    }
    let args = vec![
        "-y".to_owned(),
        "-hide_banner".to_owned(),
        "-nostdin".to_owned(),
        "-loglevel".to_owned(),
        "error".to_owned(),
        "-progress".to_owned(),
        "pipe:1".to_owned(),
        "-nostats".to_owned(),
        "-i".to_owned(),
        source.to_string_lossy().into_owned(),
        "-map".to_owned(),
        "0:a:0".to_owned(),
        "-ac".to_owned(),
        channels.to_string(),
        "-ar".to_owned(),
        sample_rate.to_string(),
        "-f".to_owned(),
        "s16le".to_owned(),
        output.to_string_lossy().into_owned(),
    ];
    run_command_with_progress(
        &state.config.ffmpeg_path,
        &args,
        media_timeout(state),
        Some(token),
        duration_ms,
        progress,
    )
    .await?;
    Ok(())
}

fn object_content_type(path: &Path) -> &'static str {
    match path
        .extension()
        .and_then(std::ffi::OsStr::to_str)
        .map(str::to_ascii_lowercase)
        .as_deref()
    {
        Some("m3u8") => "application/vnd.apple.mpegurl",
        Some("m4s") => "video/iso.segment",
        Some("mp4") => "video/mp4",
        Some("json") => "application/json",
        _ => "application/octet-stream",
    }
}

fn check_upload_cancel(token: &CancellationToken) -> Result<(), AppError> {
    if token.is_cancelled() {
        return Err(AppError::Media("media job cancelled".to_owned()));
    }
    Ok(())
}

fn collect_tree(
    root: &Path,
    key_prefix: &str,
    files: &mut Vec<(PathBuf, String)>,
) -> Result<(), AppError> {
    let mut stack = vec![root.to_path_buf()];
    while let Some(directory) = stack.pop() {
        for entry in std::fs::read_dir(&directory)? {
            let entry = entry?;
            let path = entry.path();
            if path.is_dir() {
                stack.push(path);
                continue;
            }
            let relative = path
                .strip_prefix(root)
                .unwrap_or(&path)
                .to_string_lossy()
                .replace('\\', "/");
            files.push((path, crate::storage::join_key(key_prefix, &relative)));
        }
    }
    Ok(())
}

async fn upload_object_outputs(
    client: &crate::storage::S3Client,
    prefix: &str,
    asset_dir: &Path,
    token: &CancellationToken,
    progress: Option<&tokio::sync::mpsc::Sender<f64>>,
) -> Result<(), AppError> {
    let mut files: Vec<(PathBuf, String)> = Vec::new();
    collect_tree(
        &asset_dir.join("hls"),
        &crate::storage::join_key(prefix, "hls/"),
        &mut files,
    )?;
    collect_tree(
        &asset_dir.join("spectrum"),
        &crate::storage::join_key(prefix, "spectrum/"),
        &mut files,
    )?;
    for name in ["pcm.raw", "audio.json", "keyframes.json"] {
        let path = asset_dir.join(name);
        if path.is_file() {
            files.push((path, crate::storage::join_key(prefix, name)));
        }
    }
    let total = files.len().max(1);
    for (index, (path, key)) in files.iter().enumerate() {
        check_upload_cancel(token)?;
        let bytes = tokio::fs::read(path).await?;
        client
            .put_bytes(key, bytes, object_content_type(path))
            .await?;
        if let Some(sender) = progress {
            #[expect(
                clippy::cast_precision_loss,
                reason = "uploaded file counts are far below the f64 exact-integer limit"
            )]
            let fraction = (index + 1) as f64 / total as f64;
            let _ = sender.try_send(fraction);
        }
    }
    Ok(())
}

async fn process_job(state: AppState, job: JobRow) {
    let token = state.jobs.register(&job.id);
    let result = process_job_inner(&state, &job, &token).await;
    match result {
        Ok(()) => {
            if let Err(error) = finish_job(&state, &job.id, "done", None).await {
                tracing::error!(%error, "cannot finish media job");
            }
        }
        Err(error) => {
            let cancelled = token.is_cancelled()
                || is_cancel_requested(&state, &job.id).await
                || matches!(&error, AppError::Media(message) if message.contains("cancelled"));
            let message = sanitize_message(&error.to_string());
            let (asset_state, job_state) = if cancelled {
                (MediaState::Cancelled, "cancelled")
            } else {
                (MediaState::Failed, "failed")
            };
            tracing::warn!(
                job = %job.id,
                asset = %job.asset_id,
                cancelled,
                %message,
                "media processing failed"
            );
            let _ = crate::db_query!(
                "UPDATE media_assets SET state = ?, error = ?, updated_at = ? WHERE id = ?",
            )
            .bind(asset_state.as_str())
            .bind(&message)
            .bind(now_ms())
            .bind(&job.asset_id)
            .execute(&state.db.pool)
            .await;
            let _ = finish_job(&state, &job.id, job_state, Some(&message)).await;
        }
    }
    state.jobs.remove(&job.id);
    tracing::debug!(project = %job.project_id, "media job finished");
}

#[expect(
    clippy::too_many_lines,
    reason = "the pipeline stages share job state and cancellation checks"
)]
async fn process_job_inner(
    state: &AppState,
    job: &JobRow,
    token: &CancellationToken,
) -> Result<(), AppError> {
    check_cancel(state, &job.id, token).await?;
    let mut reporter = ProgressReporter::new(state, &job.asset_id, &job.id, Stage::Probe.base());
    set_asset_state(
        state,
        &job.asset_id,
        MediaState::Probing,
        Stage::Probe.base(),
    )
    .await?;
    let asset = crate::service::media_asset(&state.db.pool, &job.asset_id)
        .await?
        .ok_or_else(|| AppError::NotFound("media asset".to_owned()))?;
    let runtime = crate::hardware::load_settings(state).await?;
    let mut effective = crate::hardware::effective_config(&state.config, runtime);
    if let Ok(backend) = asset.transcoder_backend.parse() {
        effective.transcoder_backend = backend;
    }
    let asset_dir = state.config.asset_dir(&job.asset_id);
    std::fs::create_dir_all(&asset_dir)?;
    let object_config = if asset.storage_backend == "object" {
        let config = crate::storage::load_config(state).await?;
        if asset.object_key.trim().is_empty() {
            return Err(AppError::Media("object media has no object_key".to_owned()));
        }
        let extension = std::path::Path::new(&asset.object_key)
            .extension()
            .and_then(std::ffi::OsStr::to_str)
            .unwrap_or("mp4");
        let source = asset_dir.join(format!("source.{extension}"));
        let client = config.client(
            state.http.clone(),
            std::time::Duration::from_secs(
                u64::try_from(state.config.s3_presign_ttl_secs).unwrap_or(900),
            ),
        )?;
        client.download_to_file(&asset.object_key, &source).await?;
        Some(config)
    } else {
        None
    };
    let source = object_config.as_ref().map_or_else(
        || resolve_source(state, &asset.path),
        |_| {
            asset_dir.join(format!(
                "source.{}",
                std::path::Path::new(&asset.object_key)
                    .extension()
                    .and_then(std::ffi::OsStr::to_str)
                    .unwrap_or("mp4")
            ))
        },
    );
    if !source.is_file() {
        return Err(AppError::Media("uploaded media file is missing".to_owned()));
    }

    let probe = crate::media::probe::probe(
        &state.config.ffprobe_path,
        &source,
        media_timeout(state),
        Some(token),
    )
    .await?;
    persist_probe(state, &job.asset_id, &probe).await?;
    reporter.finish_stage(Stage::Probe).await;
    check_cancel(state, &job.id, token).await?;

    keyframes(state, &source, &asset_dir.join("keyframes.json"), token).await?;
    reporter.finish_stage(Stage::Keyframes).await;
    check_cancel(state, &job.id, token).await?;

    let pcm_path = asset_dir.join("pcm.raw");
    let (pcm_progress, pcm_rx) = tokio::sync::mpsc::channel(64);
    await_stage(
        &mut reporter,
        Stage::WaveformPcm.base(),
        Stage::WaveformPcm.weight(),
        pcm_rx,
        extract_pcm(
            state,
            &source,
            &pcm_path,
            !probe.tracks.is_empty(),
            crate::media::audio::AUDIO_SAMPLE_RATE,
            crate::media::audio::AUDIO_CHANNELS,
            probe.duration_ms,
            token,
            Some(pcm_progress),
        ),
    )
    .await?;
    crate::media::audio::write_metadata(
        &asset_dir.join("audio.json"),
        &crate::media::audio::AudioMetadata::unified(),
    )?;
    let spectrum_pcm_path = asset_dir.join("spectrum.raw");
    let spectrum_sample_rate = probe
        .tracks
        .first()
        .map(|track| track.sample_rate)
        .filter(|rate| (8_000..=192_000).contains(rate))
        .unwrap_or(48_000);
    let (spectrum_pcm_progress, spectrum_pcm_rx) = tokio::sync::mpsc::channel(64);
    await_stage(
        &mut reporter,
        Stage::SpectrumPcm.base(),
        Stage::SpectrumPcm.weight(),
        spectrum_pcm_rx,
        extract_pcm(
            state,
            &source,
            &spectrum_pcm_path,
            !probe.tracks.is_empty(),
            spectrum_sample_rate,
            1,
            probe.duration_ms,
            token,
            Some(spectrum_pcm_progress),
        ),
    )
    .await?;
    check_cancel(state, &job.id, token).await?;

    set_asset_state(
        state,
        &job.asset_id,
        MediaState::Spectrum,
        Stage::Spectrum.base(),
    )
    .await?;
    let (spectrum_progress, spectrum_rx) = tokio::sync::mpsc::channel(64);
    await_stage(
        &mut reporter,
        Stage::Spectrum.base(),
        Stage::Spectrum.weight(),
        spectrum_rx,
        spectrum::generate(
            spectrum_pcm_path.clone(),
            asset_dir.join("spectrum"),
            spectrum_sample_rate,
            Some(token.clone()),
            Some(spectrum_progress),
        ),
    )
    .await?;
    let _ = std::fs::remove_file(spectrum_pcm_path);
    check_cancel(state, &job.id, token).await?;

    set_asset_state(
        state,
        &job.asset_id,
        MediaState::Transcoding,
        Stage::Transcode.base(),
    )
    .await?;
    reporter.publish(Stage::Transcode.base(), true).await;
    let profile = match crate::service::profiles::parse_snapshot(&asset.profile_json)? {
        Some(profile) => profile,
        None => crate::service::profiles::default_enabled(state).await?,
    };
    let stored_policy = QsvLowPower::parse(&asset.qsv_low_power)
        .unwrap_or_else(|_| effective_qsv_policy(profile.qsv_low_power, effective.qsv_low_power));
    let policy = effective_qsv_policy(profile.qsv_low_power, stored_policy);
    let mut selection =
        select_encoder(&effective, policy, media_timeout(state), Some(token)).await?;
    set_backend(state, &job.asset_id, selection.encoder.as_str()).await?;
    let temp_dir = asset_dir.join(format!("hls.tmp.{}", job.id));
    if temp_dir.exists() {
        std::fs::remove_dir_all(&temp_dir)?;
    }
    let (encode_progress, encode_rx) = tokio::sync::mpsc::channel(64);
    let mut encode_result = await_stage(
        &mut reporter,
        Stage::Transcode.base(),
        Stage::Transcode.weight(),
        encode_rx,
        encode_hls(
            &effective,
            selection,
            &profile,
            &source,
            &temp_dir,
            &probe,
            media_timeout(state),
            Some(token),
            true,
            Some(encode_progress),
        ),
    )
    .await;
    if let Err(error) = &encode_result {
        let low_power_qsv = selection.encoder == Encoder::Qsv && selection.qsv_low_power;
        if low_power_qsv && policy == QsvLowPower::Auto {
            tracing::warn!(
                %error,
                "QSV low_power encode failed; retrying normal h264_qsv"
            );
            let _ = std::fs::remove_dir_all(&temp_dir);
            selection.qsv_low_power = false;
            let (retry_progress, retry_rx) = tokio::sync::mpsc::channel(64);
            encode_result = await_stage(
                &mut reporter,
                Stage::Transcode.base(),
                Stage::Transcode.weight(),
                retry_rx,
                encode_hls(
                    &effective,
                    selection,
                    &profile,
                    &source,
                    &temp_dir,
                    &probe,
                    media_timeout(state),
                    Some(token),
                    true,
                    Some(retry_progress),
                ),
            )
            .await;
        }
    }
    if encode_result.is_err() && selection.encoder != Encoder::Cpu && !token.is_cancelled() {
        tracing::warn!(
            asset = %job.asset_id,
            backend = selection.encoder.as_str(),
            "hardware decode failed; retrying with software decode and hardware encode"
        );
        let _ = std::fs::remove_dir_all(&temp_dir);
        let (retry_progress, retry_rx) = tokio::sync::mpsc::channel(64);
        encode_result = await_stage(
            &mut reporter,
            Stage::Transcode.base(),
            Stage::Transcode.weight(),
            retry_rx,
            encode_hls(
                &effective,
                selection,
                &profile,
                &source,
                &temp_dir,
                &probe,
                media_timeout(state),
                Some(token),
                false,
                Some(retry_progress),
            ),
        )
        .await;
    }
    let encoded = match encode_result {
        Ok(encoded) => encoded,
        Err(error) => {
            let _ = std::fs::remove_dir_all(&temp_dir);
            return Err(error);
        }
    };
    if encoded.backend == Encoder::Qsv && encoded.qsv_low_power {
        tracing::info!(
            asset = %job.asset_id,
            profile = %profile.name,
            "QSV low_power encode completed"
        );
    }
    persist_encode_result(state, &job.asset_id, &encoded).await?;
    reporter.publish(Stage::Finalize.base(), true).await;
    let final_dir = asset_dir.join("hls");
    if final_dir.exists() {
        std::fs::remove_dir_all(&final_dir)?;
    }
    std::fs::rename(&temp_dir, &final_dir)?;
    if let Some(config) = &object_config {
        let client = config.client(
            state.http.clone(),
            std::time::Duration::from_secs(
                u64::try_from(state.config.s3_presign_ttl_secs).unwrap_or(900),
            ),
        )?;
        let prefix = config.asset_prefix(&job.project_id, &job.asset_id);
        let (upload_progress, upload_rx) = tokio::sync::mpsc::channel(64);
        let upload =
            upload_object_outputs(&client, &prefix, &asset_dir, token, Some(&upload_progress));
        let upload_result = await_stage(
            &mut reporter,
            Stage::Finalize.base(),
            0.04,
            upload_rx,
            upload,
        )
        .await;
        if let Err(error) = upload_result {
            let _ = client.delete_prefix(&prefix).await;
            let _ = std::fs::remove_dir_all(&asset_dir);
            return Err(error);
        }
        let _ = std::fs::remove_dir_all(&asset_dir);
    }
    set_asset_state(state, &job.asset_id, MediaState::Ready, 1.0).await?;
    crate::db_query!("UPDATE media_assets SET error = NULL WHERE id = ?")
        .bind(&job.asset_id)
        .execute(&state.db.pool)
        .await?;
    if encoded.backend != Encoder::Cpu {
        tracing::info!(
            asset = %job.asset_id,
            backend = encoded.backend.as_str(),
            low_power = encoded.qsv_low_power,
            hardware_decode = encoded.hardware_decode,
            "hardware transcode completed"
        );
    }
    Ok(())
}
