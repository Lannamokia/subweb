#[expect(
    dead_code,
    reason = "shared test helpers are used by different integration binaries"
)]
mod common;

use std::path::Path;

use subweb_server::config::{AppConfig, TranscoderBackend};
use subweb_server::media::probe::probe;
use subweb_server::media::transcode::{Encoder, EncoderSelection, encode_hls, select_encoder};
use subweb_server::models::{QsvLowPower, TranscodeProfile, TranscodeRendition};

fn profile() -> TranscodeProfile {
    TranscodeProfile {
        id: "qsv-test".to_owned(),
        name: "QSV test".to_owned(),
        description: String::new(),
        enabled: true,
        sort_order: 0,
        renditions: vec![
            TranscodeRendition {
                height: 360,
                video_kbps: 800,
                maxrate_kbps: 880,
                bufsize_kbps: 1600,
            },
            TranscodeRendition {
                height: 240,
                video_kbps: 400,
                maxrate_kbps: 440,
                bufsize_kbps: 800,
            },
        ],
        audio_kbps: 96,
        audience_max: 20,
        qsv_low_power: QsvLowPower::Auto,
        is_builtin: false,
        created_at: 0,
        updated_at: 0,
    }
}

fn qsv_config() -> AppConfig {
    let temp = std::env::temp_dir().join("subweb-qsv-config");
    let mut config = common::test_config(&temp);
    config.transcoder_backend = TranscoderBackend::Qsv;
    config.hls_segment_secs = 2;
    config
}

#[tokio::test(flavor = "multi_thread")]
#[expect(
    clippy::too_many_lines,
    reason = "one hardware test covers normal, low-power and HDR output with shared fixtures"
)]
async fn real_qsv_normal_and_low_power_hls() {
    if std::env::var("TEST_QSV").as_deref() != Ok("1") {
        eprintln!("TEST_QSV not set; skipping real QSV integration test");
        return;
    }
    let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("../fixtures/test-media.mp4");
    assert!(fixture.is_file(), "missing {}", fixture.display());
    let config = qsv_config();
    let probe_result = probe(
        &config.ffprobe_path,
        &fixture,
        std::time::Duration::from_secs(30),
        None,
    )
    .await
    .expect("probe");
    let profile = profile();
    for (policy, expect_low_power) in [(QsvLowPower::Off, false), (QsvLowPower::On, true)] {
        let selection: EncoderSelection =
            select_encoder(&config, policy, std::time::Duration::from_secs(30), None)
                .await
                .expect("qsv selection");
        assert_eq!(selection.encoder, Encoder::Qsv);
        assert_eq!(selection.qsv_low_power, expect_low_power);
        let output = std::env::temp_dir().join(format!(
            "subweb-qsv-hls-{}-{}",
            std::process::id(),
            policy.as_str()
        ));
        if output.exists() {
            std::fs::remove_dir_all(&output).expect("clean output");
        }
        let encoded = encode_hls(
            &config,
            selection,
            &profile,
            &fixture,
            &output,
            &probe_result,
            std::time::Duration::from_secs(120),
            None,
            true,
            None,
        )
        .await
        .expect("encode");
        assert_eq!(encoded.backend, Encoder::Qsv);
        assert_eq!(encoded.qsv_low_power, expect_low_power);
        assert!(encoded.hardware_decode, "QSV must also decode H.264");
        assert!(output.join("master.m3u8").is_file());
        assert!(output.join("360p/stream.m3u8").is_file());
        let playlist = std::fs::read_to_string(output.join("360p/stream.m3u8")).expect("playlist");
        assert!(playlist.contains("#EXTINF"));
        let segments = playlist.matches(".m4s").count();
        assert!(segments >= 2, "segments: {segments}");
        assert!(output.join("ready.json").is_file());
        std::fs::remove_dir_all(output).ok();
    }

    let hdr_source = std::env::temp_dir().join(format!("subweb-hdr-{}.mp4", std::process::id()));
    let generated = std::process::Command::new(&config.ffmpeg_path)
        .args([
            "-y",
            "-hide_banner",
            "-loglevel",
            "error",
            "-f",
            "lavfi",
            "-i",
            "testsrc2=size=640x360:rate=25:duration=1",
            "-c:v",
            "libx264",
            "-pix_fmt",
            "yuv420p",
            "-bsf:v",
            "h264_metadata=colour_primaries=9:transfer_characteristics=16:matrix_coefficients=9",
            "-color_primaries",
            "bt2020",
            "-color_trc",
            "smpte2084",
            "-colorspace",
            "bt2020nc",
        ])
        .arg(&hdr_source)
        .status()
        .expect("generate HDR fixture");
    assert!(generated.success());
    let hdr_probe = probe(
        &config.ffprobe_path,
        &hdr_source,
        std::time::Duration::from_secs(30),
        None,
    )
    .await
    .expect("HDR probe");
    assert_eq!(hdr_probe.color_transfer, "smpte2084");
    let hdr_output = std::env::temp_dir().join(format!("subweb-hdr-out-{}", std::process::id()));
    let encoded = encode_hls(
        &config,
        EncoderSelection {
            encoder: Encoder::Qsv,
            qsv_low_power: true,
        },
        &profile,
        &hdr_source,
        &hdr_output,
        &hdr_probe,
        std::time::Duration::from_secs(120),
        None,
        true,
        None,
    )
    .await
    .expect("HDR to BT.709 encode");
    assert!(encoded.hardware_decode);
    let colors = std::process::Command::new(&config.ffprobe_path)
        .args([
            "-v",
            "error",
            "-select_streams",
            "v:0",
            "-show_entries",
            "stream=color_space,color_transfer,color_primaries",
            "-of",
            "default=noprint_wrappers=1",
        ])
        .arg(hdr_output.join("360p/stream.m3u8"))
        .output()
        .expect("read output colors");
    assert!(colors.status.success());
    let colors = String::from_utf8_lossy(&colors.stdout);
    assert!(colors.contains("color_space=bt709"), "{colors}");
    assert!(colors.contains("color_transfer=bt709"), "{colors}");
    assert!(colors.contains("color_primaries=bt709"), "{colors}");
    std::fs::remove_file(hdr_source).ok();
    std::fs::remove_dir_all(hdr_output).ok();
}

#[tokio::test(flavor = "multi_thread")]
async fn fake_ffmpeg_low_power_fallback_and_on_failure() {
    use std::os::unix::fs::PermissionsExt;
    let temp = tempfile::tempdir().expect("tempdir");
    let script = temp.path().join("fake-ffmpeg.sh");
    std::fs::write(
        &script,
        "#!/bin/sh\nfor arg in \"$@\"; do\n  if [ \"$arg\" = \"-low_power\" ]; then exit 1; fi\ndone\nexit 0\n",
    )
    .expect("script");
    std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).expect("chmod");
    let mut config = common::test_config(temp.path());
    config.transcoder_backend = TranscoderBackend::Qsv;
    config.ffmpeg_path = script.to_string_lossy().into_owned();
    let auto = select_encoder(
        &config,
        QsvLowPower::Auto,
        std::time::Duration::from_secs(5),
        None,
    )
    .await
    .expect("auto fallback");
    assert_eq!(auto.encoder, Encoder::Qsv);
    assert!(!auto.qsv_low_power);
    let off = select_encoder(
        &config,
        QsvLowPower::Off,
        std::time::Duration::from_secs(5),
        None,
    )
    .await
    .expect("off");
    assert!(!off.qsv_low_power);
    let on = select_encoder(
        &config,
        QsvLowPower::On,
        std::time::Duration::from_secs(5),
        None,
    )
    .await;
    assert!(on.is_err(), "on must fail rather than silently fall back");
}

#[tokio::test(flavor = "multi_thread")]
async fn real_vaapi_hardware_decode_and_encode_hls() {
    if std::env::var("TEST_VAAPI").as_deref() != Ok("1") {
        eprintln!("TEST_VAAPI not set; skipping real VAAPI integration test");
        return;
    }
    let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("../fixtures/test-media.mp4");
    let mut config = qsv_config();
    config.transcoder_backend = TranscoderBackend::Vaapi;
    let probe_result = probe(
        &config.ffprobe_path,
        &fixture,
        std::time::Duration::from_secs(30),
        None,
    )
    .await
    .expect("probe");
    let output = std::env::temp_dir().join(format!("subweb-vaapi-hls-{}", std::process::id()));
    let encoded = encode_hls(
        &config,
        EncoderSelection {
            encoder: Encoder::Vaapi,
            qsv_low_power: false,
        },
        &profile(),
        &fixture,
        &output,
        &probe_result,
        std::time::Duration::from_secs(120),
        None,
        true,
        None,
    )
    .await
    .expect("VAAPI HLS");
    assert_eq!(encoded.backend, Encoder::Vaapi);
    assert!(encoded.hardware_decode);
    assert!(output.join("master.m3u8").is_file());
    assert!(output.join("360p/seg00000.m4s").is_file());
    std::fs::remove_dir_all(output).ok();
}
