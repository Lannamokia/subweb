//! Project-owner user directory search permissions, shape and rate limit.

#[expect(
    dead_code,
    reason = "shared test helpers are used by different integration binaries"
)]
mod common;

use axum::http::StatusCode;
use common::TestApp;
use serde_json::json;

async fn create_user(app: &TestApp, username: &str) -> common::Login {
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

#[tokio::test(flavor = "multi_thread")]
async fn owner_directory_search_is_minimal_filtered_and_limited() {
    let temp = tempfile::tempdir().expect("tempdir");
    let app = TestApp::new(temp.path()).await;
    let project_id = app.create_project().await;
    let owner = create_user(&app, "dir-owner").await;
    let viewer = create_user(&app, "dir-viewer").await;
    create_user(&app, "dir-target").await;
    add_member(&app, &project_id, "dir-owner", "owner").await;
    add_member(&app, &project_id, "dir-viewer", "viewer").await;

    let denied = app
        .request("GET", "/api/users?query=dir", None, &viewer, false)
        .await;
    assert_eq!(denied.status, StatusCode::FORBIDDEN, "{}", denied.text());

    let search = app
        .request("GET", "/api/users?query=dir-target", None, &owner, false)
        .await;
    assert_eq!(search.status, StatusCode::OK, "{}", search.text());
    let body = search.json();
    let entries = body.as_array().expect("array");
    assert_eq!(entries.len(), 1, "{body}");
    let entry = &entries[0];
    assert_eq!(entry["username"], "dir-target");
    assert!(entry.get("isAdmin").is_none());
    assert!(entry.get("status").is_none());
    assert!(entry.get("createdAt").is_none());
    assert_eq!(
        entry
            .as_object()
            .expect("object")
            .keys()
            .collect::<Vec<_>>()
            .len(),
        3
    );

    let broad = app
        .request("GET", "/api/users?query=dir", None, &owner, false)
        .await;
    assert_eq!(broad.status, StatusCode::OK, "{}", broad.text());
    assert_eq!(broad.json().as_array().expect("array").len(), 3);

    // Administrator keeps the full account shape.
    let admin = app
        .request("GET", "/api/users", None, &app.admin, false)
        .await;
    let users = admin.json();
    let first = users.as_array().expect("users").first().expect("user");
    assert!(first.get("isAdmin").is_some());
    assert!(first.get("status").is_some());

    let mut limited = false;
    for _ in 0..35 {
        let response = app
            .request("GET", "/api/users?query=dir", None, &owner, false)
            .await;
        if response.status == StatusCode::TOO_MANY_REQUESTS {
            limited = true;
            break;
        }
        assert_eq!(response.status, StatusCode::OK, "{}", response.text());
    }
    assert!(limited, "owner directory search must be rate limited");
}
