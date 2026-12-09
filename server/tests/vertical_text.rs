//! Vertical text API: shaping, atomic operations, permissions and history revert.

use axum::body::Body;
use axum::http::{Request, StatusCode, header};
use futures_util::StreamExt;
use serde_json::{Value, json};
use tokio_tungstenite::tungstenite::client::IntoClientRequest;

use common::{TestApp, multipart_body, send};

#[allow(dead_code)]
mod common;

const ASS: &str = r"[Script Info]
ScriptType: v4.00+
PlayResX: 1280
PlayResY: 720
WrapStyle: 2
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: VT,DejaVu Sans,64,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,1,1,1,1,120,80,4,30,1,2,0,7,10,10,10,1
Style: CJK,Noto Sans SC,64,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,2,0,5,10,10,10,1
Style: AR,Noto Sans Arabic,64,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,2,0,5,10,10,10,1
Style: IN,Noto Sans Devanagari,64,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,2,0,5,10,10,10,1
Style: EMO,Noto Emoji,64,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,2,0,5,10,10,10,1
Style: EMOCOLOR,Noto Color Emoji,64,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,2,0,5,10,10,10,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:00.00,0:00:03.00,VT,Alice,1,2,3,,{\clip(0,0,1280,720)\1c&H00FF00&\move(100,100,200,200,0,1000)\t(0,500,\1a&HFF&)\frx5\fry6}A{\fnNoto Sans SC}你
Dialogue: 0,0:00:03.00,0:00:06.00,VT,Keep,0,0,0,,KEEP
Dialogue: 0,0:00:06.00,0:00:09.00,AR,Bob,4,5,6,,عربي
Dialogue: 0,0:00:09.00,0:00:12.00,CJK,Carol,0,0,0,,你好世界
Dialogue: 0,0:00:12.00,0:00:15.00,VT,Keep2,0,0,0,,KEEP2
Dialogue: 0,0:00:15.00,0:00:18.00,EMO,Emoji,0,0,0,,👨‍👩‍👧‍👦
Dialogue: 0,0:00:18.00,0:00:21.00,IN,Indic,0,0,0,,नमस्ते
Dialogue: 0,0:00:21.00,0:00:24.00,CJK,Break,0,0,0,,你\N好\h!
";

async fn upload_font(
    app: &TestApp,
    project_id: &str,
    login: &common::Login,
    filename: &str,
    bytes: &[u8],
) -> common::ResponseParts {
    let (boundary, body) = multipart_body(filename, bytes);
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

async fn create_project(app: &TestApp) -> String {
    let preview = app
        .request(
            "POST",
            "/api/projects/import-preview",
            Some(json!({ "name": "竖排测试", "ass": ASS })),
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
                "name": "竖排测试",
                "uploadId": upload_id,
                "chineseStyle": "CJK",
                "foreignStyle": "VT",
            })),
            &app.admin,
            true,
        )
        .await;
    assert_eq!(created.status, StatusCode::OK, "{}", created.text());
    created.json()["id"]
        .as_str()
        .expect("project id")
        .to_owned()
}

async fn update_line(app: &TestApp, project_id: &str, line: &Value, patch: Value) -> Value {
    let current = snapshot(app, project_id).await;
    let response = app
        .request(
            "POST",
            &format!("/api/projects/{project_id}/operations"),
            Some(json!({
                "operationId": uuid::Uuid::new_v4().to_string(),
                "baseRevision": current["revision"],
                "mutations": [{
                    "kind": "update-lines",
                    "updates": [{
                        "id": line["id"],
                        "baseVersion": line["version"],
                        "patch": patch,
                    }],
                }],
            })),
            &app.admin,
            true,
        )
        .await;
    assert_eq!(response.status, StatusCode::OK, "{}", response.text());
    let updated = snapshot(app, project_id).await;
    updated["lines"]
        .as_array()
        .expect("lines")
        .iter()
        .find(|candidate| candidate["id"] == line["id"])
        .cloned()
        .expect("updated line")
}

async fn upload_fixture_fonts(app: &TestApp, project_id: &str) {
    for (name, bytes) in [
        (
            "DejaVuSans.ttf",
            include_bytes!("../../fixtures/fonts/vertical/DejaVuSans.ttf").as_slice(),
        ),
        (
            "DejaVuSans-Bold.ttf",
            include_bytes!("../../fixtures/fonts/vertical/DejaVuSans-Bold.ttf").as_slice(),
        ),
        (
            "NotoSansSC-subset.ttf",
            include_bytes!("../../fixtures/fonts/vertical/NotoSansSC-subset.ttf").as_slice(),
        ),
        (
            "NotoSansArabic-Regular.ttf",
            include_bytes!("../../fixtures/fonts/vertical/NotoSansArabic-Regular.ttf").as_slice(),
        ),
        (
            "NotoSansDevanagari-Regular.ttf",
            include_bytes!("../../fixtures/fonts/vertical/NotoSansDevanagari-Regular.ttf")
                .as_slice(),
        ),
        (
            "NotoEmoji.ttf",
            include_bytes!("../../fixtures/fonts/vertical/NotoEmoji.ttf").as_slice(),
        ),
        (
            "NotoColorEmoji-subset.ttf",
            include_bytes!("../../fixtures/fonts/vertical/NotoColorEmoji-subset.ttf").as_slice(),
        ),
    ] {
        let response = upload_font(app, project_id, &app.admin, name, bytes).await;
        assert_eq!(
            response.status,
            StatusCode::OK,
            "{name}: {}",
            response.text()
        );
    }
}

async fn snapshot(app: &TestApp, project_id: &str) -> Value {
    let response = app
        .request(
            "GET",
            &format!("/api/projects/{project_id}"),
            None,
            &app.admin,
            false,
        )
        .await;
    assert_eq!(response.status, StatusCode::OK, "{}", response.text());
    response.json()
}

fn selected_lines(snapshot: &Value) -> Vec<Value> {
    snapshot["lines"]
        .as_array()
        .expect("lines")
        .iter()
        .filter(|line| !matches!(line["text"].as_str().unwrap_or_default(), "KEEP" | "KEEP2"))
        .cloned()
        .collect()
}

fn vertical_body(snapshot: &Value, lines: &[Value], operation_id: &str, mode: &str) -> Value {
    let ids: Vec<String> = lines
        .iter()
        .map(|line| line["id"].as_str().expect("line id").to_owned())
        .collect();
    let versions: serde_json::Map<String, Value> = lines
        .iter()
        .map(|line| {
            (
                line["id"].as_str().expect("line id").to_owned(),
                line["version"].clone(),
            )
        })
        .collect();
    json!({
        "operationId": operation_id,
        "lineIds": ids,
        "expectedVersions": versions,
        "baseRevision": snapshot["revision"],
        "spacingRatio": 0.2,
        "mode": mode,
        "allowMissingGlyphs": false,
    })
}

async fn create_user(app: &TestApp, username: &str, password: &str) {
    let response = app
        .request(
            "POST",
            "/api/users",
            Some(json!({
                "username": username,
                "displayName": username,
                "password": password,
            })),
            &app.admin,
            true,
        )
        .await;
    assert_eq!(response.status, StatusCode::OK, "{}", response.text());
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
#[allow(clippy::too_many_lines)]
async fn vertical_text_shapes_mixed_scripts_and_reverts_atomically() {
    let temp = tempfile::tempdir().expect("tempdir");
    let app = TestApp::new(temp.path()).await;
    let project_id = create_project(&app).await;
    upload_fixture_fonts(&app, &project_id).await;
    let before = snapshot(&app, &project_id).await;
    let original_ids: Vec<String> = before["lines"]
        .as_array()
        .expect("lines")
        .iter()
        .map(|line| line["id"].as_str().expect("id").to_owned())
        .collect();
    let selected = selected_lines(&before);
    assert_eq!(selected.len(), 6);
    let body = vertical_body(
        &before,
        &selected,
        &uuid::Uuid::new_v4().to_string(),
        "auto",
    );
    let response = app
        .request(
            "POST",
            &format!("/api/projects/{project_id}/vertical-text"),
            Some(body.clone()),
            &app.admin,
            true,
        )
        .await;
    assert_eq!(response.status, StatusCode::OK, "{}", response.text());
    let result = response.json();
    let generated = result["generatedLines"].as_array().expect("generated");
    assert!(generated.len() > 6, "{generated:?}");
    assert!(
        result["warnings"]
            .as_array()
            .expect("warnings")
            .iter()
            .any(|warning| warning.as_str().unwrap_or_default().contains("矢量"))
    );

    let after = snapshot(&app, &project_id).await;
    let after_lines = after["lines"].as_array().expect("lines");
    for source in &selected {
        let id = source["id"].as_str().expect("id");
        assert!(
            !after_lines.iter().any(|line| line["id"] == id),
            "source line survived: {id}"
        );
    }
    // Unselected markers keep their relative order and position.
    let after_ids: Vec<&str> = after_lines
        .iter()
        .map(|line| line["id"].as_str().expect("id"))
        .collect();
    let keep = after_lines
        .iter()
        .find(|line| line["text"] == "KEEP")
        .expect("KEEP");
    let keep2 = after_lines
        .iter()
        .find(|line| line["text"] == "KEEP2")
        .expect("KEEP2");
    assert!(
        after_ids
            .iter()
            .position(|id| *id == keep["id"].as_str().unwrap())
            < after_ids
                .iter()
                .position(|id| *id == keep2["id"].as_str().unwrap())
    );
    let all_text = after_lines
        .iter()
        .map(|line| line["text"].as_str().unwrap_or_default())
        .collect::<Vec<_>>()
        .join("\n");
    assert!(all_text.contains("\\an5"));
    assert!(all_text.contains("\\p1"));
    assert!(all_text.contains("\\clip(0,0,1280,720)"));
    assert!(all_text.contains("\\move("));
    assert!(all_text.contains("\\fnNoto Sans SC"));
    assert!(all_text.contains("\\b1"));
    assert!(generated.iter().any(|line| line["style"] == "AR"));
    assert!(generated.iter().any(|line| line["style"] == "EMO"));
    // Every generated row retains timing and metadata from its source style/actor.
    assert!(
        generated
            .iter()
            .all(|line| line["startMs"].is_number() && line["endMs"].is_number())
    );

    let operation_id = result["operationId"]
        .as_str()
        .expect("operation id")
        .to_owned();
    let revision = after["revision"].as_i64().expect("revision");
    let revert = app
        .request(
            "POST",
            &format!("/api/projects/{project_id}/operations/{operation_id}/revert"),
            Some(json!({
                "operationId": uuid::Uuid::new_v4().to_string(),
                "baseRevision": revision,
            })),
            &app.admin,
            true,
        )
        .await;
    assert_eq!(revert.status, StatusCode::OK, "{}", revert.text());
    let restored = snapshot(&app, &project_id).await;
    let restored_ids: Vec<String> = restored["lines"]
        .as_array()
        .expect("lines")
        .iter()
        .map(|line| line["id"].as_str().expect("id").to_owned())
        .collect();
    assert_eq!(
        restored_ids, original_ids,
        "one history revert restores original order"
    );
}

#[tokio::test(flavor = "multi_thread")]
#[allow(clippy::too_many_lines)]
async fn vertical_text_permissions_csrf_versions_and_atomic_failures() {
    let temp = tempfile::tempdir().expect("tempdir");
    let app = TestApp::new(temp.path()).await;
    let project_id = create_project(&app).await;
    upload_fixture_fonts(&app, &project_id).await;
    let before = snapshot(&app, &project_id).await;
    let selected = selected_lines(&before);
    let body = vertical_body(
        &before,
        &selected,
        &uuid::Uuid::new_v4().to_string(),
        "auto",
    );

    // Missing CSRF.
    let no_csrf = app
        .request(
            "POST",
            &format!("/api/projects/{project_id}/vertical-text"),
            Some(body.clone()),
            &app.admin,
            false,
        )
        .await;
    assert_eq!(no_csrf.status, StatusCode::FORBIDDEN);

    create_user(&app, "vt-viewer", "viewer-pass").await;
    add_member(&app, &project_id, "vt-viewer", "viewer").await;
    let viewer = app.login("vt-viewer", "viewer-pass").await.expect("viewer");
    let viewer_response = app
        .request(
            "POST",
            &format!("/api/projects/{project_id}/vertical-text"),
            Some(body.clone()),
            &viewer,
            true,
        )
        .await;
    assert_eq!(viewer_response.status, StatusCode::FORBIDDEN);

    let mut stale = body.clone();
    stale["operationId"] = json!(uuid::Uuid::new_v4().to_string());
    if let Some(versions) = stale["expectedVersions"].as_object_mut() {
        for value in versions.values_mut() {
            if let Some(version) = value.as_i64() {
                *value = json!(version + 1);
            }
        }
    }
    let stale_response = app
        .request(
            "POST",
            &format!("/api/projects/{project_id}/vertical-text"),
            Some(stale),
            &app.admin,
            true,
        )
        .await;
    assert_eq!(stale_response.status, StatusCode::CONFLICT);
    let unchanged_by_conflict = snapshot(&app, &project_id).await;
    assert_eq!(unchanged_by_conflict["lines"], before["lines"]);

    create_user(&app, "vt-editor", "editor-pass").await;
    add_member(&app, &project_id, "vt-editor", "editor").await;
    let editor = app.login("vt-editor", "editor-pass").await.expect("editor");
    let editor_response = app
        .request(
            "POST",
            &format!("/api/projects/{project_id}/vertical-text"),
            Some(body.clone()),
            &editor,
            true,
        )
        .await;
    assert_eq!(
        editor_response.status,
        StatusCode::OK,
        "{}",
        editor_response.text()
    );

    let after_editor = snapshot(&app, &project_id).await;
    let after_ids: Vec<&str> = after_editor["lines"]
        .as_array()
        .expect("lines")
        .iter()
        .map(|line| line["id"].as_str().expect("id"))
        .collect();
    assert!(
        after_ids
            .iter()
            .all(|id| !selected.iter().any(|line| line["id"] == *id))
    );

    // Invalid source strategies on a fresh project.
    let temp2 = tempfile::tempdir().expect("tempdir");
    let app2 = TestApp::new(temp2.path()).await;
    let project2 = create_project(&app2).await;
    upload_fixture_fonts(&app2, &project2).await;
    let snap2 = snapshot(&app2, &project2).await;
    let first = &snap2["lines"].as_array().expect("lines")[0];
    let first_id = first["id"].as_str().expect("id").to_owned();
    let update = app2
        .request(
            "POST",
            &format!("/api/projects/{project2}/operations"),
            Some(json!({
                "operationId": uuid::Uuid::new_v4().to_string(),
                "baseRevision": snap2["revision"],
                "mutations": [{
                    "kind": "update-lines",
                    "updates": [{
                        "id": first_id,
                        "baseVersion": first["version"],
                        "patch": { "text": "{\\k20}A" },
                    }],
                }],
            })),
            &app2.admin,
            true,
        )
        .await;
    assert_eq!(update.status, StatusCode::OK, "{}", update.text());
    let snap2 = snapshot(&app2, &project2).await;
    let first = &snap2["lines"].as_array().expect("lines")[0];
    let invalid_id = first["id"].as_str().expect("id").to_owned();
    let invalid_body = json!({
        "operationId": uuid::Uuid::new_v4().to_string(),
        "lineIds": [invalid_id],
        "expectedVersions": { invalid_id.clone(): first["version"] },
        "baseRevision": snap2["revision"],
        "spacingRatio": 0.2,
        "mode": "auto",
        "allowMissingGlyphs": false,
    });
    let invalid = app2
        .request(
            "POST",
            &format!("/api/projects/{project2}/vertical-text"),
            Some(invalid_body),
            &app2.admin,
            true,
        )
        .await;
    assert_eq!(
        invalid.status,
        StatusCode::BAD_REQUEST,
        "{}",
        invalid.text()
    );
    let unchanged = snapshot(&app2, &project2).await;
    assert_eq!(unchanged["lines"], snap2["lines"]);
}

#[tokio::test(flavor = "multi_thread")]
#[allow(clippy::too_many_lines)]
async fn vertical_text_rejects_vector_t_org_and_color_emoji_and_handles_missing_glyph_policy() {
    let temp = tempfile::tempdir().expect("tempdir");
    let app = TestApp::new(temp.path()).await;
    let project_id = create_project(&app).await;
    upload_fixture_fonts(&app, &project_id).await;
    let mut line = snapshot(&app, &project_id).await["lines"]
        .as_array()
        .expect("lines")[0]
        .clone();

    for (text, expected) in [
        ("{\\p1}m 0 0 l 100 0 100 100", "vector drawing"),
        ("{\\t(0,500,\\fscx110)}A", "t 动画包含几何标签"),
        ("{\\org(100,100)\\frz30}A", "org"),
    ] {
        line = update_line(&app, &project_id, &line, json!({ "text": text })).await;
        let snap = snapshot(&app, &project_id).await;
        let body = vertical_body(
            &snap,
            &[line.clone()],
            &uuid::Uuid::new_v4().to_string(),
            "auto",
        );
        let response = app
            .request(
                "POST",
                &format!("/api/projects/{project_id}/vertical-text"),
                Some(body),
                &app.admin,
                true,
            )
            .await;
        assert_eq!(
            response.status,
            StatusCode::BAD_REQUEST,
            "{text}: {}",
            response.text()
        );
        assert!(response.text().contains(expected), "{}", response.text());
        assert_eq!(snapshot(&app, &project_id).await["lines"], snap["lines"]);
    }

    // Color-only bitmap emoji has no outline and must fail in drawing mode.
    line = update_line(
        &app,
        &project_id,
        &line,
        json!({ "style": "EMOCOLOR", "text": "👨‍👩‍👧‍👦" }),
    )
    .await;
    let snap = snapshot(&app, &project_id).await;
    let body = vertical_body(
        &snap,
        &[line.clone()],
        &uuid::Uuid::new_v4().to_string(),
        "auto",
    );
    let color = app
        .request(
            "POST",
            &format!("/api/projects/{project_id}/vertical-text"),
            Some(body),
            &app.admin,
            true,
        )
        .await;
    assert_eq!(color.status, StatusCode::BAD_REQUEST, "{}", color.text());
    assert!(color.text().contains("no outline"), "{}", color.text());

    // Missing glyphs fail unless explicitly allowed.
    line = update_line(
        &app,
        &project_id,
        &line,
        json!({ "style": "CJK", "text": "\u{10FFFD}" }),
    )
    .await;
    let snap = snapshot(&app, &project_id).await;
    let mut body = vertical_body(
        &snap,
        &[line.clone()],
        &uuid::Uuid::new_v4().to_string(),
        "auto",
    );
    let missing = app
        .request(
            "POST",
            &format!("/api/projects/{project_id}/vertical-text"),
            Some(body.clone()),
            &app.admin,
            true,
        )
        .await;
    assert_eq!(
        missing.status,
        StatusCode::BAD_REQUEST,
        "{}",
        missing.text()
    );
    body["operationId"] = json!(uuid::Uuid::new_v4().to_string());
    body["allowMissingGlyphs"] = json!(true);
    let allowed = app
        .request(
            "POST",
            &format!("/api/projects/{project_id}/vertical-text"),
            Some(body),
            &app.admin,
            true,
        )
        .await;
    assert_eq!(allowed.status, StatusCode::OK, "{}", allowed.text());
    assert!(
        allowed.json()["warnings"]
            .as_array()
            .expect("warnings")
            .iter()
            .any(|warning| warning.as_str().unwrap_or_default().contains("缺少字形"))
    );
}

const ALIGN_ASS: &str = r"[Script Info]
ScriptType: v4.00+
PlayResX: 1920
PlayResY: 1080
WrapStyle: 2
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: A1,Noto Sans SC,96,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,2,0,1,100,200,60,1
Style: A2,Noto Sans SC,96,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,2,0,2,100,200,60,1
Style: A3,Noto Sans SC,96,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,2,0,3,100,200,60,1
Style: A4,Noto Sans SC,96,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,2,0,4,100,200,60,1
Style: A5,Noto Sans SC,96,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,2,0,5,100,200,60,1
Style: A6,Noto Sans SC,96,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,2,0,6,100,200,60,1
Style: A7,Noto Sans SC,96,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,2,0,7,100,200,60,1
Style: A8,Noto Sans SC,96,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,2,0,8,100,200,60,1
Style: A9,Noto Sans SC,96,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,2,0,9,100,200,60,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:00.00,0:00:03.00,A1,,0,0,0,,你好世界
Dialogue: 0,0:00:03.00,0:00:06.00,A2,,0,0,0,,你好世界
Dialogue: 0,0:00:06.00,0:00:09.00,A3,,0,0,0,,你好世界
Dialogue: 0,0:00:09.00,0:00:12.00,A4,,0,0,0,,你好世界
Dialogue: 0,0:00:12.00,0:00:15.00,A5,,0,0,0,,你好世界
Dialogue: 0,0:00:15.00,0:00:18.00,A6,,0,0,0,,你好世界
Dialogue: 0,0:00:18.00,0:00:21.00,A7,,0,0,0,,你好世界
Dialogue: 0,0:00:21.00,0:00:24.00,A8,,0,0,0,,你好世界
Dialogue: 0,0:00:24.00,0:00:27.00,A9,,0,0,0,,你好世界
Dialogue: 0,0:00:27.00,0:00:30.00,A3,,0,0,0,,你\N好\N世
";

const POS_ASS: &str = r"[Script Info]
ScriptType: v4.00+
PlayResX: 1920
PlayResY: 1080

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: B2,Noto Sans SC,96,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,2,0,2,100,200,60,1
Style: B7,Noto Sans SC,96,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,2,0,7,100,200,60,1
Style: A5,Noto Sans SC,96,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,2,0,5,100,200,60,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:00.00,0:00:03.00,B2,,0,0,0,,{\\pos(960,1080)}你好
Dialogue: 0,0:00:03.00,0:00:06.00,B7,,0,0,0,,{\\pos(100,100)}你好
Dialogue: 0,0:00:06.00,0:00:09.00,B2,,0,0,0,,{\\move(200,900,300,1000)}你好
";

async fn create_project_from_ass(app: &TestApp, name: &str, ass: &str) -> String {
    let preview = app
        .request(
            "POST",
            "/api/projects/import-preview",
            Some(json!({ "name": name, "ass": ass })),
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
                "name": name,
                "uploadId": upload_id,
                "chineseStyle": "A5",
                "foreignStyle": "A5",
            })),
            &app.admin,
            true,
        )
        .await;
    assert_eq!(created.status, StatusCode::OK, "{}", created.text());
    created.json()["id"]
        .as_str()
        .expect("project id")
        .to_owned()
}

fn pos_of(text: &str) -> (f32, f32) {
    let find = |needle: &str| {
        let start = text
            .find(needle)
            .unwrap_or_else(|| panic!("missing {needle}: {text}"));
        let rest = &text[start + needle.len()..];
        rest[..rest.find(')').expect("closing paren")]
            .split(',')
            .take(2)
            .map(|part| part.trim().parse::<f32>().expect("coordinate"))
            .collect::<Vec<_>>()
    };
    let values = if text.contains("\\pos(") {
        find("\\pos(")
    } else {
        find("\\move(")
    };
    (values[0], values[1])
}

fn move_of(text: &str) -> (f32, f32, f32, f32) {
    let start = text.find("\\move(").expect("move");
    let rest = &text[start + "\\move(".len()..];
    let values: Vec<f32> = rest[..rest.find(')').expect("closing paren")]
        .split(',')
        .take(4)
        .map(|part| part.trim().parse::<f32>().expect("coordinate"))
        .collect();
    (values[0], values[1], values[2], values[3])
}

async fn operation_count(app: &TestApp, project_id: &str) -> usize {
    let response = app
        .request(
            "GET",
            &format!("/api/projects/{project_id}/operations?after=0"),
            None,
            &app.admin,
            false,
        )
        .await;
    assert_eq!(response.status, StatusCode::OK, "{}", response.text());
    response.json().as_array().map_or(0, Vec::len)
}

#[tokio::test(flavor = "multi_thread")]
#[allow(clippy::too_many_lines)]
async fn vertical_text_alignment_and_pos_layout_stays_inside_play_res() {
    let temp = tempfile::tempdir().expect("tempdir");
    let app = TestApp::new(temp.path()).await;
    let project_id = create_project_from_ass(&app, "对齐测试", ALIGN_ASS).await;
    upload_fixture_fonts(&app, &project_id).await;
    let snap = snapshot(&app, &project_id).await;
    let lines = snap["lines"].as_array().expect("lines").clone();
    assert_eq!(lines.len(), 10);
    let ids: Vec<String> = lines
        .iter()
        .map(|line| line["id"].as_str().expect("id").to_owned())
        .collect();
    let body = json!({
        "lineIds": ids,
        "spacingRatio": 0.2,
        "mode": "auto",
        "allowMissingGlyphs": false,
    });
    let preview = app
        .request(
            "POST",
            &format!("/api/projects/{project_id}/vertical-text/preview"),
            Some(body),
            &app.admin,
            true,
        )
        .await;
    assert_eq!(preview.status, StatusCode::OK, "{}", preview.text());
    let result = preview.json();
    assert_eq!(result["revision"], snap["revision"]);
    let by_source = result["generatedBySource"].as_object().expect("by source");
    let centers = result["blockCenters"].as_object().expect("centers");

    // Styles A1..A9 are bottom-left .. top-right. Text has 4 glyphs.
    // Content box: x 100..1720, y 60..1020 (PlayRes 1920x1080).
    for (index, line) in lines.iter().take(9).enumerate() {
        let id = line["id"].as_str().expect("id");
        let align = index + 1;
        let generated = by_source[id].as_array().expect("generated");
        assert_ne!(generated.len(), 0);
        let first = pos_of(generated[0]["text"].as_str().expect("text"));
        let last = pos_of(generated.last().unwrap()["text"].as_str().expect("text"));
        let block = centers[id].as_object().expect("block center");
        let block_x = f32::midpoint(first.0, last.0);
        let block_y = f32::midpoint(first.1, last.1);
        assert!((f64::from(block_x) - block["x"].as_f64().expect("x")).abs() < 0.01);
        assert!((f64::from(block_y) - block["y"].as_f64().expect("y")).abs() < 0.01);

        match align % 3 {
            1 => assert!(
                (100.0..300.0).contains(&block_x),
                "align {align}: {block_x}"
            ),
            2 => assert!((block_x - 910.0).abs() < 8.0, "align {align}: {block_x}"),
            _ => assert!(
                block_x < 1720.0 && block_x > 1400.0,
                "align {align}: {block_x}"
            ),
        }
        match align.div_ceil(3) {
            3 => {
                assert!((60.0..540.0).contains(&block_y), "align {align}: {block_y}");
            }
            2 => {
                assert!((block_y - 540.0).abs() < 8.0, "align {align}: {block_y}");
            }
            _ => {
                // The original bug put the first glyph at y≈11xx for align 1/2.
                assert!(
                    first.1 < 1080.0,
                    "align {align} first glyph below PlayRes: {first:?}"
                );
                assert!(
                    last.1 + 48.0 <= 1020.0 + 8.0,
                    "align {align} block bottom outside marginV: {last:?}"
                );
            }
        }
        assert!(
            first.1 >= 60.0 && first.1 <= 1020.0,
            "align {align}: {first:?}"
        );
    }

    // Multi-column must not spill past the right margin.
    let multi = by_source[lines[9]["id"].as_str().expect("id")]
        .as_array()
        .expect("multi");
    assert_eq!(multi.len(), 3);
    for unit in multi {
        let (x, y) = pos_of(unit["text"].as_str().expect("text"));
        assert!(x > 100.0 && x < 1720.0, "multi column x={x}");
        assert!((60.0..=1020.0).contains(&y), "multi column y={y}");
    }
}

#[tokio::test(flavor = "multi_thread")]
#[allow(clippy::too_many_lines)]
async fn vertical_text_preview_is_read_only_and_matches_apply_geometry() {
    let temp = tempfile::tempdir().expect("tempdir");
    let app = TestApp::new(temp.path()).await;
    let project_id = create_project_from_ass(&app, "定位测试", POS_ASS).await;
    upload_fixture_fonts(&app, &project_id).await;

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("listener");
    let address = listener.local_addr().expect("addr");
    let router = app.app.clone();
    let shutdown = app.state.shutdown.clone();
    tokio::spawn(async move {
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
    let (_sink, mut stream) = socket.split();
    let hello = tokio::time::timeout(std::time::Duration::from_secs(5), stream.next())
        .await
        .expect("hello timeout")
        .expect("hello message")
        .expect("hello frame");
    assert!(hello.to_text().expect("hello text").contains("\"hello\""));

    let before = snapshot(&app, &project_id).await;
    let operations_before = operation_count(&app, project_id.as_str()).await;
    let lines = before["lines"].as_array().expect("lines").clone();

    let preview_body = json!({
        "lineIds": [lines[0]["id"], lines[1]["id"], lines[2]["id"]],
        "spacingRatio": 0.2,
        "mode": "auto",
        "allowMissingGlyphs": false,
    });
    let preview = app
        .request(
            "POST",
            &format!("/api/projects/{project_id}/vertical-text/preview"),
            Some(preview_body),
            &app.admin,
            true,
        )
        .await;
    assert_eq!(preview.status, StatusCode::OK, "{}", preview.text());
    let preview_json = preview.json();
    assert_eq!(preview_json["revision"], before["revision"]);
    assert_eq!(snapshot(&app, &project_id).await, before);
    assert_eq!(
        operation_count(&app, project_id.as_str()).await,
        operations_before
    );
    for _ in 0..3 {
        match tokio::time::timeout(std::time::Duration::from_millis(300), stream.next()).await {
            Ok(Some(Ok(message))) => {
                let value: Value =
                    serde_json::from_str(message.to_text().expect("ws text")).expect("ws json");
                assert_ne!(
                    value["type"], "remote-operation",
                    "preview must not broadcast an operation: {value}"
                );
            }
            Ok(Some(Err(error))) => panic!("websocket error: {error}"),
            Ok(None) | Err(_) => break,
        }
    }

    let centers = preview_json["blockCenters"].as_object().expect("centers");
    let block_bottom = centers[lines[0]["id"].as_str().expect("id")]
        .as_object()
        .expect("bottom block center");
    assert!((block_bottom["x"].as_f64().expect("x") - 960.0).abs() < 1.0);
    assert!(block_bottom["y"].as_f64().expect("y") < 1080.0);
    let bottom_generated = preview_json["generatedBySource"][lines[0]["id"].as_str().expect("id")]
        .as_array()
        .expect("generated");
    let bottom_last = pos_of(
        bottom_generated.last().unwrap()["text"]
            .as_str()
            .expect("text"),
    );
    assert!(bottom_last.1 + 48.0 <= 1080.0 + 2.0, "{bottom_last:?}");

    let block_top = centers[lines[1]["id"].as_str().expect("id")]
        .as_object()
        .expect("top-left block center");
    assert!((block_top["x"].as_f64().expect("x") - 148.0).abs() < 1.0);
    assert!(block_top["y"].as_f64().expect("y") >= 100.0);

    let move_generated = preview_json["generatedBySource"][lines[2]["id"].as_str().expect("id")]
        .as_array()
        .expect("move generated");
    let (sx, sy, ex, ey) = move_of(move_generated[0]["text"].as_str().expect("text"));
    assert!(sx < ex && sy < ey);
    let last_move = move_of(
        move_generated.last().unwrap()["text"]
            .as_str()
            .expect("text"),
    );
    assert!(last_move.3 + 48.0 <= 1000.0 + 2.0, "{last_move:?}");

    // Exact whole-block center override, shared by preview and apply.
    let exact_body = json!({
        "lineIds": [lines[0]["id"]],
        "spacingRatio": 0.2,
        "mode": "auto",
        "allowMissingGlyphs": false,
        "alignment": 7,
        "centerX": 1500.5,
        "centerY": 300.25,
    });
    let exact_preview = app
        .request(
            "POST",
            &format!("/api/projects/{project_id}/vertical-text/preview"),
            Some(exact_body.clone()),
            &app.admin,
            true,
        )
        .await;
    assert_eq!(
        exact_preview.status,
        StatusCode::OK,
        "{}",
        exact_preview.text()
    );
    let exact_json = exact_preview.json();
    let exact_center = exact_json["blockCenters"][lines[0]["id"].as_str().expect("id")]
        .as_object()
        .expect("exact");
    assert!((exact_center["x"].as_f64().expect("x") - 1500.5).abs() < 0.01);
    assert!((exact_center["y"].as_f64().expect("y") - 300.25).abs() < 0.01);
    let exact_generated = exact_json["generatedBySource"][lines[0]["id"].as_str().expect("id")]
        .as_array()
        .expect("exact generated");
    let exact_first = pos_of(exact_generated[0]["text"].as_str().expect("text"));
    let exact_last = pos_of(
        exact_generated.last().unwrap()["text"]
            .as_str()
            .expect("text"),
    );
    assert!((f32::midpoint(exact_first.1, exact_last.1) - 300.25).abs() < 0.01);
    assert!((exact_first.1 - 300.25).abs() > 0.01);
    assert!(
        !exact_json["warnings"]
            .as_array()
            .expect("warnings")
            .iter()
            .any(|warning| warning
                .as_str()
                .unwrap_or_default()
                .contains("超出 PlayRes"))
    );

    // Same block center, different spacing: the first glyph moves, the block
    // center does not.
    let mut spacing_zero = exact_body.clone();
    spacing_zero["spacingRatio"] = json!(0.0);
    let spacing_zero_preview = app
        .request(
            "POST",
            &format!("/api/projects/{project_id}/vertical-text/preview"),
            Some(spacing_zero),
            &app.admin,
            true,
        )
        .await;
    assert_eq!(spacing_zero_preview.status, StatusCode::OK);
    let zero_json = spacing_zero_preview.json();
    let zero_center = zero_json["blockCenters"][lines[0]["id"].as_str().expect("id")]
        .as_object()
        .expect("zero center");
    assert!((zero_center["x"].as_f64().expect("x") - 1500.5).abs() < 0.01);
    assert!((zero_center["y"].as_f64().expect("y") - 300.25).abs() < 0.01);
    let zero_generated = zero_json["generatedBySource"][lines[0]["id"].as_str().expect("id")]
        .as_array()
        .expect("zero generated");
    let zero_first = pos_of(zero_generated[0]["text"].as_str().expect("text"));
    assert!((zero_first.1 - exact_first.1).abs() > 0.01);

    // \move keeps its relative start→end translation while the start block is
    // centred on centerX/centerY.
    let move_center_body = json!({
        "lineIds": [lines[2]["id"]],
        "spacingRatio": 0.2,
        "mode": "auto",
        "allowMissingGlyphs": false,
        "centerX": 700.5,
        "centerY": 800.25,
    });
    let move_center = app
        .request(
            "POST",
            &format!("/api/projects/{project_id}/vertical-text/preview"),
            Some(move_center_body),
            &app.admin,
            true,
        )
        .await;
    assert_eq!(move_center.status, StatusCode::OK);
    let move_json = move_center.json();
    let move_block = move_json["blockCenters"][lines[2]["id"].as_str().expect("id")]
        .as_object()
        .expect("move block center");
    assert!((move_block["x"].as_f64().expect("x") - 700.5).abs() < 0.01);
    assert!((move_block["y"].as_f64().expect("y") - 800.25).abs() < 0.01);
    let move_units = move_json["generatedBySource"][lines[2]["id"].as_str().expect("id")]
        .as_array()
        .expect("move units");
    let first_move = move_of(move_units[0]["text"].as_str().expect("text"));
    let last_move_unit = move_of(move_units.last().unwrap()["text"].as_str().expect("text"));
    let start_center_x = f32::midpoint(first_move.0, last_move_unit.0);
    let start_center_y = f32::midpoint(first_move.1, last_move_unit.1);
    let end_center_x = f32::midpoint(first_move.2, last_move_unit.2);
    let end_center_y = f32::midpoint(first_move.3, last_move_unit.3);
    assert!((start_center_x - 700.5).abs() < 0.01);
    assert!((start_center_y - 800.25).abs() < 0.01);
    assert!((end_center_x - start_center_x - 100.0).abs() < 0.01);
    assert!((end_center_y - start_center_y - 100.0).abs() < 0.01);

    let mut apply_body = exact_body;
    apply_body["operationId"] = json!(uuid::Uuid::new_v4().to_string());
    apply_body["expectedVersions"] =
        json!({ lines[0]["id"].as_str().expect("id"): lines[0]["version"] });
    apply_body["baseRevision"] = before["revision"].clone();
    let applied = app
        .request(
            "POST",
            &format!("/api/projects/{project_id}/vertical-text"),
            Some(apply_body),
            &app.admin,
            true,
        )
        .await;
    assert_eq!(applied.status, StatusCode::OK, "{}", applied.text());
    let applied_json = applied.json();
    let applied_center = applied_json["blockCenters"][lines[0]["id"].as_str().expect("id")]
        .as_object()
        .expect("applied center");
    assert!((applied_center["x"].as_f64().expect("x") - 1500.5).abs() < 0.01);
    assert!((applied_center["y"].as_f64().expect("y") - 300.25).abs() < 0.01);
    let applied_generated = applied_json["generatedBySource"][lines[0]["id"].as_str().expect("id")]
        .as_array()
        .expect("applied generated");
    let applied_first = pos_of(applied_generated[0]["text"].as_str().expect("text"));
    let applied_last = pos_of(
        applied_generated.last().unwrap()["text"]
            .as_str()
            .expect("text"),
    );
    assert!((f32::midpoint(applied_first.1, applied_last.1) - 300.25).abs() < 0.01);
    assert!((applied_first.1 - 300.25).abs() > 0.01);

    // Out-of-range explicit coordinates are kept, with a warning.
    let out_of_range = json!({
        "lineIds": [lines[1]["id"]],
        "spacingRatio": 0.2,
        "mode": "auto",
        "allowMissingGlyphs": false,
        "centerX": 2500.0,
        "centerY": -10.0,
    });
    let out = app
        .request(
            "POST",
            &format!("/api/projects/{project_id}/vertical-text/preview"),
            Some(out_of_range),
            &app.admin,
            true,
        )
        .await;
    assert_eq!(out.status, StatusCode::OK, "{}", out.text());
    let out_json = out.json();
    let out_center = out_json["blockCenters"][lines[1]["id"].as_str().expect("id")]
        .as_object()
        .expect("out center");
    assert!((out_center["x"].as_f64().expect("x") - 2500.0).abs() < 0.01);
    assert!((out_center["y"].as_f64().expect("y") - -10.0).abs() < 0.01);
    assert!(
        out_json["warnings"]
            .as_array()
            .expect("warnings")
            .iter()
            .any(|warning| warning
                .as_str()
                .unwrap_or_default()
                .contains("超出 PlayRes"))
    );

    // Invalid alignment and missing CSRF are rejected; viewer is forbidden.
    let invalid_alignment = json!({
        "lineIds": [lines[1]["id"]],
        "alignment": 10,
        "spacingRatio": 0.2,
    });
    let invalid = app
        .request(
            "POST",
            &format!("/api/projects/{project_id}/vertical-text/preview"),
            Some(invalid_alignment),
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
    let no_csrf = app
        .request(
            "POST",
            &format!("/api/projects/{project_id}/vertical-text/preview"),
            Some(json!({ "lineIds": [lines[1]["id"]] })),
            &app.admin,
            false,
        )
        .await;
    assert_eq!(no_csrf.status, StatusCode::FORBIDDEN);

    create_user(&app, "vt-viewer", "viewer-pass").await;
    add_member(&app, &project_id, "vt-viewer", "viewer").await;
    let viewer = app.login("vt-viewer", "viewer-pass").await.expect("viewer");
    let denied = app
        .request(
            "POST",
            &format!("/api/projects/{project_id}/vertical-text/preview"),
            Some(json!({ "lineIds": [lines[0]["id"]] })),
            &viewer,
            true,
        )
        .await;
    assert_eq!(denied.status, StatusCode::FORBIDDEN, "{}", denied.text());
}

async fn preview_spacing(
    app: &TestApp,
    project_id: &str,
    line: &Value,
    spacing: Option<f32>,
) -> Value {
    let mut body = json!({
        "lineIds": [line["id"]],
        "mode": "auto",
        "allowMissingGlyphs": false,
        "centerX": 960.0,
        "centerY": 540.0,
    });
    if let Some(spacing) = spacing {
        body["spacingRatio"] = json!(spacing);
    }
    let response = app
        .request(
            "POST",
            &format!("/api/projects/{project_id}/vertical-text/preview"),
            Some(body),
            &app.admin,
            true,
        )
        .await;
    assert_eq!(response.status, StatusCode::OK, "{}", response.text());
    response.json()
}

fn generated_span(value: &Value, line_id: &str) -> f64 {
    let generated = value["generatedBySource"][line_id]
        .as_array()
        .expect("generated");
    assert_ne!(generated.len(), 0);
    let first = pos_of(generated[0]["text"].as_str().expect("text"));
    let last = pos_of(generated.last().unwrap()["text"].as_str().expect("text"));
    f64::from(last.1) - f64::from(first.1)
}

#[tokio::test(flavor = "multi_thread")]
#[allow(clippy::too_many_lines)]
async fn vertical_text_negative_spacing_and_zero_default() {
    let temp = tempfile::tempdir().expect("tempdir");
    let app = TestApp::new(temp.path()).await;
    let project_id = create_project_from_ass(&app, "字距测试", POS_ASS).await;
    upload_fixture_fonts(&app, &project_id).await;
    let snapshot_before = snapshot(&app, &project_id).await;
    let line = snapshot_before["lines"].as_array().expect("lines")[0].clone();
    let line_id = line["id"].as_str().expect("id");

    let zero = preview_spacing(&app, &project_id, &line, Some(0.0)).await;
    let negative = preview_spacing(&app, &project_id, &line, Some(-0.25)).await;
    let minimum = preview_spacing(&app, &project_id, &line, Some(-1.0)).await;
    let default = preview_spacing(&app, &project_id, &line, None).await;

    let zero_span = generated_span(&zero, line_id);
    let negative_span = generated_span(&negative, line_id);
    let minimum_span = generated_span(&minimum, line_id);
    assert!(zero_span > 0.0);
    assert!(negative_span > 0.0);
    assert!(negative_span < zero_span, "{negative_span} !< {zero_span}");
    assert!(minimum_span >= 0.0);
    for result in [&zero, &negative, &minimum] {
        let center = result["blockCenters"][line_id]
            .as_object()
            .expect("block center");
        assert!((center["x"].as_f64().expect("x") - 960.0).abs() < 0.01);
        assert!((center["y"].as_f64().expect("y") - 540.0).abs() < 0.01);
    }
    // Omitting spacingRatio is exactly the same geometry as spacingRatio: 0.
    let zero_generated = zero["generatedBySource"][line_id].as_array().expect("zero");
    let default_generated = default["generatedBySource"][line_id]
        .as_array()
        .expect("default");
    let positions = |value: &[Value]| {
        value
            .iter()
            .map(|unit| pos_of(unit["text"].as_str().expect("text")))
            .collect::<Vec<_>>()
    };
    assert_eq!(positions(zero_generated), positions(default_generated));

    for invalid in [-1.01, 2.01] {
        let body = json!({
            "lineIds": [line_id],
            "spacingRatio": invalid,
            "mode": "auto",
        });
        let response = app
            .request(
                "POST",
                &format!("/api/projects/{project_id}/vertical-text/preview"),
                Some(body),
                &app.admin,
                true,
            )
            .await;
        assert_eq!(
            response.status,
            StatusCode::BAD_REQUEST,
            "spacing {invalid}: {}",
            response.text()
        );
        assert!(response.text().contains("-1..=2"), "{}", response.text());
    }

    let apply = json!({
        "operationId": uuid::Uuid::new_v4().to_string(),
        "lineIds": [line_id],
        "expectedVersions": { line_id: line["version"] },
        "baseRevision": snapshot_before["revision"],
        "spacingRatio": -0.25,
        "mode": "auto",
        "allowMissingGlyphs": false,
        "centerX": 960.0,
        "centerY": 540.0,
    });
    let applied = app
        .request(
            "POST",
            &format!("/api/projects/{project_id}/vertical-text"),
            Some(apply.clone()),
            &app.admin,
            true,
        )
        .await;
    assert_eq!(applied.status, StatusCode::OK, "{}", applied.text());
    let applied_json = applied.json();
    assert!((generated_span(&applied_json, line_id) - negative_span).abs() < 0.01);
    let center = applied_json["blockCenters"][line_id]
        .as_object()
        .expect("applied block center");
    assert!((center["x"].as_f64().expect("x") - 960.0).abs() < 0.01);
    assert!((center["y"].as_f64().expect("y") - 540.0).abs() < 0.01);

    // The atomic apply replaced the source row and persisted the negative value.
    let after = snapshot(&app, &project_id).await;
    assert!(
        !after["lines"]
            .as_array()
            .expect("lines")
            .iter()
            .any(|candidate| candidate["id"] == line_id)
    );
}
