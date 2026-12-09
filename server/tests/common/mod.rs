//! Shared integration-test harness.

use std::path::Path;

use axum::Router;
use axum::body::Body;
use axum::extract::ConnectInfo;
use axum::http::{HeaderMap, Request, StatusCode, header};
use serde_json::{Value, json};
use sqlx::Row;
use subweb_server::config::{AppConfig, AppRole, TranscoderBackend};
use subweb_server::state::AppState;
use tower::ServiceExt;

pub const ASS_SAMPLE: &str = include_str!("../../../fixtures/sample.ass");
pub const ADMIN_PASSWORD: &str = "test-pass-123";

pub struct Login {
    pub cookie: String,
    pub csrf: String,
    pub user_id: String,
}

pub struct TestApp {
    pub state: AppState,
    pub app: Router,
    pub admin: Login,
}

pub struct ResponseParts {
    pub status: StatusCode,
    pub headers: HeaderMap,
    pub body: Vec<u8>,
}

impl ResponseParts {
    pub fn json(&self) -> Value {
        serde_json::from_slice(&self.body).unwrap_or(Value::Null)
    }

    pub fn text(&self) -> String {
        String::from_utf8_lossy(&self.body).into_owned()
    }
}

pub fn test_config(dir: &Path) -> AppConfig {
    AppConfig {
        bind: "127.0.0.1:0".parse().expect("bind"),
        data_dir: dir.to_path_buf(),
        database_url: format!("sqlite://{}/app.db", dir.display()),
        role: AppRole::All,
        session_ttl_secs: 3600,
        cookie_secure: false,
        allowed_origins: Vec::new(),
        max_upload_bytes: 64 * 1024 * 1024,
        max_lines: 50_000,
        max_speaker_name: 100,
        max_font_bytes: 20 * 1024 * 1024,
        max_project_fonts: 50,
        max_project_font_bytes: 100 * 1024 * 1024,
        max_font_zip_bytes: 32 * 1024 * 1024,
        max_font_zip_entries: 500,
        max_font_zip_uncompressed_bytes: 128 * 1024 * 1024,
        s3_request_timeout_secs: 30,
        s3_presign_ttl_secs: 900,
        multipart_part_size: 8 * 1024 * 1024,
        multipart_upload_ttl_secs: 3600,
        watermark_token_ttl_secs: 3600,
        max_screenshot_bytes: 25 * 1024 * 1024,
        max_screenshot_pixels: 40_000_000,
        screenshot_decode_timeout_secs: 10,
        audit_retention_days: 90,
        worker_concurrency: 1,
        transcoder_backend: TranscoderBackend::Auto,
        qsv_low_power: subweb_server::models::QsvLowPower::Auto,
        ffmpeg_path: "ffmpeg".to_owned(),
        ffprobe_path: "ffprobe".to_owned(),
        hls_segment_secs: 2,
        media_timeout_secs: 300,
        admin_username: "admin".to_owned(),
        admin_password: Some(ADMIN_PASSWORD.to_owned()),
        secret_key: "integration-secret".to_owned(),
        trusted_proxy_hops: 0,
        web_dir: dir.join("dist"),
        seed_demo: false,
    }
}

pub fn session_cookie(headers: &HeaderMap) -> Option<String> {
    headers
        .get_all(header::SET_COOKIE)
        .iter()
        .find_map(|value| {
            let text = value.to_str().ok()?;
            let (name, rest) = text.split_once('=')?;
            (name == "subweb_session")
                .then(|| format!("{name}={}", rest.split(';').next().unwrap_or_default()))
        })
}

impl TestApp {
    pub async fn new(temp: &Path) -> Self {
        Self::new_with_url(temp, None).await
    }

    pub async fn new_with_font_limits(
        temp: &Path,
        max_font_bytes: usize,
        max_project_fonts: usize,
        max_project_font_bytes: usize,
    ) -> Self {
        let mut config = test_config(temp);
        config.max_font_bytes = max_font_bytes;
        config.max_project_fonts = max_project_fonts;
        config.max_project_font_bytes = max_project_font_bytes;
        std::fs::create_dir_all(&config.web_dir).expect("web dir");
        let state = subweb_server::build_state(config).await.expect("state");
        let app = subweb_server::api::router(&state);
        let admin = login(&app, "admin", ADMIN_PASSWORD)
            .await
            .expect("admin login");
        Self { state, app, admin }
    }

    pub async fn new_with_zip_limits(
        temp: &Path,
        max_zip_bytes: usize,
        max_zip_entries: usize,
        max_uncompressed: usize,
    ) -> Self {
        let mut config = test_config(temp);
        config.max_font_zip_bytes = max_zip_bytes;
        config.max_font_zip_entries = max_zip_entries;
        config.max_font_zip_uncompressed_bytes = max_uncompressed;
        std::fs::create_dir_all(&config.web_dir).expect("web dir");
        let state = subweb_server::build_state(config).await.expect("state");
        let app = subweb_server::api::router(&state);
        let admin = login(&app, "admin", ADMIN_PASSWORD)
            .await
            .expect("admin login");
        Self { state, app, admin }
    }

    pub async fn new_with_url(temp: &Path, database_url: Option<String>) -> Self {
        let mut config = test_config(temp);
        if let Some(url) = database_url {
            config.database_url = url;
        }
        std::fs::create_dir_all(&config.web_dir).expect("web dir");
        let state = subweb_server::build_state(config).await.expect("state");
        let app = subweb_server::api::router(&state);
        let admin = login(&app, "admin", ADMIN_PASSWORD)
            .await
            .expect("admin login");
        Self { state, app, admin }
    }

    pub async fn new_with_transcoders(temp: &Path, ffmpeg: &Path, ffprobe: &Path) -> Self {
        let mut config = test_config(temp);
        config.ffmpeg_path = ffmpeg.to_string_lossy().into_owned();
        config.ffprobe_path = ffprobe.to_string_lossy().into_owned();
        std::fs::create_dir_all(&config.web_dir).expect("web dir");
        let state = subweb_server::build_state(config).await.expect("state");
        let app = subweb_server::api::router(&state);
        let admin = login(&app, "admin", ADMIN_PASSWORD)
            .await
            .expect("admin login");
        Self { state, app, admin }
    }

    pub async fn new_with_upload_limit(temp: &Path, max_upload_bytes: usize) -> Self {
        let mut config = test_config(temp);
        config.max_upload_bytes = max_upload_bytes;
        std::fs::create_dir_all(&config.web_dir).expect("web dir");
        let state = subweb_server::build_state(config).await.expect("state");
        let app = subweb_server::api::router(&state);
        let admin = login(&app, "admin", ADMIN_PASSWORD)
            .await
            .expect("admin login");
        Self { state, app, admin }
    }

    pub async fn new_with_screenshot_limits(
        temp: &Path,
        max_screenshot_bytes: usize,
        max_screenshot_pixels: usize,
    ) -> Self {
        let mut config = test_config(temp);
        config.max_screenshot_bytes = max_screenshot_bytes;
        config.max_screenshot_pixels = max_screenshot_pixels;
        std::fs::create_dir_all(&config.web_dir).expect("web dir");
        let state = subweb_server::build_state(config).await.expect("state");
        let app = subweb_server::api::router(&state);
        let admin = login(&app, "admin", ADMIN_PASSWORD)
            .await
            .expect("admin login");
        Self { state, app, admin }
    }

    pub async fn login(&self, username: &str, password: &str) -> Option<Login> {
        login(&self.app, username, password).await
    }

    pub async fn request(
        &self,
        method: &str,
        uri: &str,
        body: Option<Value>,
        login: &Login,
        csrf: bool,
    ) -> ResponseParts {
        let mut builder = Request::builder()
            .method(method)
            .uri(uri)
            .header(header::COOKIE, &login.cookie);
        if csrf {
            builder = builder.header("x-csrf-token", &login.csrf);
        }
        let request = if let Some(body) = body {
            builder
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(serde_json::to_vec(&body).unwrap_or_default()))
                .expect("request")
        } else {
            builder.body(Body::empty()).expect("request")
        };
        send(&self.app, request).await
    }

    pub async fn create_project(&self) -> String {
        self.create_project_flags(false, false).await
    }

    pub async fn create_project_flags(&self, watermark: bool, audit: bool) -> String {
        let preview = self
            .request(
                "POST",
                "/api/projects/import-preview",
                Some(json!({ "name": "测试项目", "ass": ASS_SAMPLE })),
                &self.admin,
                true,
            )
            .await;
        assert_eq!(preview.status, StatusCode::OK, "{}", preview.text());
        let upload_id = preview.json()["uploadId"]
            .as_str()
            .expect("uploadId")
            .to_owned();
        let created = self
            .request(
                "POST",
                "/api/projects",
                Some(json!({
                    "name": "测试项目",
                    "uploadId": upload_id,
                    "chineseStyle": "中文",
                    "foreignStyle": "外文",
                    "watermarkEnabled": watermark,
                    "auditEnabled": audit,
                })),
                &self.admin,
                true,
            )
            .await;
        assert_eq!(created.status, StatusCode::OK, "{}", created.text());
        created.json()["id"]
            .as_str()
            .expect("project id")
            .to_owned()
    }

    pub async fn upload_file(
        &self,
        uri: &str,
        filename: &str,
        content_type: &str,
        bytes: &[u8],
        login: &Login,
    ) -> ResponseParts {
        let (boundary, body) = multipart_with_type(filename, content_type, bytes);
        let request = Request::builder()
            .method("POST")
            .uri(uri)
            .header(header::COOKIE, &login.cookie)
            .header("x-csrf-token", &login.csrf)
            .header(
                header::CONTENT_TYPE,
                format!("multipart/form-data; boundary={boundary}"),
            )
            .body(Body::from(body))
            .expect("request");
        send(&self.app, request).await
    }

    pub async fn snapshot(&self, project_id: &str) -> Value {
        let response = self
            .request(
                "GET",
                &format!("/api/projects/{project_id}"),
                None,
                &self.admin,
                false,
            )
            .await;
        assert_eq!(response.status, StatusCode::OK, "{}", response.text());
        response.json()
    }

    pub async fn operation(
        &self,
        project_id: &str,
        login: &Login,
        operation_id: &str,
        mutations: Value,
    ) -> ResponseParts {
        self.request(
            "POST",
            &format!("/api/projects/{project_id}/operations"),
            Some(json!({ "operationId": operation_id, "mutations": mutations })),
            login,
            true,
        )
        .await
    }
}

pub async fn login(app: &Router, username: &str, password: &str) -> Option<Login> {
    let request = Request::builder()
        .method("POST")
        .uri("/api/auth/login")
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(
            serde_json::to_vec(&json!({ "username": username, "password": password }))
                .unwrap_or_default(),
        ))
        .expect("request");
    let response = send(app, request).await;
    if response.status != StatusCode::OK {
        return None;
    }
    let cookie = session_cookie(&response.headers)?;
    let csrf = response.json()["user"]["csrfToken"].as_str()?.to_owned();
    let user_id = response.json()["user"]["id"].as_str()?.to_owned();
    Some(Login {
        cookie,
        csrf,
        user_id,
    })
}

pub async fn send(app: &Router, mut request: Request<Body>) -> ResponseParts {
    request.extensions_mut().insert(ConnectInfo(
        "127.0.0.1:34567"
            .parse::<std::net::SocketAddr>()
            .expect("addr"),
    ));
    let response = app.clone().oneshot(request).await.expect("response");
    let status = response.status();
    let headers = response.headers().clone();
    let body = axum::body::to_bytes(response.into_body(), 32 * 1024 * 1024)
        .await
        .expect("body")
        .to_vec();
    ResponseParts {
        status,
        headers,
        body,
    }
}

pub fn multipart_body(file_name: &str, bytes: &[u8]) -> (String, Vec<u8>) {
    multipart_with_type(file_name, "video/mp4", bytes)
}

pub fn multipart_with_type(file_name: &str, content_type: &str, bytes: &[u8]) -> (String, Vec<u8>) {
    let boundary = format!("----subweb{}", uuid::Uuid::new_v4());
    let mut body = Vec::new();
    body.extend_from_slice(
        format!(
            "--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"{file_name}\"\r\nContent-Type: {content_type}\r\n\r\n"
        )
        .as_bytes(),
    );
    body.extend_from_slice(bytes);
    body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());
    (boundary, body)
}

pub async fn first_asset_id(state: &AppState, project_id: &str) -> String {
    let row = subweb_server::db_query!(
        "SELECT id FROM media_assets WHERE project_id = ? ORDER BY created_at DESC LIMIT 1",
    )
    .bind(project_id)
    .fetch_one(&state.db.pool)
    .await
    .expect("asset");
    row.try_get("id").expect("asset id")
}

#[expect(
    clippy::too_many_lines,
    reason = "database matrix scenario is kept as one portable workflow"
)]
pub async fn matrix_workflow(app: &TestApp) {
    let project_id = app.create_project().await;
    let snapshot = app.snapshot(&project_id).await;
    assert_eq!(snapshot["lines"].as_array().expect("lines").len(), 7);
    let line_id = snapshot["lines"][0]["id"]
        .as_str()
        .expect("line")
        .to_owned();
    let update = app
        .operation(
            &project_id,
            &app.admin,
            &uuid::Uuid::new_v4().to_string(),
            json!([{
                "kind": "update-lines",
                "updates": [{ "id": line_id, "baseVersion": 1, "patch": { "text": "matrix edit" } }]
            }]),
        )
        .await;
    assert_eq!(update.status, StatusCode::OK, "{}", update.text());
    let duplicate = app
        .request(
            "POST",
            &format!("/api/projects/{project_id}/lines/{line_id}/duplicate-empty"),
            Some(json!({ "styleRole": "chinese" })),
            &app.admin,
            true,
        )
        .await;
    assert_eq!(duplicate.status, StatusCode::OK, "{}", duplicate.text());
    assert_eq!(duplicate.json()["line"]["text"], "");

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
                "updates": [{ "id": line_id, "baseVersion": 2, "patch": { "text": "changed" } }]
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
    let after = app.snapshot(&project_id).await;
    assert_eq!(after["lines"][0]["text"], "matrix edit");

    let created_user = app
        .request(
            "POST",
            "/api/users",
            Some(json!({
                "username": "matrix-user",
                "displayName": "Matrix User",
                "password": "matrix-pass",
            })),
            &app.admin,
            true,
        )
        .await;
    assert_eq!(
        created_user.status,
        StatusCode::OK,
        "{}",
        created_user.text()
    );
    let matrix_user = app
        .login("matrix-user", "matrix-pass")
        .await
        .expect("matrix user login");
    let me = app
        .request("GET", "/api/me", None, &matrix_user, false)
        .await;
    assert_eq!(me.status, StatusCode::OK, "{}", me.text());
    let user_id = created_user.json()["id"]
        .as_str()
        .expect("user id")
        .to_owned();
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
    assert!(app.login("matrix-user", "matrix-pass").await.is_none());

    let profiles = app
        .request("GET", "/api/transcode-profiles", None, &app.admin, false)
        .await;
    assert_eq!(profiles.status, StatusCode::OK, "{}", profiles.text());
    let profiles = profiles.json();
    let profiles = profiles.as_array().expect("profiles");
    assert!(profiles.len() >= 4);
    assert!(profiles.iter().any(|profile| {
        profile["id"] == "preset-cn-1-4"
            && profile["qsvLowPower"] == "auto"
            && profile["audioKbps"] == 192
    }));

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
    assert_eq!(fonts.json().as_array().expect("fonts").len(), 0);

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
    assert!(export.text().contains("matrix edit"));
    assert!(!export.text().contains("[Aegisub Project Garbage]"));

    let watermark_count: i64 =
        subweb_server::db_query_scalar!("SELECT COUNT(*) FROM watermark_tokens")
            .fetch_one(&app.state.db.pool)
            .await
            .expect("watermark table");
    assert_eq!(watermark_count, 0);
    let audit_count: i64 = subweb_server::db_query_scalar!("SELECT COUNT(*) FROM project_audit")
        .fetch_one(&app.state.db.pool)
        .await
        .expect("audit table");
    assert_eq!(audit_count, 0);

    let settings = app
        .request(
            "PATCH",
            &format!("/api/projects/{project_id}/settings"),
            Some(json!({ "watermarkEnabled": true, "auditEnabled": true })),
            &app.admin,
            true,
        )
        .await;
    assert_eq!(settings.status, StatusCode::OK, "{}", settings.text());
    let token = app
        .request(
            "POST",
            &format!("/api/projects/{project_id}/watermark-token"),
            Some(json!({
                "viewportWidth": 800,
                "viewportHeight": 600,
                "dpr": 1.0,
            })),
            &app.admin,
            true,
        )
        .await;
    assert_eq!(token.status, StatusCode::OK, "{}", token.text());
    assert_eq!(token.json()["code"].as_str().expect("code").len(), 32);
    let open = app
        .request(
            "GET",
            &format!("/api/projects/{project_id}"),
            None,
            &app.admin,
            false,
        )
        .await;
    assert_eq!(open.status, StatusCode::OK, "{}", open.text());
    let audit = app
        .request(
            "GET",
            &format!("/api/projects/{project_id}/audit?page=1&pageSize=5"),
            None,
            &app.admin,
            false,
        )
        .await;
    assert_eq!(audit.status, StatusCode::OK, "{}", audit.text());
    assert!(audit.json()["total"].as_i64().expect("total") >= 1);

    for table in ["app_settings", "hardware_probes", "media_uploads"] {
        let count: i64 = subweb_server::db_query_scalar!(subweb_server::db::sql_for(&format!(
            "SELECT COUNT(*) FROM {table}",
        )))
        .fetch_one(&app.state.db.pool)
        .await
        .expect("migration table");
        assert!(count >= 0);
    }
    let storage_backend: String =
        subweb_server::db_query_scalar!("SELECT storage_backend FROM projects WHERE id = ?",)
            .bind(&project_id)
            .fetch_one(&app.state.db.pool)
            .await
            .expect("storage backend");
    assert_eq!(storage_backend, "local");
    let settings = app
        .request(
            "PUT",
            "/api/transcoder/settings",
            Some(json!({ "backend": "cpu", "qsvLowPower": "off" })),
            &app.admin,
            true,
        )
        .await;
    assert_eq!(settings.status, StatusCode::OK, "{}", settings.text());
    assert_eq!(settings.json()["configuredBackend"], "cpu");
}
