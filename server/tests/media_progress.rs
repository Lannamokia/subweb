//! Live media progress: a controlled fake `FFmpeg` must move database progress
//! while the worker is still running, not only at the final 100% transition.

#[expect(
    dead_code,
    reason = "shared test helpers are used by different integration binaries"
)]
mod common;

use std::os::unix::fs::PermissionsExt;
use std::path::Path;
use std::time::{Duration, Instant};

use common::TestApp;
use sqlx::Row;

const FAKE_FFPROBE: &str = r#"#!/bin/sh
case "$*" in
  *frame=*)
    printf '%s' '{"frames":[{"best_effort_timestamp_time":"0.0"},{"best_effort_timestamp_time":"1.0"}]}'
    ;;
  *)
    printf '%s' '{"format":{"duration":"4.0"},"streams":[{"codec_type":"video","width":320,"height":180,"codec_name":"h264","avg_frame_rate":"25/1","color_space":"bt709","color_transfer":"bt709","color_primaries":"bt709","color_range":"tv"},{"codec_type":"audio","index":1,"codec_name":"aac","channels":2,"sample_rate":"48000"}]}'
    ;;
esac
"#;

const FAKE_FFMPEG: &str = r#"#!/bin/sh
last=""
for arg in "$@"; do
  last="$arg"
done
case "$last" in
  *.raw)
    count=48000
    case "$last" in
      */pcm.raw) count=16000 ;;
    esac
    dd if=/dev/zero of="$last" bs=2 count="$count" 2>/dev/null
    ;;
esac
for i in 1 2 3 4 5; do
  us=$((i * 500000))
  printf 'frame=%s\nfps=25\nout_time_us=%s\nout_time_ms=%s\nout_time=00:00:0%s.500000\nprogress=continue\n' "$i" "$us" "$us" "$i"
  sleep 0.1
done
printf 'progress=end\n'
"#;

fn write_script(path: &Path, body: &str) {
    std::fs::write(path, body).expect("write script");
    let mut permissions = std::fs::metadata(path)
        .expect("script metadata")
        .permissions();
    permissions.set_mode(0o755);
    std::fs::set_permissions(path, permissions).expect("chmod script");
}

#[expect(
    clippy::too_many_lines,
    reason = "one end-to-end scenario asserts stages, database writes and final state"
)]
#[tokio::test(flavor = "multi_thread")]
async fn worker_persists_live_progress_and_finishes_at_one() {
    let temp = tempfile::tempdir().expect("tempdir");
    let ffmpeg = temp.path().join("fake-ffmpeg.sh");
    let ffprobe = temp.path().join("fake-ffprobe.sh");
    write_script(&ffmpeg, FAKE_FFMPEG);
    write_script(&ffprobe, FAKE_FFPROBE);
    let app = TestApp::new_with_transcoders(temp.path(), &ffmpeg, &ffprobe).await;
    let project_id = app.create_project().await;

    let asset_id = uuid::Uuid::new_v4().to_string();
    let asset_dir = app.state.config.media_dir().join(&asset_id);
    std::fs::create_dir_all(&asset_dir).expect("asset dir");
    std::fs::write(asset_dir.join("source.mp4"), b"fake source").expect("source file");
    let relative = format!("{asset_id}/source.mp4");
    let now = subweb_server::auth::now_ms();
    subweb_server::db_query!(
        "INSERT INTO media_assets (id, project_id, kind, original_name, path, storage_backend, \
         object_key, transcoder_backend, duration_ms, width, height, fps, tracks, state, progress, \
         backend, error, transcode_profile_id, profile_name, profile_json, qsv_low_power, \
         qsv_low_power_used, renditions, created_at, updated_at) \
         VALUES (?, ?, 'video', 'fake.mp4', ?, 'local', '', '', 0, 0, 0, 0, '[]', 'queued', 0, \
         'pending', NULL, NULL, '', '{}', 'auto', 0, '[]', ?, ?)",
    )
    .bind(&asset_id)
    .bind(&project_id)
    .bind(&relative)
    .bind(now)
    .bind(now)
    .execute(&app.state.db.pool)
    .await
    .expect("insert asset");
    subweb_server::media::queue::enqueue(&app.state, &project_id, &asset_id, "test")
        .await
        .expect("enqueue");

    let worker_state = app.state.clone();
    let worker = tokio::spawn(async move { subweb_server::worker::run_worker(worker_state).await });

    let started = Instant::now();
    let mut samples: Vec<(String, f64)> = Vec::new();
    let mut last_progress = 0.0_f64;
    let final_row = loop {
        let row = subweb_server::db_query!(
            "SELECT state, progress, error FROM media_assets WHERE id = ?",
        )
        .bind(&asset_id)
        .fetch_one(&app.state.db.pool)
        .await
        .expect("asset row");
        let state: String = row.try_get("state").expect("state");
        let progress: f64 = row.try_get("progress").expect("progress");
        assert!(
            progress + 1.0e-9 >= last_progress,
            "progress moved backwards from {last_progress} to {progress}"
        );
        last_progress = progress;
        samples.push((state.clone(), progress));
        if state == "ready" {
            break row;
        }
        assert!(
            state != "failed" && state != "cancelled",
            "worker failed: {}",
            row.try_get::<Option<String>, _>("error")
                .ok()
                .flatten()
                .unwrap_or_default()
        );
        assert!(
            started.elapsed() < Duration::from_secs(30),
            "worker did not finish in time; samples={samples:?}"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    };
    assert_eq!(
        final_row
            .try_get::<f64, _>("progress")
            .expect("final progress"),
        1.0
    );

    let job = subweb_server::db_query!(
        "SELECT state, progress FROM processing_jobs WHERE asset_id = ? ORDER BY created_at DESC LIMIT 1",
    )
    .bind(&asset_id)
    .fetch_one(&app.state.db.pool)
    .await
    .expect("job row");
    assert_eq!(
        job.try_get::<String, _>("state").expect("job state"),
        "done"
    );
    assert_eq!(
        job.try_get::<f64, _>("progress").expect("job progress"),
        1.0
    );

    let distinct = samples
        .iter()
        .map(|(_, progress)| format!("{progress:.6}"))
        .collect::<std::collections::BTreeSet<_>>();
    assert!(
        distinct.len() >= 3,
        "progress should be persisted repeatedly during the run: {samples:?}"
    );
    assert!(
        samples
            .iter()
            .any(|(_, progress)| *progress > 0.18 && *progress < 0.30),
        "PCM stages should expose intermediate progress: {samples:?}"
    );
    assert!(
        samples
            .iter()
            .any(|(_, progress)| *progress > 0.55 && *progress < 0.95),
        "transcode should expose intermediate progress: {samples:?}"
    );

    app.state.shutdown.cancel();
    let _ = tokio::time::timeout(Duration::from_secs(5), worker).await;
}
