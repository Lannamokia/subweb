#[expect(
    dead_code,
    reason = "shared test helpers are used by different integration binaries"
)]
mod common;

use axum::body::Body;
use axum::http::{HeaderValue, Request, StatusCode, header};
use common::{ASS_SAMPLE, TestApp, first_asset_id, send};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use subweb_server::media::queue::JobRegistry;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;

fn line_at(snapshot: &Value, index: usize) -> &Value {
    &snapshot["lines"][index]
}

#[tokio::test(flavor = "multi_thread")]
#[expect(
    clippy::too_many_lines,
    reason = "one end-to-end scenario is easier to audit as a single test"
)]
async fn core_import_edit_export_workflow() {
    let temp = tempfile::tempdir().expect("tempdir");
    let app = TestApp::new(temp.path()).await;

    let live = send(
        &app.app,
        Request::builder()
            .uri("/health/live")
            .body(Body::empty())
            .expect("request"),
    )
    .await;
    assert_eq!(live.status, StatusCode::OK);
    assert!(app.login("admin", "wrong-password").await.is_none());

    let preview = app
        .request(
            "POST",
            "/api/projects/import-preview",
            Some(json!({ "name": "测试", "ass": ASS_SAMPLE })),
            &app.admin,
            true,
        )
        .await;
    assert_eq!(preview.status, StatusCode::OK, "{}", preview.text());
    let preview = preview.json();
    assert_eq!(preview["lineCount"], 7);
    assert_eq!(preview["styles"].as_array().expect("styles").len(), 4);
    assert!(
        !preview["extraSections"]
            .as_array()
            .expect("extra")
            .iter()
            .any(|section| section
                .as_str()
                .unwrap_or_default()
                .contains("Aegisub Project Garbage"))
    );
    assert!(
        preview["dialogues"]
            .as_array()
            .expect("dialogues")
            .iter()
            .any(|line| line["text"] == "车站的钟, 仍旧停在离别的那一刻。")
    );

    let project_id = app.create_project().await;
    let snapshot = app.snapshot(&project_id).await;
    assert_eq!(snapshot["revision"], 1);
    assert_eq!(snapshot["lines"].as_array().expect("lines").len(), 7);
    assert!(
        snapshot["speakers"]
            .as_array()
            .expect("speakers")
            .iter()
            .any(|speaker| speaker["name"] == "少女" && speaker["lineCount"] == 2)
    );

    let first = line_at(&snapshot, 0).clone();
    let line_id = first["id"].as_str().expect("line id");
    let op_id = uuid::Uuid::new_v4().to_string();
    let update = json!([{
        "kind": "update-lines",
        "updates": [{ "id": line_id, "baseVersion": 1, "patch": { "text": "修改后的文本, 含逗号" } }]
    }]);
    let applied = app
        .operation(&project_id, &app.admin, &op_id, update.clone())
        .await;
    assert_eq!(applied.status, StatusCode::OK, "{}", applied.text());
    assert_eq!(applied.json()["revision"], 2);
    assert_eq!(applied.json()["duplicate"], false);

    let replay = app.operation(&project_id, &app.admin, &op_id, update).await;
    assert_eq!(replay.status, StatusCode::OK);
    assert_eq!(replay.json()["duplicate"], true);
    assert_eq!(replay.json()["revision"], 2);

    let stale = app
        .operation(
            &project_id,
            &app.admin,
            &uuid::Uuid::new_v4().to_string(),
            json!([{
                "kind": "update-lines",
                "updates": [{ "id": line_id, "baseVersion": 1, "patch": { "text": "stale" } }]
            }]),
        )
        .await;
    assert_eq!(stale.status, StatusCode::CONFLICT, "{}", stale.text());
    let stale_body = stale.json();
    assert_eq!(stale_body["ok"], false);
    assert_eq!(stale_body["reason"], "conflict");
    assert_eq!(stale_body["conflicts"][0]["serverLine"]["version"], 2);
    assert_eq!(
        stale_body["conflicts"][0]["serverLine"]["text"],
        "修改后的文本, 含逗号"
    );

    let source = line_at(&app.snapshot(&project_id).await, 3).clone();
    assert_eq!(source["actor"], "少女");
    let duplicated = app
        .request(
            "POST",
            &format!(
                "/api/projects/{project_id}/lines/{}/duplicate-empty",
                source["id"].as_str().expect("source id")
            ),
            Some(json!({ "styleRole": "foreign" })),
            &app.admin,
            true,
        )
        .await;
    assert_eq!(duplicated.status, StatusCode::OK, "{}", duplicated.text());
    let duplicated = duplicated.json();
    assert_eq!(duplicated["line"]["text"], "");
    assert_eq!(duplicated["line"]["style"], "外文");
    assert_eq!(duplicated["line"]["startMs"], source["startMs"]);
    assert_eq!(duplicated["line"]["endMs"], source["endMs"]);
    assert_eq!(duplicated["line"]["actor"], source["actor"]);
    assert_eq!(duplicated["line"]["comment"], source["comment"]);

    let speaker_id = app.snapshot(&project_id).await["speakers"]
        .as_array()
        .expect("speakers")
        .iter()
        .find(|speaker| speaker["name"] == "少女")
        .expect("speaker")["id"]
        .as_str()
        .expect("speaker id")
        .to_owned();
    let rename = app
        .operation(
            &project_id,
            &app.admin,
            &uuid::Uuid::new_v4().to_string(),
            json!([{ "kind": "rename-speaker", "id": speaker_id, "name": "少女A" }]),
        )
        .await;
    assert_eq!(rename.status, StatusCode::OK, "{}", rename.text());
    let renamed = app.snapshot(&project_id).await;
    assert!(
        renamed["lines"]
            .as_array()
            .expect("lines")
            .iter()
            .filter(|line| line["actor"] == "少女A")
            .count()
            >= 2
    );
    let rename_speaker = renamed["speakers"]
        .as_array()
        .expect("speakers")
        .iter()
        .find(|speaker| speaker["name"] == "少女A")
        .expect("renamed speaker");
    let merge = app
        .operation(
            &project_id,
            &app.admin,
            &uuid::Uuid::new_v4().to_string(),
            json!([{
                "kind": "merge-speakers",
                "fromIds": [rename_speaker["id"]],
                "intoId": renamed["speakers"].as_array().expect("speakers")[0]["id"]
            }]),
        )
        .await;
    assert_eq!(merge.status, StatusCode::OK, "{}", merge.text());
    let merged = app.snapshot(&project_id).await;
    assert!(
        !merged["speakers"]
            .as_array()
            .expect("speakers")
            .iter()
            .any(|speaker| speaker["name"] == "少女A")
    );

    let export = app
        .request(
            "GET",
            &format!("/api/projects/{project_id}/export.ass"),
            None,
            &app.admin,
            false,
        )
        .await;
    assert_eq!(export.status, StatusCode::OK);
    let text = export.text();
    assert!(text.contains("车站的钟, 仍旧停在离别的那一刻。"));
    assert!(!text.contains("[Aegisub Project Garbage]"));
    assert!(text.contains("[Fonts]"));
    let reparsed = subweb_server::ass::parse_ass(&text).expect("re-parse");
    let final_snapshot = app.snapshot(&project_id).await;
    assert_eq!(
        reparsed.lines.len(),
        final_snapshot["lines"].as_array().expect("lines").len()
    );
    for (parsed, stored) in reparsed
        .lines
        .iter()
        .zip(final_snapshot["lines"].as_array().expect("lines"))
    {
        assert_eq!(parsed.start_ms, stored["startMs"].as_i64().expect("start"));
        assert_eq!(parsed.end_ms, stored["endMs"].as_i64().expect("end"));
        assert_eq!(parsed.text, stored["text"].as_str().expect("text"));
        assert_eq!(parsed.actor, stored["actor"].as_str().expect("actor"));
        assert_eq!(
            parsed.comment,
            stored["comment"].as_bool().expect("comment")
        );
    }

    let reimport = app
        .request(
            "POST",
            "/api/projects/import-preview",
            Some(json!({ "name": "再次导入", "ass": text })),
            &app.admin,
            true,
        )
        .await;
    assert_eq!(reimport.status, StatusCode::OK, "{}", reimport.text());
    assert_eq!(
        reimport.json()["lineCount"].as_u64().expect("line count"),
        u64::try_from(final_snapshot["lines"].as_array().expect("lines").len())
            .expect("line count fits")
    );
}

#[tokio::test(flavor = "multi_thread")]
#[expect(
    clippy::too_many_lines,
    reason = "one end-to-end scenario is easier to audit as a single test"
)]
async fn roles_csrf_and_last_owner_protection() {
    let temp = tempfile::tempdir().expect("tempdir");
    let app = TestApp::new(temp.path()).await;
    let project_id = app.create_project().await;

    for (username, display_name) in [("viewer", "只读用户"), ("editor", "编辑用户")] {
        let created = app
            .request(
                "POST",
                "/api/users",
                Some(json!({
                    "username": username,
                    "displayName": display_name,
                    "password": format!("{username}-pass"),
                })),
                &app.admin,
                true,
            )
            .await;
        assert_eq!(created.status, StatusCode::OK, "{}", created.text());
    }
    let add_viewer = app
        .request(
            "POST",
            &format!("/api/projects/{project_id}/members"),
            Some(json!({ "username": "viewer", "role": "viewer" })),
            &app.admin,
            true,
        )
        .await;
    assert_eq!(add_viewer.status, StatusCode::OK, "{}", add_viewer.text());
    let add_editor = app
        .request(
            "POST",
            &format!("/api/projects/{project_id}/members"),
            Some(json!({ "username": "editor", "role": "editor" })),
            &app.admin,
            true,
        )
        .await;
    assert_eq!(add_editor.status, StatusCode::OK, "{}", add_editor.text());

    let viewer = app
        .login("viewer", "viewer-pass")
        .await
        .expect("viewer login");
    let editor = app
        .login("editor", "editor-pass")
        .await
        .expect("editor login");
    let snapshot = app
        .request(
            "GET",
            &format!("/api/projects/{project_id}"),
            None,
            &viewer,
            false,
        )
        .await;
    assert_eq!(snapshot.status, StatusCode::OK);
    let line_id = snapshot.json()["lines"][0]["id"]
        .as_str()
        .expect("line")
        .to_owned();

    let viewer_write = app
        .operation(
            &project_id,
            &viewer,
            &uuid::Uuid::new_v4().to_string(),
            json!([{
                "kind": "update-lines",
                "updates": [{ "id": line_id, "baseVersion": 1, "patch": { "text": "viewer" } }]
            }]),
        )
        .await;
    assert_eq!(
        viewer_write.status,
        StatusCode::FORBIDDEN,
        "{}",
        viewer_write.text()
    );

    let editor_write = app
        .operation(
            &project_id,
            &editor,
            &uuid::Uuid::new_v4().to_string(),
            json!([{
                "kind": "update-lines",
                "updates": [{ "id": line_id, "baseVersion": 1, "patch": { "text": "editor" } }]
            }]),
        )
        .await;
    assert_eq!(
        editor_write.status,
        StatusCode::OK,
        "{}",
        editor_write.text()
    );

    let viewer_manage = app
        .request(
            "POST",
            &format!("/api/projects/{project_id}/members"),
            Some(json!({ "username": "editor", "role": "viewer" })),
            &viewer,
            true,
        )
        .await;
    assert_eq!(viewer_manage.status, StatusCode::FORBIDDEN);

    let missing_csrf = app
        .request(
            "POST",
            &format!("/api/projects/{project_id}/members"),
            Some(json!({ "username": "editor", "role": "viewer" })),
            &app.admin,
            false,
        )
        .await;
    assert_eq!(missing_csrf.status, StatusCode::FORBIDDEN);

    let demote_last_owner = app
        .request(
            "PATCH",
            &format!("/api/projects/{project_id}/members/{}", app.admin.user_id),
            Some(json!({ "role": "viewer" })),
            &app.admin,
            true,
        )
        .await;
    assert_eq!(
        demote_last_owner.status,
        StatusCode::CONFLICT,
        "{}",
        demote_last_owner.text()
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn snapshots_restore_creates_new_revision() {
    let temp = tempfile::tempdir().expect("tempdir");
    let app = TestApp::new(temp.path()).await;
    let project_id = app.create_project().await;
    let snapshot = app.snapshot(&project_id).await;
    let line_id = snapshot["lines"][0]["id"]
        .as_str()
        .expect("line")
        .to_owned();
    let original = snapshot["lines"][0]["text"]
        .as_str()
        .expect("text")
        .to_owned();

    let created = app
        .request(
            "POST",
            &format!("/api/projects/{project_id}/snapshots"),
            Some(json!({})),
            &app.admin,
            true,
        )
        .await;
    assert_eq!(created.status, StatusCode::OK, "{}", created.text());
    let snapshot_id = created.json()["id"]
        .as_str()
        .expect("snapshot id")
        .to_owned();

    let changed = app
        .operation(
            &project_id,
            &app.admin,
            &uuid::Uuid::new_v4().to_string(),
            json!([{
                "kind": "update-lines",
                "updates": [{ "id": line_id, "baseVersion": 1, "patch": { "text": "changed" } }]
            }]),
        )
        .await;
    assert_eq!(changed.status, StatusCode::OK, "{}", changed.text());

    let restored = app
        .request(
            "POST",
            &format!("/api/projects/{project_id}/snapshots/{snapshot_id}/restore"),
            Some(json!({})),
            &app.admin,
            true,
        )
        .await;
    assert_eq!(restored.status, StatusCode::OK, "{}", restored.text());
    let restored = restored.json();
    assert_eq!(restored["revision"], 3);
    let after = app.snapshot(&project_id).await;
    assert_eq!(after["revision"], 3);
    assert_eq!(after["lines"][0]["text"], original);
}

#[tokio::test(flavor = "multi_thread")]
#[expect(
    clippy::too_many_lines,
    reason = "one end-to-end scenario is easier to audit as a single test"
)]
async fn websocket_presence_ping_and_operation() {
    let temp = tempfile::tempdir().expect("tempdir");
    let app = TestApp::new(temp.path()).await;
    let project_id = app.create_project().await;
    let line_id = app.snapshot(&project_id).await["lines"][0]["id"]
        .as_str()
        .expect("line")
        .to_owned();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("listener");
    let address = listener.local_addr().expect("addr");
    let router = app.app.clone();
    let shutdown = app.state.shutdown.clone();
    let server = tokio::spawn(async move {
        axum::serve(listener, router)
            .with_graceful_shutdown(async move { shutdown.cancelled().await })
            .await
            .expect("server");
    });

    let mut request = format!("ws://{address}/ws/projects/{project_id}")
        .into_client_request()
        .expect("request");
    request
        .headers_mut()
        .insert("Cookie", app.admin.cookie.parse().expect("cookie"));
    request.headers_mut().insert(
        "Origin",
        format!("http://{address}").parse().expect("origin"),
    );
    let (socket, _response) = tokio_tungstenite::connect_async(request)
        .await
        .expect("ws connect");
    let (mut sink, mut stream) = socket.split();
    let hello = tokio::time::timeout(std::time::Duration::from_secs(5), stream.next())
        .await
        .expect("hello timeout")
        .expect("hello message")
        .expect("hello frame");
    let hello_text = hello.to_text().expect("hello text");
    let hello: Value = serde_json::from_str(hello_text).expect("hello json");
    assert_eq!(hello["type"], "hello");
    assert_eq!(hello["revision"], 1);

    sink.send(tokio_tungstenite::tungstenite::Message::Text(
        json!({ "type": "ping" }).to_string().into(),
    ))
    .await
    .expect("send ping");
    let mut saw_pong = false;
    for _ in 0..4 {
        let message = tokio::time::timeout(std::time::Duration::from_secs(5), stream.next())
            .await
            .expect("pong timeout")
            .expect("pong message")
            .expect("pong frame");
        let value: Value =
            serde_json::from_str(message.to_text().expect("pong text")).expect("pong json");
        if value["type"] == "pong" {
            saw_pong = true;
            break;
        }
    }
    assert!(saw_pong);

    sink.send(tokio_tungstenite::tungstenite::Message::Text(
        json!({ "type": "presence", "editingLineId": line_id })
            .to_string()
            .into(),
    ))
    .await
    .expect("send presence");
    let mut editing_seen = false;
    for _ in 0..5 {
        let message = tokio::time::timeout(std::time::Duration::from_secs(5), stream.next())
            .await
            .expect("presence timeout")
            .expect("presence message")
            .expect("presence frame");
        let value: Value =
            serde_json::from_str(message.to_text().expect("presence text")).expect("presence json");
        if value["type"] == "presence"
            && value["users"]
                .as_array()
                .expect("users")
                .iter()
                .any(|user| user["editingLineId"] == line_id)
        {
            editing_seen = true;
            break;
        }
    }
    assert!(editing_seen);

    let operation_id = uuid::Uuid::new_v4().to_string();
    sink.send(tokio_tungstenite::tungstenite::Message::Text(
        json!({
            "type": "operation",
            "operationId": operation_id,
            "mutations": [{
                "kind": "update-lines",
                "updates": [{ "id": line_id, "baseVersion": 1, "patch": { "text": "ws edit" } }]
            }]
        })
        .to_string()
        .into(),
    ))
    .await
    .expect("send operation");
    let mut acknowledged = false;
    let mut operation_patch_checked = false;
    // Broadcast and ack are separate messages; presence/pong traffic may also be
    // queued. Collect until both the ack and the operation broadcast are seen.
    for _ in 0..8 {
        let message = tokio::time::timeout(std::time::Duration::from_secs(5), stream.next())
            .await
            .expect("ack timeout")
            .expect("ack message")
            .expect("ack frame");
        let value: Value =
            serde_json::from_str(message.to_text().expect("ack text")).expect("ack json");
        match value["type"].as_str() {
            Some("operation-ack") => {
                assert_eq!(value["operationId"], operation_id);
                assert_eq!(value["revision"], 2);
                acknowledged = true;
            }
            Some("operation") => {
                let update = value["mutations"]
                    .as_array()
                    .expect("mutations")
                    .iter()
                    .find(|mutation| mutation["kind"] == "update-lines")
                    .and_then(|mutation| mutation["updates"].as_array())
                    .and_then(|updates| updates.first())
                    .expect("update-lines broadcast");
                let patch = update["patch"].as_object().expect("patch object");
                assert_eq!(patch.get("text"), Some(&json!("ws edit")));
                for key in [
                    "startMs", "endMs", "style", "actor", "comment", "layer", "marginL", "marginR",
                    "marginV", "effect",
                ] {
                    assert!(
                        !patch.contains_key(key),
                        "patch leaked unmodified {key}: {patch:?}"
                    );
                }
                assert_eq!(
                    patch.len(),
                    1,
                    "patch must contain only the changed text field: {patch:?}"
                );
                operation_patch_checked = true;
            }
            _ => {}
        }
        if acknowledged && operation_patch_checked {
            break;
        }
    }
    assert!(acknowledged);
    assert!(
        operation_patch_checked,
        "operation broadcast patch not received"
    );

    drop(sink);
    app.state.shutdown.cancel();
    tokio::time::timeout(std::time::Duration::from_secs(5), server)
        .await
        .expect("server shutdown")
        .expect("server task");
}

#[tokio::test(flavor = "multi_thread")]
async fn login_rate_limit() {
    let temp = tempfile::tempdir().expect("tempdir");
    let app = TestApp::new(temp.path()).await;
    for _ in 0..8 {
        assert!(app.login("nobody", "wrong").await.is_none());
    }
    assert!(app.login("nobody", "wrong").await.is_none());
    let response = app
        .request(
            "POST",
            "/api/auth/login",
            Some(json!({ "username": "nobody", "password": "wrong" })),
            &app.admin,
            false,
        )
        .await;
    assert_eq!(response.status, StatusCode::TOO_MANY_REQUESTS);
}

#[tokio::test(flavor = "multi_thread")]
async fn oversized_upload_never_leaves_partial_asset_directories() {
    let temp = tempfile::tempdir().expect("tempdir");
    let app = TestApp::new_with_upload_limit(temp.path(), 1024).await;
    let project_id = app.create_project().await;
    let bytes = vec![0_u8; 2 * 1024 * 1024];
    let (boundary, body) = common::multipart_body("oversized.mp4", &bytes);
    let response = send(
        &app.app,
        Request::builder()
            .method("POST")
            .uri(format!("/api/projects/{project_id}/media"))
            .header(header::COOKIE, &app.admin.cookie)
            .header("x-csrf-token", &app.admin.csrf)
            .header(
                header::CONTENT_TYPE,
                format!("multipart/form-data; boundary={boundary}"),
            )
            .body(Body::from(body))
            .expect("request"),
    )
    .await;
    assert!(
        matches!(
            response.status,
            StatusCode::BAD_REQUEST | StatusCode::PAYLOAD_TOO_LARGE
        ),
        "{}",
        response.text()
    );
    let media_dir = app.state.config.media_dir();
    assert!(
        !media_dir.exists()
            || std::fs::read_dir(media_dir)
                .expect("media directory")
                .next()
                .is_none(),
        "failed upload must not leave partial UUID asset directories"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn project_delete_removes_database_and_local_media() {
    let temp = tempfile::tempdir().expect("tempdir");
    let app = TestApp::new(temp.path()).await;
    let project_id = app.create_project().await;
    let bytes = std::fs::read(
        std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../fixtures/test-media.mp4"),
    )
    .expect("media fixture");
    let (boundary, body) = common::multipart_body("delete.mp4", &bytes);
    let upload = send(
        &app.app,
        Request::builder()
            .method("POST")
            .uri(format!("/api/projects/{project_id}/media"))
            .header(header::COOKIE, &app.admin.cookie)
            .header("x-csrf-token", &app.admin.csrf)
            .header(
                header::CONTENT_TYPE,
                format!("multipart/form-data; boundary={boundary}"),
            )
            .body(Body::from(body))
            .expect("request"),
    )
    .await;
    assert_eq!(upload.status, StatusCode::OK, "{}", upload.text());
    let asset = subweb_server::service::latest_media_asset(&app.state.db.pool, &project_id)
        .await
        .expect("asset query")
        .expect("asset");
    let asset_dir = app.state.config.asset_dir(&asset.id);
    assert!(asset_dir.is_dir());

    let deleted = send(
        &app.app,
        Request::builder()
            .method("DELETE")
            .uri(format!("/api/projects/{project_id}"))
            .header(header::COOKIE, &app.admin.cookie)
            .header("x-csrf-token", &app.admin.csrf)
            .body(Body::empty())
            .expect("request"),
    )
    .await;
    assert_eq!(deleted.status, StatusCode::OK, "{}", deleted.text());
    assert!(!asset_dir.exists());
    let missing = app
        .request(
            "GET",
            &format!("/api/projects/{project_id}"),
            None,
            &app.admin,
            false,
        )
        .await;
    assert_eq!(missing.status, StatusCode::NOT_FOUND);
}

#[tokio::test(flavor = "multi_thread")]
#[expect(
    clippy::too_many_lines,
    reason = "one end-to-end scenario is easier to audit as a single test"
)]
async fn media_pipeline_with_real_ffmpeg() {
    if std::process::Command::new("ffmpeg")
        .arg("-version")
        .output()
        .is_err()
    {
        eprintln!("ffmpeg unavailable; skipping media integration test");
        return;
    }
    let temp = tempfile::tempdir().expect("tempdir");
    let app = TestApp::new(temp.path()).await;
    let project_id = app.create_project().await;
    let media_path = temp.path().join("test.mp4");
    let status = std::process::Command::new("ffmpeg")
        .args([
            "-y",
            "-hide_banner",
            "-loglevel",
            "error",
            "-f",
            "lavfi",
            "-i",
            "testsrc2=size=640x360:rate=25:duration=3",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=12000:sample_rate=48000:duration=3",
            "-c:v",
            "libx264",
            "-preset",
            "ultrafast",
            "-pix_fmt",
            "yuv420p",
            "-c:a",
            "aac",
            "-b:a",
            "96k",
            "-shortest",
        ])
        .arg(&media_path)
        .status()
        .expect("ffmpeg");
    assert!(status.success(), "ffmpeg failed");
    let bytes = std::fs::read(&media_path).expect("read media");
    let (boundary, body) = common::multipart_body("test.mp4", &bytes);
    let upload = send(
        &app.app,
        Request::builder()
            .method("POST")
            .uri(format!("/api/projects/{project_id}/media"))
            .header(header::COOKIE, &app.admin.cookie)
            .header("x-csrf-token", &app.admin.csrf)
            .header(
                header::CONTENT_TYPE,
                format!("multipart/form-data; boundary={boundary}"),
            )
            .body(Body::from(body))
            .expect("request"),
    )
    .await;
    assert_eq!(upload.status, StatusCode::OK, "{}", upload.text());

    let worker_state = app.state.clone();
    let worker = tokio::spawn(async move { subweb_server::worker::run_worker(worker_state).await });
    let mut ready = false;
    for _ in 0..240 {
        let asset = subweb_server::service::latest_media_asset(&app.state.db.pool, &project_id)
            .await
            .expect("asset");
        if let Some(asset) = asset {
            match asset.state {
                subweb_server::models::MediaState::Ready => {
                    ready = true;
                    break;
                }
                subweb_server::models::MediaState::Failed
                | subweb_server::models::MediaState::Cancelled => {
                    panic!("media failed: {:?}", asset.error);
                }
                _ => {}
            }
        }
        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
    }
    assert!(ready, "media did not become ready");

    let asset = subweb_server::service::latest_media_asset(&app.state.db.pool, &project_id)
        .await
        .expect("asset")
        .expect("asset exists");
    assert!(asset.duration_ms >= 2900, "duration {}", asset.duration_ms);
    assert_eq!(asset.width, 640);
    assert_eq!(asset.height, 360);
    assert!(!asset.tracks.is_empty());
    assert_ne!(asset.backend, "");
    let asset_id = first_asset_id(&app.state, &project_id).await;
    let asset_dir = app.state.config.asset_dir(&asset_id);
    assert!(asset_dir.join("hls/master.m3u8").is_file());
    assert!(asset_dir.join("hls/360p/stream.m3u8").is_file());
    assert!(asset_dir.join("spectrum/manifest.json").is_file());
    assert!(asset_dir.join("spectrum/0/0.bin").is_file());
    assert!(asset_dir.join("pcm.raw").is_file());
    assert!(asset_dir.join("keyframes.json").is_file());
    let manifest: Value = serde_json::from_slice(
        &std::fs::read(asset_dir.join("spectrum/manifest.json")).expect("manifest"),
    )
    .expect("manifest json");
    assert_eq!(manifest["sampleRate"], 48000);
    assert_eq!(manifest["fftSize"], 1024);
    assert_eq!(manifest["hopSize"], 64);
    assert_eq!(manifest["binCount"], 512);
    assert_eq!(manifest["version"], 3);
    assert_eq!(manifest["levels"].as_array().expect("levels").len(), 3);
    let base_ms = manifest["levels"][0]["msPerColumn"]
        .as_f64()
        .expect("base column duration");
    assert!((base_ms - 64.0 / 48.0).abs() < 1.0e-9);
    assert_eq!(manifest["levels"][1]["msPerColumn"], base_ms * 4.0);
    assert_eq!(manifest["levels"][2]["msPerColumn"], base_ms * 16.0);
    let audio_json: Value = serde_json::from_slice(
        &std::fs::read(asset_dir.join("audio.json")).expect("audio metadata"),
    )
    .expect("audio JSON");
    assert_eq!(audio_json["sampleRate"], 48_000);
    assert_eq!(audio_json["channels"], 2);
    assert_eq!(audio_json["format"], "s16le");
    let pcm = std::fs::metadata(asset_dir.join("pcm.raw"))
        .expect("pcm")
        .len();
    assert!(pcm >= 3 * 48_000 * 2 * 2, "pcm too short: {pcm}");

    let authorized = app
        .request(
            "GET",
            &format!("/api/media/{asset_id}/hls/master.m3u8"),
            None,
            &app.admin,
            false,
        )
        .await;
    assert_eq!(authorized.status, StatusCode::OK);
    assert!(authorized.text().contains("#EXTM3U"));
    assert!(
        authorized
            .text()
            .contains(&format!("?v={}", asset.updated_at))
    );
    assert_eq!(
        authorized.headers.get(header::CACHE_CONTROL),
        Some(&HeaderValue::from_static("private, no-cache"))
    );
    let unauthorized = send(
        &app.app,
        Request::builder()
            .uri(format!("/api/media/{asset_id}/hls/master.m3u8"))
            .body(Body::empty())
            .expect("request"),
    )
    .await;
    assert_eq!(unauthorized.status, StatusCode::UNAUTHORIZED);
    let ranged = send(
        &app.app,
        Request::builder()
            .uri(format!("/api/media/{asset_id}/hls/master.m3u8"))
            .header(header::COOKIE, &app.admin.cookie)
            .header(header::RANGE, "bytes=0-9")
            .body(Body::empty())
            .expect("request"),
    )
    .await;
    assert_eq!(ranged.status, StatusCode::PARTIAL_CONTENT);
    assert_eq!(ranged.body.len(), 10);

    let audio = app
        .request(
            "GET",
            &format!("/api/media/{asset_id}/audio?startMs=0&endMs=1000"),
            None,
            &app.admin,
            false,
        )
        .await;
    assert_eq!(audio.status, StatusCode::OK);
    assert_eq!(
        audio.headers.get("x-audio-sample-rate"),
        Some(&HeaderValue::from_static("48000"))
    );
    assert_eq!(
        audio.headers.get("x-audio-channels"),
        Some(&HeaderValue::from_static("2"))
    );
    assert_eq!(audio.body.len(), 48_000 * 2 * 4);
    let bandpass = std::process::Command::new("ffmpeg")
        .args([
            "-hide_banner",
            "-f",
            "s16le",
            "-ar",
            "48000",
            "-ac",
            "2",
            "-i",
        ])
        .arg(asset_dir.join("pcm.raw"))
        .args([
            "-t",
            "1",
            "-af",
            "bandpass=f=12000:width_type=h:w=1000,volumedetect",
            "-f",
            "null",
            "-",
        ])
        .output()
        .expect("ffmpeg bandpass");
    assert!(bandpass.status.success());
    let stderr = String::from_utf8_lossy(&bandpass.stderr);
    let mean = stderr
        .lines()
        .find_map(|line| line.split("mean_volume:").nth(1))
        .and_then(|value| value.trim().trim_end_matches(" dB").parse::<f64>().ok())
        .expect("mean volume");
    assert!(mean > -40.0, "12kHz component missing: {mean} dB");

    // Old assets without audio.json fall back to 16 kHz mono.
    std::fs::remove_file(asset_dir.join("audio.json")).expect("remove metadata");
    let legacy_audio = app
        .request(
            "GET",
            &format!("/api/media/{asset_id}/audio?startMs=0&endMs=1000"),
            None,
            &app.admin,
            false,
        )
        .await;
    assert_eq!(legacy_audio.status, StatusCode::OK);
    assert_eq!(
        legacy_audio.headers.get("x-audio-sample-rate"),
        Some(&HeaderValue::from_static("16000"))
    );
    assert_eq!(
        legacy_audio.headers.get("x-audio-channels"),
        Some(&HeaderValue::from_static("1"))
    );
    assert_eq!(legacy_audio.body.len(), 16_000 * 4);
    let tile = app
        .request(
            "GET",
            &format!("/api/media/{asset_id}/spectrum/0/0.bin"),
            None,
            &app.admin,
            false,
        )
        .await;
    assert_eq!(tile.status, StatusCode::OK);
    assert_eq!(tile.body.len(), 512 * 512);
    assert_eq!(
        tile.headers.get(header::CACHE_CONTROL),
        Some(&HeaderValue::from_static(
            "private, max-age=31536000, immutable"
        ))
    );

    let frame = app
        .request(
            "GET",
            &format!("/api/media/{asset_id}/frame?ms=1200"),
            None,
            &app.admin,
            false,
        )
        .await;
    assert_eq!(frame.status, StatusCode::OK, "{}", frame.text());
    assert_eq!(
        frame.headers.get(header::CONTENT_TYPE),
        Some(&HeaderValue::from_static("image/jpeg"))
    );
    let decoded_frame = image::load_from_memory(&frame.body).expect("decode frame");
    assert_eq!((decoded_frame.width(), decoded_frame.height()), (640, 360));

    let cancel = app
        .request(
            "POST",
            &format!("/api/projects/{project_id}/media/cancel"),
            Some(json!({})),
            &app.admin,
            true,
        )
        .await;
    assert_eq!(cancel.status, StatusCode::CONFLICT);
    app.state.shutdown.cancel();
    let worker_result = tokio::time::timeout(std::time::Duration::from_secs(15), worker)
        .await
        .expect("worker shutdown")
        .expect("worker task");
    assert!(worker_result.is_ok());
}

#[tokio::test]
async fn project_cover_is_normalized_versioned_and_project_scoped() {
    let temp = tempfile::tempdir().expect("tempdir");
    let app = TestApp::new(temp.path()).await;
    let project_id = app.create_project().await;
    let image = image::RgbImage::from_pixel(1280, 720, image::Rgb([20, 80, 160]));
    let mut jpeg = Vec::new();
    image::codecs::jpeg::JpegEncoder::new_with_quality(&mut jpeg, 90)
        .encode_image(&image)
        .expect("encode cover");
    let response = send(
        &app.app,
        Request::builder()
            .method("PUT")
            .uri(format!("/api/projects/{project_id}/cover"))
            .header(header::COOKIE, &app.admin.cookie)
            .header("x-csrf-token", &app.admin.csrf)
            .header(header::CONTENT_TYPE, "image/jpeg")
            .body(Body::from(jpeg))
            .expect("request"),
    )
    .await;
    assert_eq!(response.status, StatusCode::OK, "{}", response.text());
    let version = response.json()["coverVersion"]
        .as_i64()
        .expect("cover version");
    assert!(version > 0);
    let projects = app
        .request("GET", "/api/projects", None, &app.admin, false)
        .await
        .json();
    assert_eq!(projects[0]["coverVersion"], version);
    let cover = send(
        &app.app,
        Request::builder()
            .uri(format!("/api/projects/{project_id}/cover?v={version}"))
            .header(header::COOKIE, &app.admin.cookie)
            .body(Body::empty())
            .expect("request"),
    )
    .await;
    assert_eq!(cover.status, StatusCode::OK);
    assert_eq!(
        cover.headers.get(header::CONTENT_TYPE),
        Some(&HeaderValue::from_static("image/jpeg"))
    );
    assert_eq!(
        cover.headers.get(header::CACHE_CONTROL),
        Some(&HeaderValue::from_static(
            "private, max-age=31536000, immutable"
        ))
    );
    let decoded = image::load_from_memory(&cover.body).expect("decode stored cover");
    assert_eq!((decoded.width(), decoded.height()), (1280, 720));

    let mut wrong_size = Vec::new();
    image::codecs::jpeg::JpegEncoder::new_with_quality(&mut wrong_size, 90)
        .encode_image(&image::RgbImage::new(640, 360))
        .expect("encode wrong-size cover");
    let rejected = send(
        &app.app,
        Request::builder()
            .method("PUT")
            .uri(format!("/api/projects/{project_id}/cover"))
            .header(header::COOKIE, &app.admin.cookie)
            .header("x-csrf-token", &app.admin.csrf)
            .body(Body::from(wrong_size))
            .expect("request"),
    )
    .await;
    assert_eq!(rejected.status, StatusCode::BAD_REQUEST);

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
    assert!(
        !temp
            .path()
            .join("covers")
            .join(format!("{project_id}.jpg"))
            .exists()
    );
}

#[tokio::test]
async fn static_renderer_assets_use_fingerprinted_browser_cache() {
    let temp = tempfile::tempdir().expect("tempdir");
    let config = common::test_config(temp.path());
    std::fs::create_dir_all(config.web_dir.join("assets")).expect("assets directory");
    std::fs::write(config.web_dir.join("index.html"), "<!doctype html>").expect("index");
    std::fs::write(
        config.web_dir.join("assets/jassub-worker-test.wasm"),
        b"\0asm",
    )
    .expect("renderer WASM");
    let state = subweb_server::build_state(config).await.expect("state");
    let app = subweb_server::api::router(&state);

    for (path, expected) in [
        ("/", "private, no-cache"),
        (
            "/assets/jassub-worker-test.wasm",
            "private, max-age=31536000, immutable",
        ),
    ] {
        let response = send(
            &app,
            Request::builder()
                .uri(path)
                .body(Body::empty())
                .expect("request"),
        )
        .await;
        assert_eq!(response.status, StatusCode::OK, "{path}");
        assert_eq!(
            response.headers.get(header::CACHE_CONTROL),
            Some(&HeaderValue::from_str(expected).expect("cache header")),
            "{path}"
        );
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn user_management_and_password_rotation() {
    let temp = tempfile::tempdir().expect("tempdir");
    let app = TestApp::new(temp.path()).await;
    let created = app
        .request(
            "POST",
            "/api/users",
            Some(json!({
                "username": "operator",
                "displayName": "操作员",
                "password": "operator-pass",
                "isAdmin": false,
            })),
            &app.admin,
            true,
        )
        .await;
    assert_eq!(created.status, StatusCode::OK, "{}", created.text());
    let user_id = created.json()["id"].as_str().expect("user id").to_owned();
    let list = app
        .request("GET", "/api/users", None, &app.admin, false)
        .await;
    assert_eq!(list.status, StatusCode::OK);
    assert!(
        list.json()
            .as_array()
            .expect("users")
            .iter()
            .any(|user| user["username"] == "operator")
    );

    let duplicate = app
        .request(
            "POST",
            "/api/users",
            Some(json!({
                "username": "operator",
                "displayName": "duplicate",
                "password": "operator-pass",
            })),
            &app.admin,
            true,
        )
        .await;
    assert_eq!(duplicate.status, StatusCode::CONFLICT);

    let disabled = app
        .request(
            "PATCH",
            &format!("/api/users/{user_id}"),
            Some(json!({ "status": "disabled" })),
            &app.admin,
            true,
        )
        .await;
    assert_eq!(disabled.status, StatusCode::OK, "{}", disabled.text());
    assert!(app.login("operator", "operator-pass").await.is_none());

    let changed = app
        .request(
            "POST",
            "/api/me/password",
            Some(json!({
                "oldPassword": "test-pass-123",
                "newPassword": "new-admin-pass",
            })),
            &app.admin,
            true,
        )
        .await;
    assert_eq!(changed.status, StatusCode::OK, "{}", changed.text());
    let new_cookie = common::session_cookie(&changed.headers).expect("rotated cookie");
    let new_csrf = changed.json()["user"]["csrfToken"]
        .as_str()
        .expect("csrf")
        .to_owned();
    let me = app
        .request(
            "GET",
            "/api/me",
            None,
            &common::Login {
                cookie: new_cookie,
                csrf: new_csrf,
                user_id: app.admin.user_id.clone(),
            },
            false,
        )
        .await;
    assert_eq!(me.status, StatusCode::OK, "{}", me.text());
    let old_session = app.request("GET", "/api/me", None, &app.admin, false).await;
    assert_eq!(old_session.status, StatusCode::UNAUTHORIZED);
}

#[test]
fn job_registry_cancel_is_scoped() {
    let registry = JobRegistry::default();
    let token = registry.register("job-a");
    assert!(!token.is_cancelled());
    assert!(!registry.cancel("missing"));
    assert!(registry.cancel("job-a"));
    assert!(token.is_cancelled());
    registry.remove("job-a");
    assert!(!registry.cancel("job-a"));
}

#[expect(
    clippy::too_many_lines,
    reason = "one scenario covers profile permissions, snapshotting and retranscode"
)]
#[tokio::test(flavor = "multi_thread")]
async fn transcode_profiles_permissions_snapshot_and_retranscode() {
    if std::process::Command::new("ffmpeg")
        .arg("-version")
        .output()
        .is_err()
    {
        eprintln!("ffmpeg unavailable; skipping profile media test");
        return;
    }
    let temp = tempfile::tempdir().expect("tempdir");
    let app = TestApp::new(temp.path()).await;
    let project_id = app.create_project().await;
    let viewer_id = app
        .request(
            "POST",
            "/api/users",
            Some(json!({
                "username": "profile-viewer",
                "displayName": "Profile Viewer",
                "password": "viewer-pass",
            })),
            &app.admin,
            true,
        )
        .await
        .json()["id"]
        .as_str()
        .expect("viewer id")
        .to_owned();
    let _ = viewer_id;
    let add_member = app
        .request(
            "POST",
            &format!("/api/projects/{project_id}/members"),
            Some(json!({ "username": "profile-viewer", "role": "viewer" })),
            &app.admin,
            true,
        )
        .await;
    assert_eq!(add_member.status, StatusCode::OK);
    let viewer = app
        .login("profile-viewer", "viewer-pass")
        .await
        .expect("viewer login");

    let listed = app
        .request("GET", "/api/transcode-profiles", None, &app.admin, false)
        .await;
    assert_eq!(listed.status, StatusCode::OK, "{}", listed.text());
    let profiles = listed.json();
    let profiles = profiles.as_array().expect("profiles");
    assert!(profiles.len() >= 4);
    let hd = profiles
        .iter()
        .find(|profile| profile["id"] == "preset-cn-1-4")
        .expect("hd profile");
    assert_eq!(hd["audioKbps"], 192);
    assert!(
        (hd["bandwidth"]["singleOverheadMbps"]
            .as_f64()
            .unwrap_or(0.0)
            - 8.6016)
            .abs()
            < 0.01
    );
    assert!(
        (hd["bandwidth"]["estimatedTotalMbps"]
            .as_f64()
            .unwrap_or(0.0)
            - 34.4064)
            .abs()
            < 0.02
    );
    assert_eq!(
        hd["bandwidth"]["warnings"]
            .as_array()
            .expect("warnings")
            .len(),
        0
    );

    let viewer_write = app
        .request(
            "POST",
            "/api/transcode-profiles",
            Some(json!({
                "name": "viewer-profile",
                "renditions": [{ "height": 360, "videoKbps": 800, "maxrateKbps": 880, "bufsizeKbps": 1600 }],
                "audioKbps": 128,
            })),
            &viewer,
            true,
        )
        .await;
    assert_eq!(viewer_write.status, StatusCode::FORBIDDEN);

    let invalid = app
        .request(
            "POST",
            "/api/transcode-profiles",
            Some(json!({
                "name": "invalid",
                "renditions": [],
                "audioKbps": 128,
            })),
            &app.admin,
            true,
        )
        .await;
    assert_eq!(
        invalid.status,
        StatusCode::BAD_REQUEST,
        "{}",
        invalid.text()
    );

    let custom = app
        .request(
            "POST",
            "/api/transcode-profiles",
            Some(json!({
                "name": "snapshot-profile",
                "description": "snapshot test",
                "enabled": true,
                "sortOrder": 100,
                "renditions": [
                    { "height": 360, "videoKbps": 800, "maxrateKbps": 880, "bufsizeKbps": 1600 },
                    { "height": 240, "videoKbps": 400, "maxrateKbps": 440, "bufsizeKbps": 800 }
                ],
                "audioKbps": 96,
                "audienceMax": 20,
                "qsvLowPower": "off"
            })),
            &app.admin,
            true,
        )
        .await;
    assert_eq!(custom.status, StatusCode::OK, "{}", custom.text());
    let custom_id = custom.json()["id"].as_str().expect("custom id").to_owned();

    let high = app
        .request(
            "POST",
            "/api/transcode-profiles",
            Some(json!({
                "name": "over-budget",
                "renditions": [
                    { "height": 1080, "videoKbps": 9000, "maxrateKbps": 9900, "bufsizeKbps": 18000 }
                ],
                "audioKbps": 512,
                "audienceMax": 1000,
                "qsvLowPower": "auto"
            })),
            &app.admin,
            true,
        )
        .await;
    assert_eq!(high.status, StatusCode::OK, "{}", high.text());
    assert_ne!(
        high.json()["bandwidth"]["warnings"]
            .as_array()
            .expect("warnings")
            .len(),
        0
    );

    let media_path = temp.path().join("profile.mp4");
    let status = std::process::Command::new("ffmpeg")
        .args([
            "-y",
            "-hide_banner",
            "-loglevel",
            "error",
            "-f",
            "lavfi",
            "-i",
            "testsrc2=size=640x360:rate=25:duration=2",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=440:sample_rate=48000:duration=2",
            "-c:v",
            "libx264",
            "-preset",
            "ultrafast",
            "-pix_fmt",
            "yuv420p",
            "-c:a",
            "aac",
            "-b:a",
            "96k",
            "-shortest",
        ])
        .arg(&media_path)
        .status()
        .expect("ffmpeg");
    assert!(status.success());
    let bytes = std::fs::read(&media_path).expect("media");
    let (boundary, body) = common::multipart_body("profile.mp4", &bytes);
    let upload = send(
        &app.app,
        Request::builder()
            .method("POST")
            .uri(format!(
                "/api/projects/{project_id}/media?profileId={custom_id}"
            ))
            .header(header::COOKIE, &app.admin.cookie)
            .header("x-csrf-token", &app.admin.csrf)
            .header(
                header::CONTENT_TYPE,
                format!("multipart/form-data; boundary={boundary}"),
            )
            .body(Body::from(body))
            .expect("request"),
    )
    .await;
    assert_eq!(upload.status, StatusCode::OK, "{}", upload.text());

    // Editing the live profile must not affect the already queued task.
    let edited = app
        .request(
            "PATCH",
            &format!("/api/transcode-profiles/{custom_id}"),
            Some(json!({
                "name": "snapshot-profile",
                "description": "edited after upload",
                "enabled": true,
                "sortOrder": 100,
                "renditions": [
                    { "height": 240, "videoKbps": 300, "maxrateKbps": 330, "bufsizeKbps": 600 }
                ],
                "audioKbps": 64,
                "audienceMax": 20,
                "qsvLowPower": "off"
            })),
            &app.admin,
            true,
        )
        .await;
    assert_eq!(edited.status, StatusCode::OK, "{}", edited.text());

    let worker_state = app.state.clone();
    let worker = tokio::spawn(async move { subweb_server::worker::run_worker(worker_state).await });
    let mut asset = None;
    for _ in 0..200 {
        let current = subweb_server::service::latest_media_asset(&app.state.db.pool, &project_id)
            .await
            .expect("asset");
        if let Some(current) = &current {
            if current.state == subweb_server::models::MediaState::Ready {
                asset = Some(current.clone());
                break;
            }
            if matches!(
                current.state,
                subweb_server::models::MediaState::Failed
                    | subweb_server::models::MediaState::Cancelled
            ) {
                panic!("profile media failed: {:?}", current.error);
            }
        }
        tokio::time::sleep(std::time::Duration::from_millis(250)).await;
    }
    let asset = asset.expect("asset ready");
    assert_eq!(asset.profile_name, "snapshot-profile");
    assert_eq!(asset.qsv_low_power, "off");
    assert!(asset.renditions.contains(&"360p".to_owned()));
    assert!(asset.renditions.contains(&"240p".to_owned()));
    let asset_dir = app.state.config.asset_dir(&asset.id);
    assert!(asset_dir.join("hls/360p/stream.m3u8").is_file());
    assert!(asset_dir.join("hls/240p/stream.m3u8").is_file());
    let ready: Value =
        serde_json::from_slice(&std::fs::read(asset_dir.join("hls/ready.json")).expect("ready"))
            .expect("ready json");
    assert_eq!(ready["profileName"], "snapshot-profile");
    assert_eq!(ready["audioKbps"], 96);

    let only_240 = app
        .request(
            "POST",
            "/api/transcode-profiles",
            Some(json!({
                "name": "only-240",
                "enabled": true,
                "sortOrder": 110,
                "renditions": [
                    { "height": 240, "videoKbps": 300, "maxrateKbps": 330, "bufsizeKbps": 600 }
                ],
                "audioKbps": 64,
                "audienceMax": 4,
                "qsvLowPower": "off"
            })),
            &app.admin,
            true,
        )
        .await;
    assert_eq!(only_240.status, StatusCode::OK, "{}", only_240.text());
    let only_240_id = only_240.json()["id"].as_str().expect("id").to_owned();
    let retranscode = app
        .request(
            "POST",
            &format!("/api/projects/{project_id}/media/{}/retranscode", asset.id),
            Some(json!({ "profileId": only_240_id })),
            &app.admin,
            true,
        )
        .await;
    assert_eq!(retranscode.status, StatusCode::OK, "{}", retranscode.text());
    let mut retranscoded = false;
    for _ in 0..200 {
        let current = subweb_server::service::media_asset(&app.state.db.pool, &asset.id)
            .await
            .expect("asset")
            .expect("asset row");
        if current.state == subweb_server::models::MediaState::Ready
            && current.profile_name == "only-240"
        {
            assert_eq!(current.renditions, vec!["240p".to_owned()]);
            retranscoded = true;
            break;
        }
        assert!(
            current.state != subweb_server::models::MediaState::Failed,
            "retranscode failed: {:?}",
            current.error
        );
        tokio::time::sleep(std::time::Duration::from_millis(250)).await;
    }
    assert!(retranscoded);
    assert!(asset_dir.join("hls/240p/stream.m3u8").is_file());
    assert!(!asset_dir.join("hls/360p").exists());
    let ready: Value =
        serde_json::from_slice(&std::fs::read(asset_dir.join("hls/ready.json")).expect("ready"))
            .expect("ready json");
    assert_eq!(ready["profileName"], "only-240");
    assert_eq!(ready["audioKbps"], 64);

    app.state.shutdown.cancel();
    let worker_result = tokio::time::timeout(std::time::Duration::from_secs(15), worker)
        .await
        .expect("worker shutdown")
        .expect("worker task");
    assert!(worker_result.is_ok());
}

#[tokio::test(flavor = "multi_thread")]
async fn attachment_fonts_are_diagnosed_and_served() {
    use base64::Engine;
    use base64::engine::general_purpose::STANDARD;
    let temp = tempfile::tempdir().expect("tempdir");
    let app = TestApp::new(temp.path()).await;
    let project_id = app.create_project().await;
    let listed = app
        .request(
            "GET",
            &format!("/api/projects/{project_id}/attachments"),
            None,
            &app.admin,
            false,
        )
        .await;
    assert_eq!(listed.status, StatusCode::OK, "{}", listed.text());
    let attachments = listed.json();
    let dummy = attachments
        .as_array()
        .expect("attachments")
        .iter()
        .find(|attachment| attachment["kind"] == "font")
        .expect("sample font attachment");
    assert_eq!(dummy["available"], false);
    assert!(
        dummy["reason"]
            .as_str()
            .unwrap_or_default()
            .contains("不是可识别")
    );

    let font_bytes = include_bytes!("../../fixtures/fonts/SubwebOtherSans-Regular.ttf").to_vec();
    let attachment_id = uuid::Uuid::new_v4().to_string();
    let encoded = STANDARD.encode(&font_bytes);
    subweb_server::db_query!(
        "INSERT INTO attachments (id, project_id, kind, name, data, created_at) VALUES (?, ?, 'font', ?, ?, ?)",
    )
    .bind(&attachment_id)
    .bind(&project_id)
    .bind("real.ttf")
    .bind(encoded)
    .bind(subweb_server::auth::now_ms())
    .execute(&app.state.db.pool)
    .await
    .expect("insert attachment");

    let listed = app
        .request(
            "GET",
            &format!("/api/projects/{project_id}/attachments"),
            None,
            &app.admin,
            false,
        )
        .await
        .json();
    let real = listed
        .as_array()
        .expect("attachments")
        .iter()
        .find(|attachment| attachment["name"] == "real.ttf")
        .expect("real font");
    assert_eq!(real["available"], true);
    assert_eq!(real["size"], font_bytes.len());
    let content = app
        .request(
            "GET",
            &format!("/api/projects/{project_id}/attachments/{attachment_id}"),
            None,
            &app.admin,
            false,
        )
        .await;
    assert_eq!(content.status, StatusCode::OK);
    assert_eq!(content.body, font_bytes);
    assert_eq!(
        content
            .headers
            .get(header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok()),
        Some("font/ttf")
    );
}

async fn upload_project_font(
    app: &TestApp,
    project_id: &str,
    login: &common::Login,
    filename: &str,
    bytes: &[u8],
) -> common::ResponseParts {
    let (boundary, body) = common::multipart_body(filename, bytes);
    send(
        &app.app,
        Request::builder()
            .method("POST")
            .uri(format!("/api/projects/{project_id}/fonts"))
            .header(header::COOKIE, &login.cookie)
            .header("x-csrf-token", &login.csrf)
            .header(
                header::CONTENT_TYPE,
                format!("multipart/form-data; boundary={boundary}"),
            )
            .body(Body::from(body))
            .expect("request"),
    )
    .await
}

#[expect(
    clippy::too_many_lines,
    reason = "one scenario covers isolation, roles, formats, quotas and cleanup"
)]
#[tokio::test(flavor = "multi_thread")]
async fn project_fonts_are_isolated_validated_and_cleaned_up() {
    let ttf = include_bytes!("../../fixtures/fonts/SubwebTestSans-Regular.ttf");
    let other = include_bytes!("../../fixtures/fonts/SubwebOtherSans-Regular.ttf");
    let woff = include_bytes!("../../fixtures/fonts/SubwebTestSans-Regular.woff");
    let otf = include_bytes!("../../fixtures/fonts/SubwebOTF-Regular.otf");
    let temp = tempfile::tempdir().expect("tempdir");
    let app = TestApp::new(temp.path()).await;
    let project_a = app.create_project().await;
    let project_b = app.create_project().await;

    let a = upload_project_font(&app, &project_a, &app.admin, "same.ttf", ttf).await;
    assert_eq!(a.status, StatusCode::OK, "{}", a.text());
    let a_font = a.json();
    assert_eq!(a_font["originalName"], "same.ttf");
    assert_eq!(a_font["format"], "ttf");
    assert_eq!(a_font["family"], "SubwebTest Sans");
    assert_eq!(a_font["size"], ttf.len());
    let b = upload_project_font(&app, &project_b, &app.admin, "same.ttf", woff).await;
    assert_eq!(b.status, StatusCode::OK, "{}", b.text());
    let b_font = b.json();
    assert_eq!(b_font["format"], "woff");
    assert_ne!(a_font["sha256"], b_font["sha256"]);
    let a_font_id = a_font["id"].as_str().expect("a id").to_owned();
    let b_font_id = b_font["id"].as_str().expect("b id").to_owned();

    let list_a = app
        .request(
            "GET",
            &format!("/api/projects/{project_a}/fonts"),
            None,
            &app.admin,
            false,
        )
        .await;
    let list_b = app
        .request(
            "GET",
            &format!("/api/projects/{project_b}/fonts"),
            None,
            &app.admin,
            false,
        )
        .await;
    assert_eq!(list_a.json().as_array().expect("a").len(), 1);
    assert_eq!(list_b.json().as_array().expect("b").len(), 1);
    assert_eq!(list_a.json()[0]["id"], a_font_id);
    assert_eq!(list_b.json()[0]["id"], b_font_id);

    // Cross-project reads/deletes are constrained by both ids.
    for (project, font_id) in [(&project_a, &b_font_id), (&project_b, &a_font_id)] {
        let read = app
            .request(
                "GET",
                &format!("/api/projects/{project}/fonts/{font_id}"),
                None,
                &app.admin,
                false,
            )
            .await;
        assert_eq!(read.status, StatusCode::NOT_FOUND);
        let delete = app
            .request(
                "DELETE",
                &format!("/api/projects/{project}/fonts/{font_id}"),
                None,
                &app.admin,
                true,
            )
            .await;
        assert_eq!(delete.status, StatusCode::NOT_FOUND);
    }

    // Original download and SFNT conversion for WOFF.
    let original = app
        .request(
            "GET",
            &format!("/api/projects/{project_a}/fonts/{a_font_id}"),
            None,
            &app.admin,
            false,
        )
        .await;
    assert_eq!(original.status, StatusCode::OK);
    assert_eq!(original.body, ttf);
    let sfnt = app
        .request(
            "GET",
            &format!("/api/projects/{project_b}/fonts/{b_font_id}/sfnt"),
            None,
            &app.admin,
            false,
        )
        .await;
    assert_eq!(sfnt.status, StatusCode::OK);
    assert!(sfnt.body.starts_with(&[0x00, 0x01, 0x00, 0x00]));

    // Same project duplicate content is a conflict; same name + different content is allowed.
    let duplicate = upload_project_font(&app, &project_a, &app.admin, "copy.ttf", ttf).await;
    assert_eq!(duplicate.status, StatusCode::CONFLICT);
    let same_name_otf = upload_project_font(&app, &project_a, &app.admin, "same.ttf", otf).await;
    assert_eq!(
        same_name_otf.status,
        StatusCode::OK,
        "{}",
        same_name_otf.text()
    );
    assert_eq!(same_name_otf.json()["format"], "otf");
    let otf_id = same_name_otf.json()["id"]
        .as_str()
        .expect("otf id")
        .to_owned();

    // Invalid, TTC and size limits.
    let invalid = upload_project_font(&app, &project_a, &app.admin, "bad.ttf", b"not a font").await;
    assert_eq!(invalid.status, StatusCode::BAD_REQUEST);
    let ttc = upload_project_font(
        &app,
        &project_a,
        &app.admin,
        "collection.ttc",
        b"ttcf\x00\x00\x00\x00",
    )
    .await;
    assert_eq!(ttc.status, StatusCode::BAD_REQUEST);
    assert!(ttc.text().contains("TTC/OTC"));

    // Viewer can list/download but cannot upload/delete.
    let viewer_id = app
        .request(
            "POST",
            "/api/users",
            Some(json!({
                "username": "font-viewer",
                "displayName": "Font Viewer",
                "password": "viewer-pass",
            })),
            &app.admin,
            true,
        )
        .await
        .json()["id"]
        .as_str()
        .expect("viewer id")
        .to_owned();
    let _ = viewer_id;
    let member = app
        .request(
            "POST",
            &format!("/api/projects/{project_a}/members"),
            Some(json!({ "username": "font-viewer", "role": "viewer" })),
            &app.admin,
            true,
        )
        .await;
    assert_eq!(member.status, StatusCode::OK);
    let viewer = app
        .login("font-viewer", "viewer-pass")
        .await
        .expect("viewer");
    let viewer_list = app
        .request(
            "GET",
            &format!("/api/projects/{project_a}/fonts"),
            None,
            &viewer,
            false,
        )
        .await;
    assert_eq!(viewer_list.status, StatusCode::OK);
    let viewer_download = app
        .request(
            "GET",
            &format!("/api/projects/{project_a}/fonts/{a_font_id}/sfnt"),
            None,
            &viewer,
            false,
        )
        .await;
    assert_eq!(viewer_download.status, StatusCode::OK);
    let viewer_upload = upload_project_font(&app, &project_a, &viewer, "viewer.ttf", other).await;
    assert_eq!(viewer_upload.status, StatusCode::FORBIDDEN);
    let viewer_delete = app
        .request(
            "DELETE",
            &format!("/api/projects/{project_a}/fonts/{a_font_id}"),
            None,
            &viewer,
            true,
        )
        .await;
    assert_eq!(viewer_delete.status, StatusCode::FORBIDDEN);

    // Editor can upload/delete; viewer cannot.
    let editor_id = app
        .request(
            "POST",
            "/api/users",
            Some(json!({
                "username": "font-editor",
                "displayName": "Font Editor",
                "password": "editor-pass",
            })),
            &app.admin,
            true,
        )
        .await
        .json()["id"]
        .as_str()
        .expect("editor id")
        .to_owned();
    let _ = editor_id;
    let editor_member = app
        .request(
            "POST",
            &format!("/api/projects/{project_a}/members"),
            Some(json!({ "username": "font-editor", "role": "editor" })),
            &app.admin,
            true,
        )
        .await;
    assert_eq!(editor_member.status, StatusCode::OK);
    let editor = app
        .login("font-editor", "editor-pass")
        .await
        .expect("editor");
    let editor_font = upload_project_font(&app, &project_a, &editor, "editor.ttf", other).await;
    assert_eq!(editor_font.status, StatusCode::OK, "{}", editor_font.text());
    let editor_font_id = editor_font.json()["id"]
        .as_str()
        .expect("editor font id")
        .to_owned();
    let editor_delete = app
        .request(
            "DELETE",
            &format!("/api/projects/{project_a}/fonts/{editor_font_id}"),
            None,
            &editor,
            true,
        )
        .await;
    assert_eq!(editor_delete.status, StatusCode::OK);

    // Delete removes only the selected project's file.
    let font_dir_a = app.state.config.project_fonts_dir(&project_a);
    let font_dir_b = app.state.config.project_fonts_dir(&project_b);
    assert!(font_dir_a.is_dir());
    assert!(font_dir_b.is_dir());
    let delete = app
        .request(
            "DELETE",
            &format!("/api/projects/{project_a}/fonts/{a_font_id}"),
            None,
            &app.admin,
            true,
        )
        .await;
    assert_eq!(delete.status, StatusCode::OK);
    assert_eq!(std::fs::read_dir(&font_dir_a).expect("a dir").count(), 1);
    assert_eq!(std::fs::read_dir(&font_dir_b).expect("b dir").count(), 1);
    let b_after = app
        .request(
            "GET",
            &format!("/api/projects/{project_b}/fonts/{b_font_id}"),
            None,
            &app.admin,
            false,
        )
        .await;
    assert_eq!(b_after.status, StatusCode::OK);

    // Deleting a project removes its font directory only.
    let delete_project = app
        .request(
            "DELETE",
            &format!("/api/projects/{project_b}"),
            None,
            &app.admin,
            true,
        )
        .await;
    assert_eq!(delete_project.status, StatusCode::OK);
    assert!(!font_dir_b.exists());
    assert!(font_dir_a.exists());
    let _ = otf_id;

    // Over-limit instance checks per-file ceiling before parsing.
    let limited_temp = tempfile::tempdir().expect("limited temp");
    let limited = TestApp::new_with_font_limits(limited_temp.path(), 128, 50, 1024 * 1024).await;
    let limited_project = limited.create_project().await;
    let too_big =
        upload_project_font(&limited, &limited_project, &limited.admin, "large.ttf", ttf).await;
    assert_eq!(too_big.status, StatusCode::PAYLOAD_TOO_LARGE);
}

#[tokio::test(flavor = "multi_thread")]
async fn negative_spacing_is_inline_in_http_export_but_preserved_in_project() {
    let temp = tempfile::tempdir().expect("tempdir");
    let app = TestApp::new(temp.path()).await;
    let project_id = app.create_project().await;
    let snapshot = app.snapshot(&project_id).await;
    let mut styles = snapshot["styles"].as_array().expect("styles").clone();
    styles[1]["spacing"] = json!(-6.5);
    styles[2]["spacing"] = json!(4.0);
    let response = app
        .operation(
            &project_id,
            &app.admin,
            &uuid::Uuid::new_v4().to_string(),
            json!([{ "kind": "replace-styles", "styles": styles }]),
        )
        .await;
    assert_eq!(response.status, StatusCode::OK, "{}", response.text());

    let export = app
        .request(
            "GET",
            &format!("/api/projects/{project_id}/export.ass"),
            None,
            &app.admin,
            false,
        )
        .await;
    assert_eq!(export.status, StatusCode::OK, "{}", export.text());
    let text = export.text();
    let spacing = |name: &str| {
        text.lines()
            .find(|line| line.starts_with(&format!("Style: {name},")))
            .and_then(|line| line.split(", ").nth(13))
            .expect("style spacing")
            .to_owned()
    };
    assert_eq!(spacing("中文"), "0");
    assert_eq!(spacing("外文"), "4");
    assert!(text.contains("中文,少女,0,0,0,,{\\fsp-6.5}{\\an2}你终于回来了。"));
    assert!(text.contains("外文,少女,0,0,0,,{\\an2}おかえりなさい、と言いたかったの。"));

    let persisted = app.snapshot(&project_id).await;
    assert_eq!(persisted["styles"][1]["spacing"], -6.5);
    assert_eq!(persisted["styles"][2]["spacing"], 4.0);
}

#[tokio::test(flavor = "multi_thread")]
#[expect(
    clippy::too_many_lines,
    reason = "one end-to-end import/create/export/render scenario"
)]
async fn aegisub_header_comments_are_removed_on_import_and_export() {
    const HEAD: &str = r"  ; Script generated by Aegisub 3.4.2
	; http://www.aegisub.org/
[Script Info]
; Script generated by Aegisub 3.4.2
; http://www.aegisub.org/
Title: Header comments
ScriptType: v4.00+
PlayResX: 640
PlayResY: 360

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,DejaVu Sans,40,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,2,0,2,20,20,20,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Comment: 0,0:00:00.00,0:00:01.00,Default,,0,0,0,,Comment event mentions Aegisub
Dialogue: 0,0:00:01.00,0:00:03.00,Default,,0,0,0,,Aegisub dialogue text stays
";
    let temp = tempfile::tempdir().expect("tempdir");
    let app = TestApp::new(temp.path()).await;
    let ass = format!("\u{feff}{}", HEAD.replace('\n', "\r\n"));
    let preview = app
        .request(
            "POST",
            "/api/projects/import-preview",
            Some(json!({ "name": "Aegisub header", "ass": ass })),
            &app.admin,
            true,
        )
        .await;
    assert_eq!(preview.status, StatusCode::OK, "{}", preview.text());
    let upload_id = preview.json()["uploadId"]
        .as_str()
        .expect("uploadId")
        .to_owned();
    let created = app
        .request(
            "POST",
            "/api/projects",
            Some(json!({
                "name": "Aegisub header",
                "uploadId": upload_id,
                "chineseStyle": "Default",
                "foreignStyle": "Default",
            })),
            &app.admin,
            true,
        )
        .await;
    assert_eq!(created.status, StatusCode::OK, "{}", created.text());
    let project_id = created.json()["id"]
        .as_str()
        .expect("project id")
        .to_owned();

    let stored_preamble: String =
        subweb_server::db_query_scalar!("SELECT preamble FROM projects WHERE id = ?")
            .bind(&project_id)
            .fetch_one(&app.state.db.pool)
            .await
            .expect("preamble");
    let stored_preamble = stored_preamble.to_ascii_lowercase();
    assert!(!stored_preamble.contains("script generated by aegisub"));
    assert!(!stored_preamble.contains("aegisub.org"));

    let exported = app
        .request(
            "GET",
            &format!("/api/projects/{project_id}/export.ass"),
            None,
            &app.admin,
            false,
        )
        .await;
    assert_eq!(exported.status, StatusCode::OK, "{}", exported.text());
    let text = exported.text();
    assert!(text.starts_with("[Script Info]\n"), "{text:?}");
    assert!(
        !text
            .to_ascii_lowercase()
            .contains("script generated by aegisub")
    );
    assert!(!text.to_ascii_lowercase().contains("aegisub.org"));
    assert!(text.contains(
        "Comment: 0,0:00:00.00,0:00:01.00,Default,,0,0,0,,Comment event mentions Aegisub"
    ));
    assert!(text.contains("Aegisub dialogue text stays"));
    let reparsed = subweb_server::ass::parse_ass(&text).expect("re-parse exported ASS");
    assert_eq!(reparsed.lines.len(), 2);
    assert!(reparsed.preamble.iter().all(|line| line.trim().is_empty()));

    if std::process::Command::new("ffmpeg")
        .arg("-version")
        .output()
        .is_ok()
    {
        let ass_path = temp.path().join("header.ass");
        let png_path = temp.path().join("header.png");
        std::fs::write(&ass_path, &text).expect("write ASS");
        let status = std::process::Command::new("ffmpeg")
            .args([
                "-y",
                "-hide_banner",
                "-loglevel",
                "error",
                "-f",
                "lavfi",
                "-i",
                "color=c=black:s=640x360:d=1",
                "-vf",
                &format!("ass=filename={}", ass_path.display()),
                "-frames:v",
                "1",
            ])
            .arg(&png_path)
            .status()
            .expect("ffmpeg");
        assert!(
            status.success(),
            "ffmpeg/libass failed to read exported ASS"
        );
        assert!(std::fs::metadata(&png_path).expect("rendered PNG").len() > 0);
    } else {
        eprintln!("ffmpeg unavailable; skipped libass render check");
    }
}
