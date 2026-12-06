//! Administrator user deletion: permissions, tombstoning and ownership transfer.

#[expect(
    dead_code,
    reason = "shared test helpers are used by different integration binaries"
)]
mod common;

use axum::http::StatusCode;
use common::{ASS_SAMPLE, Login, TestApp};
use serde_json::{Value, json};
use sqlx::Row;

async fn create_user(app: &TestApp, username: &str, is_admin: bool) -> (Login, String) {
    let created = app
        .request(
            "POST",
            "/api/users",
            Some(json!({
                "username": username,
                "displayName": format!("Display {username}"),
                "password": "member-pass-123",
                "isAdmin": is_admin,
            })),
            &app.admin,
            true,
        )
        .await;
    assert_eq!(created.status, StatusCode::OK, "{}", created.text());
    let id = created.json()["id"].as_str().expect("user id").to_owned();
    let login = app.login(username, "member-pass-123").await.expect("login");
    (login, id)
}

async fn create_project_as(app: &TestApp, login: &Login, name: &str) -> String {
    let preview = app
        .request(
            "POST",
            "/api/projects/import-preview",
            Some(json!({ "name": name, "ass": ASS_SAMPLE })),
            login,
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
                "name": name,
                "uploadId": upload_id,
                "chineseStyle": "中文",
                "foreignStyle": "外文",
            })),
            login,
            true,
        )
        .await;
    assert_eq!(created.status, StatusCode::OK, "{}", created.text());
    created.json()["id"]
        .as_str()
        .expect("project id")
        .to_owned()
}

async fn delete_user(app: &TestApp, login: &Login, id: &str, csrf: bool) -> common::ResponseParts {
    app.request("DELETE", &format!("/api/users/{id}"), None, login, csrf)
        .await
}

#[tokio::test(flavor = "multi_thread")]
async fn delete_requires_admin_csrf_and_protects_self_and_last_admin() {
    let temp = tempfile::tempdir().expect("tempdir");
    let app = TestApp::new(temp.path()).await;
    let (member, member_id) = create_user(&app, "delete-member", false).await;

    let denied = delete_user(&app, &member, &app.admin.user_id, true).await;
    assert_eq!(denied.status, StatusCode::FORBIDDEN, "{}", denied.text());

    let no_csrf = delete_user(&app, &app.admin, &member_id, false).await;
    assert_eq!(no_csrf.status, StatusCode::FORBIDDEN, "{}", no_csrf.text());

    let missing = delete_user(&app, &app.admin, "missing-user", true).await;
    assert_eq!(missing.status, StatusCode::NOT_FOUND, "{}", missing.text());

    // The only active administrator cannot delete themselves.
    let last_admin = delete_user(&app, &app.admin, &app.admin.user_id, true).await;
    assert_eq!(
        last_admin.status,
        StatusCode::CONFLICT,
        "{}",
        last_admin.text()
    );
    assert!(last_admin.text().contains("last active administrator"));

    let (second_admin, second_admin_id) = create_user(&app, "delete-admin-two", true).await;
    let self_with_peer = delete_user(&app, &app.admin, &app.admin.user_id, true).await;
    assert_eq!(
        self_with_peer.status,
        StatusCode::CONFLICT,
        "{}",
        self_with_peer.text()
    );
    assert!(self_with_peer.text().contains("signed-in account"));

    let removed_admin = delete_user(&app, &app.admin, &second_admin_id, true).await;
    assert_eq!(
        removed_admin.status,
        StatusCode::OK,
        "{}",
        removed_admin.text()
    );
    assert!(
        app.login("delete-admin-two", "member-pass-123")
            .await
            .is_none()
    );
    assert_eq!(
        app.request("GET", "/api/me", None, &second_admin, false)
            .await
            .status,
        StatusCode::UNAUTHORIZED
    );

    let removed = delete_user(&app, &app.admin, &member_id, true).await;
    assert_eq!(removed.status, StatusCode::OK, "{}", removed.text());
    let again = delete_user(&app, &app.admin, &member_id, true).await;
    assert_eq!(again.status, StatusCode::NOT_FOUND, "{}", again.text());
    assert!(
        app.login("delete-member", "member-pass-123")
            .await
            .is_none()
    );
}

#[expect(
    clippy::too_many_lines,
    reason = "one scenario checks sessions, memberships, listings and history"
)]
#[tokio::test(flavor = "multi_thread")]
async fn delete_removes_sessions_and_memberships_but_keeps_history() {
    let temp = tempfile::tempdir().expect("tempdir");
    let app = TestApp::new(temp.path()).await;
    let project_id = app.create_project().await;
    let (member, member_id) = create_user(&app, "delete-history", false).await;

    let added = app
        .request(
            "POST",
            &format!("/api/projects/{project_id}/members"),
            Some(json!({ "username": "delete-history", "role": "editor" })),
            &app.admin,
            true,
        )
        .await;
    assert_eq!(added.status, StatusCode::OK, "{}", added.text());

    let snapshot = app
        .request(
            "GET",
            &format!("/api/projects/{project_id}"),
            None,
            &member,
            false,
        )
        .await;
    assert_eq!(snapshot.status, StatusCode::OK, "{}", snapshot.text());
    let line = &snapshot.json()["lines"][0];
    let line_id = line["id"].as_str().expect("line id");
    let version = line["version"].as_i64().expect("line version");
    let edit = app
        .operation(
            &project_id,
            &member,
            &uuid::Uuid::new_v4().to_string(),
            json!([{
                "kind": "update-lines",
                "updates": [{ "id": line_id, "baseVersion": version, "patch": { "text": "deleted user edit" } }]
            }]),
        )
        .await;
    assert_eq!(edit.status, StatusCode::OK, "{}", edit.text());

    let deleted = delete_user(&app, &app.admin, &member_id, true).await;
    assert_eq!(deleted.status, StatusCode::OK, "{}", deleted.text());

    assert_eq!(
        app.request("GET", "/api/me", None, &member, false)
            .await
            .status,
        StatusCode::UNAUTHORIZED
    );
    let sessions: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM sessions WHERE user_id = ?")
        .bind(&member_id)
        .fetch_one(&app.state.db.pool)
        .await
        .expect("count sessions");
    assert_eq!(sessions, 0);

    let users = app
        .request("GET", "/api/users", None, &app.admin, false)
        .await;
    assert_eq!(users.status, StatusCode::OK, "{}", users.text());
    assert!(
        users
            .json()
            .as_array()
            .expect("users")
            .iter()
            .all(|user| user["username"] != "delete-history")
    );

    let members = app
        .request(
            "GET",
            &format!("/api/projects/{project_id}/members"),
            None,
            &app.admin,
            false,
        )
        .await;
    let members = members.json();
    assert!(
        members
            .as_array()
            .expect("members")
            .iter()
            .all(|entry| entry["userId"] != member_id)
    );

    let operations = app
        .request(
            "GET",
            &format!("/api/projects/{project_id}/operations?after=0"),
            None,
            &app.admin,
            false,
        )
        .await;
    let operations = operations.json();
    let entry = operations
        .as_array()
        .expect("operations")
        .iter()
        .find(|entry| entry["userId"] == member_id)
        .expect("history entry");
    assert_eq!(entry["userName"], "Display delete-history");

    let row = sqlx::query("SELECT username, status, password_hash FROM users WHERE id = ?")
        .bind(&member_id)
        .fetch_one(&app.state.db.pool)
        .await
        .expect("tombstone row");
    assert_eq!(
        row.try_get::<String, _>("status").expect("status"),
        "deleted"
    );
    assert_eq!(
        row.try_get::<String, _>("username").expect("username"),
        format!("deleted-{member_id}")
    );
    assert_eq!(
        row.try_get::<String, _>("password_hash").expect("hash"),
        "!deleted"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn delete_sole_owner_transfers_project_and_keeps_font_attribution() {
    let temp = tempfile::tempdir().expect("tempdir");
    let app = TestApp::new(temp.path()).await;
    let (owner, owner_id) = create_user(&app, "delete-owner", false).await;
    let project_id = create_project_as(&app, &owner, "删除归属测试").await;

    let font = app
        .upload_file(
            &format!("/api/projects/{project_id}/fonts"),
            "SubwebOtherSans-Regular.ttf",
            "font/ttf",
            include_bytes!("../../fixtures/fonts/SubwebOtherSans-Regular.ttf"),
            &owner,
        )
        .await;
    assert_eq!(font.status, StatusCode::OK, "{}", font.text());

    let deleted = delete_user(&app, &app.admin, &owner_id, true).await;
    assert_eq!(deleted.status, StatusCode::OK, "{}", deleted.text());

    let snapshot = app
        .request(
            "GET",
            &format!("/api/projects/{project_id}"),
            None,
            &app.admin,
            false,
        )
        .await;
    assert_eq!(snapshot.status, StatusCode::OK, "{}", snapshot.text());
    let snapshot = snapshot.json();
    assert_eq!(snapshot["meta"]["name"], "删除归属测试");
    assert_eq!(snapshot["meta"]["createdBy"], "Display delete-owner");
    let lines = snapshot["lines"].as_array().expect("lines");
    assert_ne!(lines.len(), 0);

    let members = app
        .request(
            "GET",
            &format!("/api/projects/{project_id}/members"),
            None,
            &app.admin,
            false,
        )
        .await;
    let members = members.json();
    let entries = members.as_array().expect("members");
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0]["userId"], app.admin.user_id);
    assert_eq!(entries[0]["role"], "owner");

    let fonts = app
        .request(
            "GET",
            &format!("/api/projects/{project_id}/fonts"),
            None,
            &app.admin,
            false,
        )
        .await;
    assert_eq!(fonts.status, StatusCode::OK, "{}", fonts.text());
    let fonts: Value = fonts.json();
    assert_eq!(fonts.as_array().expect("fonts").len(), 1);
    assert_eq!(fonts[0]["uploadedBy"], owner_id);
    assert_eq!(fonts[0]["uploadedByName"], "Display delete-owner");

    let projects = app
        .request("GET", "/api/projects", None, &app.admin, false)
        .await;
    assert!(
        projects
            .json()
            .as_array()
            .expect("projects")
            .iter()
            .any(|project| project["id"] == project_id)
    );
}
