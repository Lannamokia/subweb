//! Project font ZIP recursive import: nesting, filtering, limits and safety.

#[expect(
    dead_code,
    reason = "shared test helpers are used by different integration binaries"
)]
mod common;

use std::io::{Cursor, Write};
use std::path::Path;

use axum::http::StatusCode;
use common::TestApp;
use serde_json::json;
use zip::write::SimpleFileOptions;
use zip::{AesMode, CompressionMethod, ZipWriter};

fn font(name: &str) -> Vec<u8> {
    std::fs::read(
        Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../fixtures/fonts")
            .join(name),
    )
    .expect("font fixture")
}

fn zip_with(entries: &[(&str, &[u8])], encrypted: Option<&str>) -> Vec<u8> {
    let mut cursor = Cursor::new(Vec::new());
    {
        let mut writer = ZipWriter::new(&mut cursor);
        let base = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
        writer
            .add_directory("fonts/", base)
            .expect("directory entry");
        for (name, bytes) in entries {
            let options = if encrypted.is_some() {
                base.with_aes_encryption(AesMode::Aes256, encrypted.unwrap_or_default())
            } else {
                base
            };
            writer.start_file(*name, options).expect("start file");
            writer.write_all(bytes).expect("write entry");
        }
        writer.finish().expect("finish zip");
    }
    cursor.into_inner()
}

#[tokio::test(flavor = "multi_thread")]
async fn zip_imports_nested_fonts_and_reports_details() {
    let temp = tempfile::tempdir().expect("tempdir");
    let app = TestApp::new(temp.path()).await;
    let project_id = app.create_project().await;
    let ttf = font("SubwebTestSans-Regular.ttf");
    let otf = font("SubwebOTF-Regular.otf");
    let woff2 = font("SubwebTestSans-Regular.woff2");
    let archive = zip_with(
        &[
            ("fonts/nested/deep/test.ttf", &ttf),
            ("other/otf/font.otf", &otf),
            ("other/woff2/font.woff2", &woff2),
            ("dup/test-copy.ttf", &ttf),
            ("bad/broken.ttf", b"not a font"),
            ("../evil.ttf", &ttf),
            ("../escape/font.ttf", &ttf),
            ("__MACOSX/._test.ttf", &ttf),
            ("readme.txt", b"hello"),
        ],
        None,
    );
    let response = app
        .upload_file(
            &format!("/api/projects/{project_id}/fonts/import-zip"),
            "fonts.zip",
            "application/zip",
            &archive,
            &app.admin,
        )
        .await;
    assert_eq!(response.status, StatusCode::OK, "{}", response.text());
    let body = response.json();
    assert_eq!(body["totalEntries"], 10);
    assert_eq!(body["fontEntries"], 7);
    let imported = body["imported"].as_array().expect("imported");
    assert_eq!(imported.len(), 3, "{body}");
    assert!(
        imported
            .iter()
            .any(|item| item["originalName"] == "test.ttf")
    );
    assert!(
        imported
            .iter()
            .any(|item| item["originalName"] == "font.otf")
    );
    assert!(
        imported
            .iter()
            .any(|item| item["originalName"] == "font.woff2")
    );
    let skipped = body["skipped"].as_array().expect("skipped");
    assert!(
        skipped
            .iter()
            .any(|item| item["reason"] == "内容重复" && item["name"] == "dup/test-copy.ttf")
    );
    assert!(
        skipped
            .iter()
            .any(|item| item["reason"] == "非法路径" && item["name"] == "../evil.ttf")
    );
    assert!(skipped.iter().any(|item| item["reason"] == "macOS 资源叉"));
    assert!(skipped.iter().any(|item| item["reason"] == "非字体文件"));
    let errors = body["errors"].as_array().expect("errors");
    assert!(errors.iter().any(|item| item["name"] == "bad/broken.ttf"));

    let list = app
        .request(
            "GET",
            &format!("/api/projects/{project_id}/fonts"),
            None,
            &app.admin,
            false,
        )
        .await;
    assert_eq!(list.json().as_array().expect("fonts").len(), 3);
    assert!(!temp.path().join("evil.ttf").exists());
    assert!(!temp.path().join("escape").exists());
}

#[tokio::test(flavor = "multi_thread")]
async fn zip_rejects_encrypted_entries_and_enforces_limits() {
    let temp = tempfile::tempdir().expect("tempdir");
    let app = TestApp::new(temp.path()).await;
    let project_id = app.create_project().await;
    let encrypted = zip_with(
        &[("enc/secret.ttf", &font("SubwebTestSans-Regular.ttf"))],
        Some("password"),
    );
    let response = app
        .upload_file(
            &format!("/api/projects/{project_id}/fonts/import-zip"),
            "encrypted.zip",
            "application/zip",
            &encrypted,
            &app.admin,
        )
        .await;
    assert_eq!(response.status, StatusCode::OK, "{}", response.text());
    let body = response.json();
    assert_eq!(body["fontEntries"], 1);
    assert!(
        body["errors"]
            .as_array()
            .expect("errors")
            .iter()
            .any(|item| item["message"]
                .as_str()
                .unwrap_or_default()
                .contains("加密"))
    );

    let temp = tempfile::tempdir().expect("tempdir");
    let tiny = TestApp::new_with_zip_limits(temp.path(), 1024, 500, 10_000).await;
    let project_id = tiny.create_project().await;
    let archive = zip_with(&[("a.ttf", &font("SubwebTestSans-Regular.ttf"))], None);
    assert!(archive.len() > 1024);
    let response = tiny
        .upload_file(
            &format!("/api/projects/{project_id}/fonts/import-zip"),
            "too-big.zip",
            "application/zip",
            &archive,
            &tiny.admin,
        )
        .await;
    assert_eq!(response.status, StatusCode::PAYLOAD_TOO_LARGE);

    let temp = tempfile::tempdir().expect("tempdir");
    let entries =
        TestApp::new_with_zip_limits(temp.path(), 10 * 1024 * 1024, 3, 10 * 1024 * 1024).await;
    let project_id = entries.create_project().await;
    let archive = zip_with(
        &[
            ("1.ttf", b"a"),
            ("2.ttf", b"b"),
            ("3.ttf", b"c"),
            ("4.ttf", b"d"),
        ],
        None,
    );
    let response = entries
        .upload_file(
            &format!("/api/projects/{project_id}/fonts/import-zip"),
            "too-many.zip",
            "application/zip",
            &archive,
            &entries.admin,
        )
        .await;
    assert_eq!(response.status, StatusCode::PAYLOAD_TOO_LARGE);

    let temp = tempfile::tempdir().expect("tempdir");
    let uncompressed = TestApp::new_with_zip_limits(temp.path(), 10 * 1024 * 1024, 100, 1024).await;
    let project_id = uncompressed.create_project().await;
    let archive = zip_with(&[("big.ttf", &vec![0_u8; 4096])], None);
    let response = uncompressed
        .upload_file(
            &format!("/api/projects/{project_id}/fonts/import-zip"),
            "bomb.zip",
            "application/zip",
            &archive,
            &uncompressed.admin,
        )
        .await;
    assert_eq!(response.status, StatusCode::PAYLOAD_TOO_LARGE);
}

#[tokio::test(flavor = "multi_thread")]
async fn zip_import_requires_editor_and_csrf() {
    let temp = tempfile::tempdir().expect("tempdir");
    let app = TestApp::new(temp.path()).await;
    let project_id = app.create_project().await;
    let user = app
        .request(
            "POST",
            "/api/users",
            Some(json!({
                "username": "zip-viewer",
                "displayName": "Zip Viewer",
                "password": "viewer-pass-123",
            })),
            &app.admin,
            true,
        )
        .await;
    assert_eq!(user.status, StatusCode::OK);
    let member = app
        .request(
            "POST",
            &format!("/api/projects/{project_id}/members"),
            Some(json!({ "username": "zip-viewer", "role": "viewer" })),
            &app.admin,
            true,
        )
        .await;
    assert_eq!(member.status, StatusCode::OK);
    let viewer = app
        .login("zip-viewer", "viewer-pass-123")
        .await
        .expect("viewer");
    let archive = zip_with(&[("a.ttf", &font("SubwebTestSans-Regular.ttf"))], None);
    let denied = app
        .upload_file(
            &format!("/api/projects/{project_id}/fonts/import-zip"),
            "fonts.zip",
            "application/zip",
            &archive,
            &viewer,
        )
        .await;
    assert_eq!(denied.status, StatusCode::FORBIDDEN);

    let (boundary, body) = common::multipart_with_type("fonts.zip", "application/zip", &archive);
    let no_csrf = common::send(
        &app.app,
        axum::http::Request::builder()
            .method("POST")
            .uri(format!("/api/projects/{project_id}/fonts/import-zip"))
            .header(axum::http::header::COOKIE, &app.admin.cookie)
            .header(
                axum::http::header::CONTENT_TYPE,
                format!("multipart/form-data; boundary={boundary}"),
            )
            .body(axum::body::Body::from(body))
            .expect("request"),
    )
    .await;
    assert_eq!(no_csrf.status, StatusCode::FORBIDDEN);
}
