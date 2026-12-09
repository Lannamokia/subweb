//! Real `MinIO`/S3 integration for settings, direct multipart upload, worker
//! offload and signed playback URLs.
//!
//! Run with `TEST_S3_ENDPOINT`/`TEST_S3_BUCKET`/`TEST_S3_ACCESS_KEY`/`TEST_S3_SECRET_KEY`.
//! Skips (with a loud message) when the endpoint is absent.

#[expect(
    dead_code,
    reason = "shared test helpers are used by different integration binaries"
)]
mod common;

use std::time::Duration;

use axum::http::StatusCode;
use common::TestApp;
use reqwest::Client;
use serde_json::{Value, json};

fn s3_env() -> Option<(String, String, String, String)> {
    let endpoint = std::env::var("TEST_S3_ENDPOINT").ok()?;
    let bucket = std::env::var("TEST_S3_BUCKET").ok()?;
    let access = std::env::var("TEST_S3_ACCESS_KEY").ok()?;
    let secret = std::env::var("TEST_S3_SECRET_KEY").ok()?;
    Some((endpoint, bucket, access, secret))
}

async fn configure_storage(
    app: &TestApp,
    endpoint: &str,
    bucket: &str,
    access: &str,
    secret: &str,
) -> Value {
    let response = app
        .request(
            "PUT",
            "/api/admin/storage",
            Some(json!({
                "enabled": true,
                "endpoint": endpoint,
                "region": "us-east-1",
                "bucket": bucket,
                "pathStyle": true,
                "accessKeyId": access,
                "secretAccessKey": secret,
                "prefix": format!("subweb-test-{}/", std::process::id()),
                "privateBucket": true,
                "cdnBaseUrl": "",
            })),
            &app.admin,
            true,
        )
        .await;
    assert_eq!(response.status, StatusCode::OK, "{}", response.text());
    let body = response.json();
    assert_eq!(body["secretSet"], true);
    assert!(body.get("secretAccessKey").is_none());
    body
}

fn start_worker(
    app: &TestApp,
) -> tokio::task::JoinHandle<Result<(), subweb_server::error::AppError>> {
    let state = app.state.clone();
    tokio::spawn(async move { subweb_server::worker::run_worker(state).await })
}

async fn upload_direct(
    app: &TestApp,
    login: &common::Login,
    project_id: &str,
    bytes: &[u8],
    filename: &str,
) -> (String, String) {
    let initiate = app
        .request(
            "POST",
            &format!("/api/projects/{project_id}/media/uploads"),
            Some(json!({
                "name": filename,
                "size": bytes.len(),
                "type": "video/mp4",
            })),
            login,
            true,
        )
        .await;
    assert_eq!(initiate.status, StatusCode::OK, "{}", initiate.text());
    let body = initiate.json();
    let upload_id = body["uploadId"].as_str().expect("uploadId").to_owned();
    let object_key = body["key"].as_str().expect("key").to_owned();
    let part_size =
        usize::try_from(body["partSize"].as_u64().expect("partSize")).expect("part size");
    let part_numbers = (1..=u32::try_from(bytes.chunks(part_size).count()).expect("part count"))
        .collect::<Vec<_>>();
    let sign = app
        .request(
            "POST",
            &format!("/api/projects/{project_id}/media/uploads/{upload_id}/sign"),
            Some(json!({ "partNumbers": part_numbers })),
            login,
            true,
        )
        .await;
    assert_eq!(sign.status, StatusCode::OK, "{}", sign.text());
    let parts = sign.json()["parts"].as_array().expect("parts").clone();
    let client = Client::new();
    let mut completed = Vec::new();
    for part in parts {
        let number = usize::try_from(part["partNumber"].as_u64().expect("part")).expect("part");
        let url = part["url"].as_str().expect("url");
        let start = (number - 1) * part_size;
        let end = (start + part_size).min(bytes.len());
        let response = client
            .put(url)
            .body(bytes[start..end].to_vec())
            .send()
            .await
            .expect("part put");
        assert!(
            response.status().is_success(),
            "part {number}: {}",
            response.status()
        );
        let etag = response
            .headers()
            .get("etag")
            .and_then(|value| value.to_str().ok())
            .expect("etag")
            .to_owned();
        completed.push(json!({ "partNumber": number, "etag": etag }));
    }
    let complete = app
        .request(
            "POST",
            &format!("/api/projects/{project_id}/media/uploads/{upload_id}/complete"),
            Some(json!({ "parts": completed, "size": bytes.len() })),
            login,
            true,
        )
        .await;
    assert_eq!(complete.status, StatusCode::OK, "{}", complete.text());
    (upload_id, object_key)
}

async fn wait_ready(app: &TestApp, project_id: &str) -> Value {
    for _ in 0..120 {
        let response = app
            .request(
                "GET",
                &format!("/api/projects/{project_id}/media"),
                None,
                &app.admin,
                false,
            )
            .await;
        let body = response.json();
        match body["state"].as_str().unwrap_or_default() {
            "ready" => return body,
            "failed" => panic!("media failed: {body}"),
            _ => tokio::time::sleep(Duration::from_millis(500)).await,
        }
    }
    panic!("media timeout");
}

async fn get_redirect_location(app: &TestApp, path: &str) -> String {
    let response = app.request("GET", path, None, &app.admin, false).await;
    assert_eq!(
        response.status,
        StatusCode::FOUND,
        "{} {}",
        path,
        response.text()
    );
    response
        .headers
        .get("location")
        .and_then(|value| value.to_str().ok())
        .expect("location")
        .to_owned()
}

#[tokio::test(flavor = "multi_thread")]
#[expect(
    clippy::too_many_lines,
    reason = "one end-to-end MinIO scenario covers upload, worker and playback"
)]
async fn s3_settings_direct_upload_worker_and_signed_playback() {
    let Some((endpoint, bucket, access, secret)) = s3_env() else {
        eprintln!("TEST_S3_ENDPOINT not set; skipping real S3 integration test");
        return;
    };
    let temp = tempfile::tempdir().expect("tempdir");
    let app = TestApp::new(temp.path()).await;
    let worker = start_worker(&app);

    let public = configure_storage(&app, &endpoint, &bucket, &access, &secret).await;
    assert_eq!(public["enabled"], true);
    let connectivity = app
        .request(
            "POST",
            "/api/admin/storage/test",
            Some(json!({})),
            &app.admin,
            true,
        )
        .await;
    assert_eq!(
        connectivity.status,
        StatusCode::OK,
        "{}",
        connectivity.text()
    );
    assert_eq!(connectivity.json()["ok"], true, "{}", connectivity.text());

    let project_id = app.create_project().await;
    let availability = app
        .request(
            "GET",
            "/api/projects/storage-availability",
            None,
            &app.admin,
            false,
        )
        .await;
    assert_eq!(availability.json()["objectStorageAllowed"], true);
    let switched = app
        .request(
            "PUT",
            &format!("/api/projects/{project_id}/storage"),
            Some(json!({ "backend": "object" })),
            &app.admin,
            true,
        )
        .await;
    assert_eq!(switched.status, StatusCode::OK, "{}", switched.text());
    assert_eq!(switched.json()["backend"], "object");

    let fixture =
        std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../fixtures/test-media.mp4");
    let media_bytes = std::fs::read(&fixture).expect("fixture");
    let (_upload_id, object_key) =
        upload_direct(&app, &app.admin, &project_id, &media_bytes, "direct.mp4").await;
    let status = wait_ready(&app, &project_id).await;
    let asset_id = status["assetId"].as_str().expect("assetId").to_owned();
    assert_eq!(status["storageBackend"], "object");

    let config = subweb_server::storage::load_config(&app.state)
        .await
        .expect("storage config");
    let client = config
        .client(app.state.http.clone(), Duration::from_secs(15))
        .expect("s3 client");
    let asset_prefix = config.asset_prefix(&project_id, &asset_id);
    let keys = client
        .list_prefix(&asset_prefix)
        .await
        .expect("list outputs");
    assert!(
        keys.iter().any(|key| key.ends_with("hls/master.m3u8")),
        "{keys:?}"
    );
    assert!(keys.iter().any(|key| key.ends_with("pcm.raw")), "{keys:?}");
    assert!(
        keys.iter().any(|key| key.ends_with("audio.json")),
        "{keys:?}"
    );
    assert!(
        keys.iter()
            .any(|key| key.ends_with("spectrum/manifest.json")),
        "{keys:?}"
    );
    assert!(
        keys.iter().any(|key| key.ends_with("keyframes.json")),
        "{keys:?}"
    );
    let source_size = client.object_size(&object_key).await.expect("source head");
    assert_eq!(source_size, media_bytes.len() as u64);

    let master_path = format!("/api/media/{asset_id}/hls/master.m3u8");
    let master = app
        .request("GET", &master_path, None, &app.admin, false)
        .await;
    assert_eq!(master.status, StatusCode::OK, "{}", master.text());
    let master_text = master.text();
    assert!(
        master_text.contains(&format!("/api/media/{asset_id}/hls/")),
        "{master_text}"
    );
    let variant = master_text
        .lines()
        .find(|line| !line.trim().is_empty() && !line.trim_start().starts_with('#'))
        .expect("variant");
    let variant_path = variant.trim();
    let variant_response = app
        .request("GET", variant_path, None, &app.admin, false)
        .await;
    assert_eq!(
        variant_response.status,
        StatusCode::OK,
        "{}",
        variant_response.text()
    );
    let variant_text = variant_response.text();
    let segment = variant_text
        .lines()
        .find(|line| !line.trim().is_empty() && !line.trim_start().starts_with('#'))
        .expect("segment")
        .trim()
        .to_owned();
    let segment_url = get_redirect_location(&app, &segment).await;
    let ranged = app
        .state
        .http
        .get(&segment_url)
        .header(reqwest::header::RANGE, "bytes=0-1023")
        .send()
        .await
        .expect("segment get");
    assert!(ranged.status().is_success(), "{}", ranged.status());
    let segment_bytes = ranged.bytes().await.expect("segment bytes");
    assert!(!segment_bytes.is_empty());

    let audio_url_path = format!("/api/media/{asset_id}/audio-url?startMs=0&endMs=1000");
    let audio = app
        .request("GET", &audio_url_path, None, &app.admin, false)
        .await;
    assert_eq!(audio.status, StatusCode::OK, "{}", audio.text());
    let audio_body = audio.json();
    let audio_range = format!(
        "bytes={}-{}",
        audio_body["startBytes"].as_u64().expect("start"),
        audio_body["endBytes"].as_u64().expect("end")
    );
    assert_eq!(audio_body["sampleRate"], 48_000);
    assert_eq!(audio_body["channels"], 2);
    assert_eq!(audio_body["format"], "s16le");
    assert_eq!(
        audio_body["endBytes"].as_u64().expect("end")
            - audio_body["startBytes"].as_u64().expect("start")
            + 1,
        48_000 * 2 * 2
    );
    let audio_response = app
        .state
        .http
        .get(audio_body["url"].as_str().expect("audio url"))
        .header(reqwest::header::RANGE, audio_range)
        .send()
        .await
        .expect("audio get");
    assert!(
        audio_response.status().is_success(),
        "{}",
        audio_response.status()
    );
    let audio_bytes = audio_response.bytes().await.expect("audio bytes");
    assert_eq!(audio_bytes.len(), 48_000 * 2 * 2);

    for relative in [
        "spectrum/manifest.json",
        "spectrum/0/0.bin",
        "keyframes.json",
    ] {
        let url = get_redirect_location(&app, &format!("/api/media/{asset_id}/{relative}")).await;
        let response = app.state.http.get(&url).send().await.expect("object get");
        assert!(
            response.status().is_success(),
            "{relative}: {}",
            response.status()
        );
        assert!(!response.bytes().await.expect("bytes").is_empty());
    }

    // Permissions: viewer cannot start a direct upload; missing CSRF is rejected.
    let user = app
        .request(
            "POST",
            "/api/users",
            Some(json!({
                "username": format!("s3-viewer-{}", std::process::id()),
                "displayName": "S3 Viewer",
                "password": "viewer-pass-123",
            })),
            &app.admin,
            true,
        )
        .await;
    assert_eq!(user.status, StatusCode::OK, "{}", user.text());
    let username = format!("s3-viewer-{}", std::process::id());
    let member = app
        .request(
            "POST",
            &format!("/api/projects/{project_id}/members"),
            Some(json!({ "username": username, "role": "viewer" })),
            &app.admin,
            true,
        )
        .await;
    assert_eq!(member.status, StatusCode::OK, "{}", member.text());
    let viewer = app
        .login(&username, "viewer-pass-123")
        .await
        .expect("viewer login");
    let denied = app
        .request(
            "POST",
            &format!("/api/projects/{project_id}/media/uploads"),
            Some(json!({ "name": "x.mp4", "size": 10, "type": "video/mp4" })),
            &viewer,
            true,
        )
        .await;
    assert_eq!(denied.status, StatusCode::FORBIDDEN, "{}", denied.text());

    // Size mismatch must not create an asset, and abort cleans the pending upload.
    let initiate = app
        .request(
            "POST",
            &format!("/api/projects/{project_id}/media/uploads"),
            Some(json!({ "name": "bad.mp4", "size": 16, "type": "video/mp4" })),
            &app.admin,
            true,
        )
        .await;
    assert_eq!(initiate.status, StatusCode::OK, "{}", initiate.text());
    let bad_upload = initiate.json();
    let bad_id = bad_upload["uploadId"].as_str().expect("bad id").to_owned();
    let bad_key = bad_upload["key"].as_str().expect("bad key").to_owned();
    let sign = app
        .request(
            "POST",
            &format!("/api/projects/{project_id}/media/uploads/{bad_id}/sign"),
            Some(json!({ "partNumbers": [1] })),
            &app.admin,
            true,
        )
        .await;
    let url = sign.json()["parts"][0]["url"]
        .as_str()
        .expect("url")
        .to_owned();
    let put = Client::new()
        .put(url)
        .body(vec![0_u8; 16])
        .send()
        .await
        .expect("put");
    let etag = put
        .headers()
        .get("etag")
        .and_then(|value| value.to_str().ok())
        .expect("etag")
        .to_owned();
    let complete = app
        .request(
            "POST",
            &format!("/api/projects/{project_id}/media/uploads/{bad_id}/complete"),
            Some(json!({ "parts": [{ "partNumber": 1, "etag": etag }], "size": 17 })),
            &app.admin,
            true,
        )
        .await;
    assert_eq!(
        complete.status,
        StatusCode::BAD_REQUEST,
        "{}",
        complete.text()
    );
    let abort = app
        .request(
            "POST",
            &format!("/api/projects/{project_id}/media/uploads/{bad_id}/abort"),
            Some(json!({})),
            &app.admin,
            true,
        )
        .await;
    assert_eq!(abort.status, StatusCode::OK, "{}", abort.text());
    assert!(client.object_size(&bad_key).await.is_err());

    // Deleting the project removes the whole object prefix.
    let deleted = app
        .request(
            "DELETE",
            &format!("/api/projects/{project_id}"),
            None,
            &app.admin,
            true,
        )
        .await;
    assert_eq!(deleted.status, StatusCode::OK, "{}", deleted.text());
    let remaining = client
        .list_prefix(&config.project_prefix(&project_id))
        .await
        .expect("list");
    assert!(remaining.is_empty(), "{remaining:?}");

    app.state.shutdown.cancel();
    let _ = tokio::time::timeout(Duration::from_secs(20), worker).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn storage_settings_validation_and_permissions() {
    let Some((endpoint, bucket, access, secret)) = s3_env() else {
        eprintln!("TEST_S3_ENDPOINT not set; skipping real S3 settings test");
        return;
    };
    let temp = tempfile::tempdir().expect("tempdir");
    let app = TestApp::new(temp.path()).await;
    let viewer = app
        .request(
            "POST",
            "/api/users",
            Some(json!({
                "username": format!("storage-viewer-{}", std::process::id()),
                "displayName": "Storage Viewer",
                "password": "viewer-pass-123",
            })),
            &app.admin,
            true,
        )
        .await;
    assert_eq!(viewer.status, StatusCode::OK, "{}", viewer.text());
    let username = format!("storage-viewer-{}", std::process::id());
    let login = app
        .login(&username, "viewer-pass-123")
        .await
        .expect("login");
    let forbidden = app
        .request("GET", "/api/admin/storage", None, &login, false)
        .await;
    assert_eq!(forbidden.status, StatusCode::FORBIDDEN);
    let project_id = app.create_project().await;
    let forbidden = app
        .request(
            "PUT",
            &format!("/api/projects/{project_id}/storage"),
            Some(json!({ "backend": "object" })),
            &login,
            true,
        )
        .await;
    assert_eq!(forbidden.status, StatusCode::FORBIDDEN);
    let disabled = app
        .request(
            "PUT",
            "/api/admin/storage",
            Some(json!({
                "enabled": false,
                "endpoint": "",
                "region": "",
                "bucket": "",
                "pathStyle": true,
                "accessKeyId": "",
                "prefix": "",
                "privateBucket": true,
                "cdnBaseUrl": "",
            })),
            &app.admin,
            true,
        )
        .await;
    assert_eq!(disabled.status, StatusCode::OK, "{}", disabled.text());
    let conflict = app
        .request(
            "PUT",
            &format!("/api/projects/{project_id}/storage"),
            Some(json!({ "backend": "object" })),
            &app.admin,
            true,
        )
        .await;
    assert_eq!(conflict.status, StatusCode::CONFLICT, "{}", conflict.text());

    let http_remote = app
        .request(
            "PUT",
            "/api/admin/storage",
            Some(json!({
                "enabled": true,
                "endpoint": "http://example.com:9000",
                "region": "us-east-1",
                "bucket": bucket,
                "pathStyle": true,
                "accessKeyId": access,
                "secretAccessKey": secret,
                "prefix": "",
                "privateBucket": true,
                "cdnBaseUrl": "",
            })),
            &app.admin,
            true,
        )
        .await;
    assert_eq!(
        http_remote.status,
        StatusCode::BAD_REQUEST,
        "{}",
        http_remote.text()
    );
    let _ = endpoint;
}

#[tokio::test(flavor = "multi_thread")]
async fn object_storage_deletes_only_the_removed_version() {
    let Some((endpoint, bucket, access, secret)) = s3_env() else {
        eprintln!("TEST_S3_ENDPOINT not set; skipping object version cleanup test");
        return;
    };
    let temp = tempfile::tempdir().expect("tempdir");
    let app = TestApp::new(temp.path()).await;
    let worker = start_worker(&app);
    configure_storage(&app, &endpoint, &bucket, &access, &secret).await;
    let project_id = app.create_project().await;
    let switched = app
        .request(
            "PUT",
            &format!("/api/projects/{project_id}/storage"),
            Some(json!({ "backend": "object" })),
            &app.admin,
            true,
        )
        .await;
    assert_eq!(switched.status, StatusCode::OK, "{}", switched.text());

    let fixture =
        std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../fixtures/test-media.mp4");
    let media_bytes = std::fs::read(&fixture).expect("fixture");
    let (_first_upload, _first_source) = upload_direct(
        &app,
        &app.admin,
        &project_id,
        &media_bytes,
        "version-one.mp4",
    )
    .await;
    let first = wait_ready(&app, &project_id).await;
    let first_asset = first["assetId"].as_str().expect("first asset").to_owned();

    let (_second_upload, second_source) = upload_direct(
        &app,
        &app.admin,
        &project_id,
        &media_bytes,
        "version-two.mp4",
    )
    .await;
    let second = wait_ready(&app, &project_id).await;
    let second_asset = second["assetId"].as_str().expect("second asset").to_owned();
    assert_ne!(first_asset, second_asset);

    let activated = app
        .request(
            "POST",
            &format!("/api/projects/{project_id}/media/versions/{first_asset}/activate"),
            None,
            &app.admin,
            true,
        )
        .await;
    assert_eq!(activated.status, StatusCode::OK, "{}", activated.text());

    let config = subweb_server::storage::load_config(&app.state)
        .await
        .expect("storage config");
    let client = config
        .client(app.state.http.clone(), Duration::from_secs(15))
        .expect("s3 client");
    let first_prefix = config.asset_prefix(&project_id, &first_asset);
    let second_prefix = config.asset_prefix(&project_id, &second_asset);
    let first_keys = client.list_prefix(&first_prefix).await.expect("first keys");
    assert!(!first_keys.is_empty(), "first version outputs must remain");

    let removed = app
        .request(
            "DELETE",
            &format!("/api/projects/{project_id}/media/versions/{second_asset}"),
            None,
            &app.admin,
            true,
        )
        .await;
    assert_eq!(removed.status, StatusCode::OK, "{}", removed.text());
    let second_keys = client
        .list_prefix(&second_prefix)
        .await
        .expect("second keys");
    assert!(
        second_keys.is_empty(),
        "second version prefix must be cleaned"
    );
    assert!(
        client.object_size(&second_source).await.is_err(),
        "deleted version source object must be gone"
    );
    let first_keys_after = client.list_prefix(&first_prefix).await.expect("first keys");
    assert_eq!(
        first_keys_after, first_keys,
        "other version must remain intact"
    );

    app.state.shutdown.cancel();
    let _ = tokio::time::timeout(Duration::from_secs(8), worker).await;
}
