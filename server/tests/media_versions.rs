//! Media version activation/deletion, legacy fallback and local cleanup.

#[expect(
    dead_code,
    reason = "shared test helpers are used by different integration binaries"
)]
mod common;

use std::path::PathBuf;

use axum::http::StatusCode;
use common::{Login, TestApp};
use serde_json::{Value, json};
use sqlx::Row;

async fn create_user(app: &TestApp, username: &str) -> Login {
    let created = app
        .request(
            "POST",
            "/api/users",
            Some(json!({
                "username": username,
                "displayName": format!("Display {username}"),
                "password": "member-pass-123",
            })),
            &app.admin,
            true,
        )
        .await;
    assert_eq!(created.status, StatusCode::OK, "{}", created.text());
    app.login(username, "member-pass-123").await.expect("login")
}

async fn add_member(app: &TestApp, project_id: &str, username: &str, role: &str) {
    let response = app
        .request(
            "POST",
            &format!("/api/projects/{project_id}/members"),
            Some(json!({ "username": username, "role": role })),
            &app.admin,
            true,
        )
        .await;
    assert_eq!(response.status, StatusCode::OK, "{}", response.text());
}

async fn insert_asset(
    app: &TestApp,
    project_id: &str,
    id: &str,
    name: &str,
    state: &str,
    created_at: i64,
) -> PathBuf {
    let relative = format!("{id}/source.mp4");
    subweb_server::db_query!(
        "INSERT INTO media_assets (id, project_id, kind, original_name, path, storage_backend, \
         object_key, transcoder_backend, duration_ms, width, height, fps, tracks, state, progress, \
         backend, error, transcode_profile_id, profile_name, profile_json, qsv_low_power, \
         qsv_low_power_used, renditions, created_at, updated_at) \
         VALUES (?, ?, 'video', ?, ?, 'local', '', 'cpu', 4000, 1280, 720, 25, '[]', ?, 1, \
         'cpu', NULL, NULL, '测试档位', '{}', 'auto', 0, '[\"720p\"]', ?, ?)",
    )
    .bind(id)
    .bind(project_id)
    .bind(name)
    .bind(&relative)
    .bind(state)
    .bind(created_at)
    .bind(created_at)
    .execute(&app.state.db.pool)
    .await
    .expect("insert asset");
    let dir = app.state.config.asset_dir(id);
    std::fs::create_dir_all(dir.join("hls")).expect("hls dir");
    std::fs::create_dir_all(dir.join("spectrum")).expect("spectrum dir");
    std::fs::write(dir.join("source.mp4"), b"source").expect("source");
    std::fs::write(dir.join("hls/master.m3u8"), b"#EXTM3U\n").expect("hls");
    std::fs::write(dir.join("pcm.raw"), b"pcm").expect("pcm");
    std::fs::write(dir.join("keyframes.json"), b"[]").expect("keyframes");
    std::fs::write(dir.join("spectrum/manifest.json"), b"{}").expect("spectrum");
    dir
}

async fn set_active(app: &TestApp, project_id: &str, asset_id: &str) {
    subweb_server::db_query!(
        "INSERT INTO project_active_media (project_id, asset_id, updated_at) VALUES (?, ?, ?)",
    )
    .bind(project_id)
    .bind(asset_id)
    .bind(subweb_server::auth::now_ms())
    .execute(&app.state.db.pool)
    .await
    .expect("active pointer");
}

async fn versions(app: &TestApp, project_id: &str, login: &Login) -> Value {
    let response = app
        .request(
            "GET",
            &format!("/api/projects/{project_id}/media/versions"),
            None,
            login,
            false,
        )
        .await;
    assert_eq!(response.status, StatusCode::OK, "{}", response.text());
    response.json()
}

async fn activate(
    app: &TestApp,
    project_id: &str,
    asset_id: &str,
    login: &Login,
    csrf: bool,
) -> common::ResponseParts {
    app.request(
        "POST",
        &format!("/api/projects/{project_id}/media/versions/{asset_id}/activate"),
        None,
        login,
        csrf,
    )
    .await
}

async fn delete(
    app: &TestApp,
    project_id: &str,
    asset_id: &str,
    login: &Login,
    csrf: bool,
) -> common::ResponseParts {
    app.request(
        "DELETE",
        &format!("/api/projects/{project_id}/media/versions/{asset_id}"),
        None,
        login,
        csrf,
    )
    .await
}

#[tokio::test(flavor = "multi_thread")]
async fn ready_versions_switch_and_are_reflected_in_status_and_snapshot() {
    let temp = tempfile::tempdir().expect("tempdir");
    let app = TestApp::new(temp.path()).await;
    let project_id = app.create_project_flags(false, true).await;
    let viewer = create_user(&app, "version-viewer").await;
    let editor = create_user(&app, "version-editor").await;
    add_member(&app, &project_id, "version-viewer", "viewer").await;
    add_member(&app, &project_id, "version-editor", "editor").await;

    let now = subweb_server::auth::now_ms();
    let old_id = uuid::Uuid::new_v4().to_string();
    let new_id = uuid::Uuid::new_v4().to_string();
    insert_asset(&app, &project_id, &old_id, "old.mp4", "ready", now - 1000).await;
    insert_asset(&app, &project_id, &new_id, "new.mp4", "ready", now).await;
    set_active(&app, &project_id, &old_id).await;

    let list = versions(&app, &project_id, &viewer).await;
    let entries = list.as_array().expect("versions");
    assert_eq!(entries.len(), 2);
    assert_eq!(entries[0]["assetId"], new_id);
    assert_eq!(entries[0]["active"], false);
    assert_eq!(entries[1]["assetId"], old_id);
    assert_eq!(entries[1]["active"], true);
    assert_eq!(entries[1]["originalName"], "old.mp4");
    assert_eq!(entries[1]["profileName"], "测试档位");

    let status = app
        .request(
            "GET",
            &format!("/api/projects/{project_id}/media"),
            None,
            &viewer,
            false,
        )
        .await;
    assert_eq!(status.json()["assetId"], old_id);
    let snapshot = app
        .request(
            "GET",
            &format!("/api/projects/{project_id}"),
            None,
            &viewer,
            false,
        )
        .await;
    assert_eq!(snapshot.json()["media"]["assetId"], old_id);

    let denied = activate(&app, &project_id, &new_id, &viewer, true).await;
    assert_eq!(denied.status, StatusCode::FORBIDDEN, "{}", denied.text());
    let no_csrf = activate(&app, &project_id, &new_id, &editor, false).await;
    assert_eq!(no_csrf.status, StatusCode::FORBIDDEN, "{}", no_csrf.text());

    let other_project = app.create_project().await;
    add_member(&app, &other_project, "version-editor", "editor").await;
    let cross = activate(&app, &other_project, &new_id, &editor, true).await;
    assert_eq!(cross.status, StatusCode::NOT_FOUND, "{}", cross.text());

    let switched = activate(&app, &project_id, &new_id, &editor, true).await;
    assert_eq!(switched.status, StatusCode::OK, "{}", switched.text());
    assert_eq!(switched.json()["assetId"], new_id);
    let status = app
        .request(
            "GET",
            &format!("/api/projects/{project_id}/media"),
            None,
            &viewer,
            false,
        )
        .await;
    assert_eq!(status.json()["assetId"], new_id);
    let snapshot = app
        .request(
            "GET",
            &format!("/api/projects/{project_id}"),
            None,
            &viewer,
            false,
        )
        .await;
    assert_eq!(snapshot.json()["media"]["assetId"], new_id);

    let back = activate(&app, &project_id, &old_id, &editor, true).await;
    assert_eq!(back.status, StatusCode::OK, "{}", back.text());
    assert_eq!(back.json()["assetId"], old_id);
    let audit: i64 = subweb_server::db_query_scalar!(
        "SELECT COUNT(*) FROM project_audit WHERE project_id = ? AND action = 'media.activate'",
    )
    .bind(&project_id)
    .fetch_one(&app.state.db.pool)
    .await
    .expect("audit count");
    assert!(audit >= 2);
}

#[tokio::test(flavor = "multi_thread")]
#[expect(
    clippy::too_many_lines,
    reason = "one scenario covers all delete guards and storage cleanup"
)]
async fn delete_guards_and_removes_database_jobs_and_local_directory() {
    let temp = tempfile::tempdir().expect("tempdir");
    let app = TestApp::new(temp.path()).await;
    let project_id = app.create_project_flags(false, true).await;
    let viewer = create_user(&app, "delete-version-viewer").await;
    let editor = create_user(&app, "delete-version-editor").await;
    add_member(&app, &project_id, "delete-version-viewer", "viewer").await;
    add_member(&app, &project_id, "delete-version-editor", "editor").await;

    let now = subweb_server::auth::now_ms();
    let current_id = uuid::Uuid::new_v4().to_string();
    let old_id = uuid::Uuid::new_v4().to_string();
    let queued_id = uuid::Uuid::new_v4().to_string();
    let current_dir =
        insert_asset(&app, &project_id, &current_id, "current.mp4", "ready", now).await;
    let old_dir = insert_asset(&app, &project_id, &old_id, "old.mp4", "ready", now - 1000).await;
    let queued_dir = insert_asset(
        &app,
        &project_id,
        &queued_id,
        "queued.mp4",
        "queued",
        now - 2000,
    )
    .await;
    set_active(&app, &project_id, &current_id).await;
    subweb_server::db_query!(
        "INSERT INTO processing_jobs (id, project_id, asset_id, kind, state, progress, attempts, \
         max_attempts, idempotency_key, created_at, updated_at) \
         VALUES (?, ?, ?, 'retry', 'failed', 0, 1, 3, ?, ?, ?)",
    )
    .bind(uuid::Uuid::new_v4().to_string())
    .bind(&project_id)
    .bind(&old_id)
    .bind(format!("delete-test-{}", uuid::Uuid::new_v4()))
    .bind(now)
    .bind(now)
    .execute(&app.state.db.pool)
    .await
    .expect("job");

    let viewer_denied = delete(&app, &project_id, &old_id, &viewer, true).await;
    assert_eq!(
        viewer_denied.status,
        StatusCode::FORBIDDEN,
        "{}",
        viewer_denied.text()
    );
    let no_csrf = delete(&app, &project_id, &old_id, &editor, false).await;
    assert_eq!(no_csrf.status, StatusCode::FORBIDDEN, "{}", no_csrf.text());
    let other_project = app.create_project().await;
    add_member(&app, &other_project, "delete-version-editor", "editor").await;
    let cross = delete(&app, &other_project, &old_id, &editor, true).await;
    assert_eq!(cross.status, StatusCode::NOT_FOUND, "{}", cross.text());

    let current_delete = delete(&app, &project_id, &current_id, &editor, true).await;
    assert_eq!(
        current_delete.status,
        StatusCode::CONFLICT,
        "{}",
        current_delete.text()
    );
    assert!(current_delete.text().contains("active media version"));
    let queued_delete = delete(&app, &project_id, &queued_id, &editor, true).await;
    assert_eq!(
        queued_delete.status,
        StatusCode::CONFLICT,
        "{}",
        queued_delete.text()
    );

    let removed = delete(&app, &project_id, &old_id, &editor, true).await;
    assert_eq!(removed.status, StatusCode::OK, "{}", removed.text());
    let asset_count: i64 =
        subweb_server::db_query_scalar!("SELECT COUNT(*) FROM media_assets WHERE id = ?")
            .bind(&old_id)
            .fetch_one(&app.state.db.pool)
            .await
            .expect("asset count");
    assert_eq!(asset_count, 0);
    let job_count: i64 =
        subweb_server::db_query_scalar!("SELECT COUNT(*) FROM processing_jobs WHERE asset_id = ?")
            .bind(&old_id)
            .fetch_one(&app.state.db.pool)
            .await
            .expect("job count");
    assert_eq!(job_count, 0);
    assert!(!old_dir.exists(), "deleted asset directory must be removed");
    assert!(current_dir.exists(), "current asset directory must remain");
    assert!(
        queued_dir.exists(),
        "processing asset directory must remain"
    );

    let list = versions(&app, &project_id, &viewer).await;
    let ids = list
        .as_array()
        .expect("versions")
        .iter()
        .map(|entry| entry["assetId"].as_str().unwrap_or_default())
        .collect::<Vec<_>>();
    assert!(!ids.contains(&old_id.as_str()));
    assert!(ids.contains(&current_id.as_str()));
    assert!(ids.contains(&queued_id.as_str()));

    let audit: i64 = subweb_server::db_query_scalar!(
        "SELECT COUNT(*) FROM project_audit WHERE project_id = ? AND action = 'media.delete' AND result = 'ok'",
    )
    .bind(&project_id)
    .fetch_one(&app.state.db.pool)
    .await
    .expect("audit count");
    assert_eq!(audit, 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn upload_keeps_real_filename_and_legacy_pointer_falls_back_to_newest() {
    let temp = tempfile::tempdir().expect("tempdir");
    let app = TestApp::new(temp.path()).await;
    let project_id = app.create_project().await;
    let uploaded = app
        .upload_file(
            &format!("/api/projects/{project_id}/media"),
            "My Movie.mkv",
            "video/x-matroska",
            b"fake video bytes",
            &app.admin,
        )
        .await;
    assert_eq!(uploaded.status, StatusCode::OK, "{}", uploaded.text());
    let status = uploaded.json();
    let asset_id = status["assetId"].as_str().expect("asset id").to_owned();
    assert_eq!(status["state"], "queued");
    let row =
        subweb_server::db_query!("SELECT original_name, path FROM media_assets WHERE id = ?",)
            .bind(&asset_id)
            .fetch_one(&app.state.db.pool)
            .await
            .expect("asset row");
    assert_eq!(
        row.try_get::<String, _>("original_name").expect("name"),
        "My Movie.mkv"
    );
    assert!(
        row.try_get::<String, _>("path")
            .expect("path")
            .ends_with("source.mkv")
    );
    let active: String = subweb_server::db_query_scalar!(
        "SELECT asset_id FROM project_active_media WHERE project_id = ?"
    )
    .bind(&project_id)
    .fetch_one(&app.state.db.pool)
    .await
    .expect("active pointer");
    assert_eq!(active, asset_id);

    // Simulate a legacy database that has assets but no active pointer.
    let legacy_project = app.create_project().await;
    let now = subweb_server::auth::now_ms();
    let older = uuid::Uuid::new_v4().to_string();
    let newer = uuid::Uuid::new_v4().to_string();
    insert_asset(
        &app,
        &legacy_project,
        &older,
        "older.mp4",
        "ready",
        now - 1000,
    )
    .await;
    insert_asset(&app, &legacy_project, &newer, "newer.mp4", "ready", now).await;
    let fallback = subweb_server::service::current_media_asset(&app.state.db.pool, &legacy_project)
        .await
        .expect("fallback")
        .expect("asset");
    assert_eq!(fallback.id, newer);

    // Same statement as migration 0007 backfills the newest version.
    subweb_server::db_query!(
        "INSERT INTO project_active_media (project_id, asset_id, updated_at) \
         SELECT m.project_id, m.id, m.created_at FROM media_assets m \
         WHERE m.project_id = ? AND m.id = ( \
             SELECT m2.id FROM media_assets m2 WHERE m2.project_id = m.project_id \
             ORDER BY m2.created_at DESC, m2.id DESC LIMIT 1 \
         )",
    )
    .bind(&legacy_project)
    .execute(&app.state.db.pool)
    .await
    .expect("backfill");
    let list = versions(&app, &legacy_project, &app.admin).await;
    let active = list
        .as_array()
        .expect("versions")
        .iter()
        .find(|entry| entry["active"] == true)
        .expect("active version");
    assert_eq!(active["assetId"], newer);

    // Deleting the pointer (older deployment) must still read the newest asset.
    subweb_server::db_query!("DELETE FROM project_active_media WHERE project_id = ?")
        .bind(&legacy_project)
        .execute(&app.state.db.pool)
        .await
        .expect("remove pointer");
    let fallback = subweb_server::service::current_media_asset(&app.state.db.pool, &legacy_project)
        .await
        .expect("fallback")
        .expect("asset");
    assert_eq!(fallback.id, newer);
}
