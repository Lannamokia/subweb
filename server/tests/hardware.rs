//! Hardware probe/settings API and task snapshot tests.

#[expect(
    dead_code,
    reason = "shared test helpers are used by different integration binaries"
)]
mod common;

use axum::http::StatusCode;
use common::{TestApp, multipart_body, send};
use serde_json::json;

async fn login(app: &TestApp, username: &str, password: &str) -> common::Login {
    app.login(username, password).await.expect("login")
}

#[tokio::test(flavor = "multi_thread")]
#[expect(
    clippy::too_many_lines,
    reason = "one scenario covers status, permissions, probe, settings and persistence"
)]
async fn hardware_status_probe_settings_and_task_snapshot() {
    let temp = tempfile::tempdir().expect("tempdir");
    let app = TestApp::new(temp.path()).await;

    let status = app
        .request("GET", "/api/transcoder/hardware", None, &app.admin, false)
        .await;
    assert_eq!(status.status, StatusCode::OK, "{}", status.text());
    let body = status.json();
    assert_eq!(body["backends"].as_array().expect("backends").len(), 4);
    assert_eq!(body["configuredBackend"], "auto");
    let names = body["backends"]
        .as_array()
        .expect("backends")
        .iter()
        .map(|item| item["backend"].as_str().unwrap_or_default())
        .collect::<Vec<_>>();
    assert_eq!(names, ["nvenc", "qsv", "vaapi", "cpu"]);

    let created = app
        .request(
            "POST",
            "/api/users",
            Some(json!({
                "username": "hw-viewer",
                "displayName": "HW Viewer",
                "password": "viewer-pass-123",
            })),
            &app.admin,
            true,
        )
        .await;
    assert_eq!(created.status, StatusCode::OK, "{}", created.text());
    let viewer = login(&app, "hw-viewer", "viewer-pass-123").await;
    let reader = app
        .request("GET", "/api/transcoder/hardware", None, &viewer, false)
        .await;
    assert_eq!(reader.status, StatusCode::OK);

    let denied = app
        .request(
            "PUT",
            "/api/transcoder/settings",
            Some(json!({ "backend": "cpu", "qsvLowPower": "off" })),
            &viewer,
            true,
        )
        .await;
    assert_eq!(denied.status, StatusCode::FORBIDDEN);
    let invalid = app
        .request(
            "PUT",
            "/api/transcoder/settings",
            Some(json!({ "backend": "not-a-backend", "qsvLowPower": "auto" })),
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

    let no_csrf = send(
        &app.app,
        axum::http::Request::builder()
            .method("POST")
            .uri("/api/transcoder/probe")
            .header(axum::http::header::COOKIE, &app.admin.cookie)
            .body(axum::body::Body::empty())
            .expect("request"),
    )
    .await;
    assert_eq!(no_csrf.status, StatusCode::FORBIDDEN);

    let probe = app
        .request(
            "POST",
            "/api/transcoder/probe",
            Some(json!({})),
            &app.admin,
            true,
        )
        .await;
    assert_eq!(probe.status, StatusCode::OK, "{}", probe.text());
    let probed = probe.json();
    let backends = probed["backends"].as_array().expect("backends");
    let cpu = backends
        .iter()
        .find(|item| item["backend"] == "cpu")
        .expect("cpu");
    assert_eq!(cpu["probed"], true);
    assert_eq!(cpu["available"], true);
    assert!(probed["probedAt"].as_i64().expect("probedAt") > 0);
    if std::env::var("TEST_QSV").as_deref() == Ok("1") {
        let qsv = backends
            .iter()
            .find(|item| item["backend"] == "qsv")
            .expect("qsv");
        assert_eq!(qsv["available"], true, "{probed}");
        assert_eq!(qsv["lowPower"], true, "{probed}");
    }

    let saved = app
        .request(
            "PUT",
            "/api/transcoder/settings",
            Some(json!({ "backend": "cpu", "qsvLowPower": "off" })),
            &app.admin,
            true,
        )
        .await;
    assert_eq!(saved.status, StatusCode::OK, "{}", saved.text());
    assert_eq!(saved.json()["configuredBackend"], "cpu");
    assert_eq!(saved.json()["configuredQsvLowPower"], "off");

    let project_id = app.create_project().await;
    let (boundary, body) = multipart_body(
        "hw.mp4",
        &std::fs::read(
            std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../fixtures/test-media.mp4"),
        )
        .expect("fixture"),
    );
    let upload = send(
        &app.app,
        axum::http::Request::builder()
            .method("POST")
            .uri(format!("/api/projects/{project_id}/media"))
            .header(axum::http::header::COOKIE, &app.admin.cookie)
            .header("x-csrf-token", &app.admin.csrf)
            .header(
                axum::http::header::CONTENT_TYPE,
                format!("multipart/form-data; boundary={boundary}"),
            )
            .body(axum::body::Body::from(body))
            .expect("request"),
    )
    .await;
    assert_eq!(upload.status, StatusCode::OK, "{}", upload.text());
    let row = sqlx::query("SELECT transcoder_backend FROM media_assets WHERE project_id = ?")
        .bind(&project_id)
        .fetch_one(&app.state.db.pool)
        .await
        .expect("asset");
    let snapshot: String = sqlx::Row::try_get(&row, "transcoder_backend").expect("backend");
    assert_eq!(snapshot, "cpu");

    // A new AppState reads persisted settings from the same database.
    let url = format!("sqlite://{}/app.db", temp.path().display());
    let restarted = TestApp::new_with_url(temp.path(), Some(url)).await;
    let persisted = restarted
        .request(
            "GET",
            "/api/transcoder/hardware",
            None,
            &restarted.admin,
            false,
        )
        .await;
    assert_eq!(persisted.status, StatusCode::OK, "{}", persisted.text());
    assert_eq!(persisted.json()["configuredBackend"], "cpu");
    assert_eq!(persisted.json()["configuredQsvLowPower"], "off");
}
