//! Watermark token issuance, screenshot decoding and project audit coverage.

#[expect(
    dead_code,
    reason = "shared test helpers are used by different integration binaries"
)]
mod common;

use std::io::Cursor;

use axum::body::Body;
use axum::http::{Request, StatusCode, header};
use common::{ASS_SAMPLE, TestApp, send};
use image::{DynamicImage, ImageFormat, RgbImage, Rgba, RgbaImage};
use serde_json::{Value, json};

const CELL: u32 = 16;
const CODE_BITS: usize = 144;
const SUPERCELL: u32 = 12;

/// Which pixel layout the test image uses. `Supercell` is what the current
/// frontend paints; `Raster` reproduces screenshots issued before the layout
/// change so the decoder's backward-compatibility path stays covered.
#[derive(Clone, Copy, PartialEq, Eq)]
enum TestLayout {
    Raster,
    Supercell,
}

fn crc16(bytes: &[u8]) -> u16 {
    let mut crc = 0xFFFF_u16;
    for byte in bytes {
        crc ^= u16::from(*byte) << 8;
        for _ in 0..8 {
            crc = if crc & 0x8000 != 0 {
                (crc << 1) ^ 0x1021
            } else {
                crc << 1
            };
        }
    }
    crc
}

fn code_bits(code: &str) -> [bool; CODE_BITS] {
    let mut bytes = [0_u8; 16];
    for (index, byte) in bytes.iter_mut().enumerate() {
        *byte = u8::from_str_radix(&code[index * 2..index * 2 + 2], 16).expect("hex");
    }
    let crc = crc16(&bytes);
    let mut bits = [false; CODE_BITS];
    for index in 0..CODE_BITS {
        let byte = if index < 128 {
            bytes[index / 8]
        } else {
            let crc_index = index - 128;
            if crc_index < 8 {
                u8::try_from(crc >> 8).unwrap_or(0)
            } else {
                u8::try_from(crc & 0xff).unwrap_or(0)
            }
        };
        bits[index] = ((byte >> (7 - (index % 8))) & 1) == 1;
    }
    bits
}

fn base_color(x: u32, y: u32, width: u32, height: u32) -> Rgba<u8> {
    let horizontal = if width > 1 { x * 60 / (width - 1) } else { 0 };
    let vertical = if height > 1 { y * 30 / (height - 1) } else { 0 };
    Rgba([
        u8::try_from(100 + horizontal).unwrap_or(180),
        u8::try_from(110 + vertical).unwrap_or(150),
        u8::try_from(125 + horizontal / 2).unwrap_or(160),
        255,
    ])
}

fn render(code: &str, width: u32, height: u32, alpha: f32, offset: u32) -> RgbaImage {
    render_layout(code, width, height, alpha, offset, TestLayout::Supercell)
}

fn render_raster(code: &str, width: u32, height: u32, alpha: f32, offset: u32) -> RgbaImage {
    render_layout(code, width, height, alpha, offset, TestLayout::Raster)
}

fn render_layout(
    code: &str,
    width: u32,
    height: u32,
    alpha: f32,
    offset: u32,
    layout: TestLayout,
) -> RgbaImage {
    let bits = code_bits(code);
    let mut image = RgbaImage::from_fn(width, height, |x, y| base_color(x, y, width, height));
    let cols = width / CELL;
    let rows = height / CELL;
    for cy in 0..rows {
        for cx in 0..cols {
            let index = match layout {
                TestLayout::Raster => ((cy * cols + cx) as usize) % CODE_BITS,
                TestLayout::Supercell => ((cy % SUPERCELL) * SUPERCELL + (cx % SUPERCELL)) as usize,
            };
            let bit = bits[index];
            for y in 0..CELL {
                for x in 0..CELL {
                    let px = offset + cx * CELL + x;
                    let py = offset + cy * CELL + y;
                    if px >= width || py >= height {
                        continue;
                    }
                    let base = image.get_pixel(px, py).0;
                    let blend = |channel: u8, target: u8| -> u8 {
                        let value = f32::from(target) * alpha + f32::from(channel) * (1.0 - alpha);
                        #[expect(
                            clippy::cast_possible_truncation,
                            clippy::cast_sign_loss,
                            reason = "blend stays inside 0..255"
                        )]
                        let rounded = value.round() as u8;
                        rounded
                    };
                    let pixel = if bit {
                        [
                            blend(base[0], 255),
                            blend(base[1], 0),
                            blend(base[2], 0),
                            255,
                        ]
                    } else {
                        [
                            blend(base[0], 0),
                            blend(base[1], 255),
                            blend(base[2], 255),
                            255,
                        ]
                    };
                    image.put_pixel(px, py, Rgba(pixel));
                }
            }
        }
    }
    image
}

fn plain(width: u32, height: u32) -> RgbaImage {
    RgbaImage::from_fn(width, height, |x, y| base_color(x, y, width, height))
}

fn png_bytes(image: &RgbaImage) -> Vec<u8> {
    let mut cursor = Cursor::new(Vec::new());
    DynamicImage::ImageRgba8(image.clone())
        .write_to(&mut cursor, ImageFormat::Png)
        .expect("png");
    cursor.into_inner()
}

fn jpeg_bytes(image: &RgbaImage) -> Vec<u8> {
    let rgb: RgbImage = DynamicImage::ImageRgba8(image.clone()).to_rgb8();
    let mut cursor = Cursor::new(Vec::new());
    let mut encoder = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut cursor, 92);
    encoder.encode_image(&rgb).expect("jpeg");
    cursor.into_inner()
}

fn crop(image: &RgbaImage, x: u32, y: u32, width: u32, height: u32) -> RgbaImage {
    image::imageops::crop_imm(image, x, y, width, height).to_image()
}

async fn assert_decodes(
    app: &TestApp,
    project_id: &str,
    filename: &str,
    content_type: &str,
    bytes: &[u8],
) {
    let decoded = decode(app, project_id, filename, content_type, bytes).await;
    assert_eq!(decoded.status, StatusCode::OK, "{}", decoded.text());
    let body = decoded.json();
    assert_eq!(body["success"], true, "{body}");
    assert_eq!(body["userId"], app.admin.user_id);
    assert!(
        body["confidence"].as_f64().expect("confidence") > 0.1,
        "{body}"
    );
}

async fn assert_rejects(
    app: &TestApp,
    project_id: &str,
    filename: &str,
    content_type: &str,
    bytes: &[u8],
) {
    let decoded = decode(app, project_id, filename, content_type, bytes).await;
    assert_eq!(decoded.status, StatusCode::OK, "{}", decoded.text());
    let body = decoded.json();
    assert_eq!(body["success"], false, "{body}");
    assert!(body["userId"].is_null(), "{body}");
}

async fn issue_token(app: &TestApp, project_id: &str, width: i64, height: i64) -> Value {
    issue_token_dpr(app, project_id, width, height, 1.0).await
}

async fn issue_token_dpr(
    app: &TestApp,
    project_id: &str,
    width: i64,
    height: i64,
    dpr: f64,
) -> Value {
    let response = app
        .request(
            "POST",
            &format!("/api/projects/{project_id}/watermark-token"),
            Some(json!({
                "viewportWidth": width,
                "viewportHeight": height,
                "dpr": dpr,
            })),
            &app.admin,
            true,
        )
        .await;
    assert_eq!(response.status, StatusCode::OK, "{}", response.text());
    response.json()
}

async fn decode(
    app: &TestApp,
    project_id: &str,
    filename: &str,
    content_type: &str,
    bytes: &[u8],
) -> common::ResponseParts {
    app.upload_file(
        &format!("/api/projects/{project_id}/watermark/decode"),
        filename,
        content_type,
        bytes,
        &app.admin,
    )
    .await
}

async fn create_user(app: &TestApp, username: &str) -> common::Login {
    let created = app
        .request(
            "POST",
            "/api/users",
            Some(json!({
                "username": username,
                "displayName": username,
                "password": "member-pass",
            })),
            &app.admin,
            true,
        )
        .await;
    assert_eq!(created.status, StatusCode::OK, "{}", created.text());
    app.login(username, "member-pass")
        .await
        .expect("member login")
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

async fn list_audit(app: &TestApp, project_id: &str, query: &str) -> Value {
    let response = app
        .request(
            "GET",
            &format!("/api/projects/{project_id}/audit?{query}"),
            None,
            &app.admin,
            false,
        )
        .await;
    assert_eq!(response.status, StatusCode::OK, "{}", response.text());
    response.json()
}

#[tokio::test(flavor = "multi_thread")]
async fn settings_and_token_permissions() {
    let temp = tempfile::tempdir().expect("tempdir");
    let app = TestApp::new(temp.path()).await;
    let project_id = app.create_project().await;

    let disabled = app
        .request(
            "POST",
            &format!("/api/projects/{project_id}/watermark-token"),
            Some(json!({ "viewportWidth": 1280, "viewportHeight": 720, "dpr": 1.0 })),
            &app.admin,
            true,
        )
        .await;
    assert_eq!(disabled.status, StatusCode::CONFLICT, "{}", disabled.text());

    let editor = create_user(&app, "sec-editor").await;
    let viewer = create_user(&app, "sec-viewer").await;
    add_member(&app, &project_id, "sec-editor", "editor").await;
    add_member(&app, &project_id, "sec-viewer", "viewer").await;

    for login in [&editor, &viewer] {
        let denied = app
            .request(
                "PATCH",
                &format!("/api/projects/{project_id}/settings"),
                Some(json!({ "watermarkEnabled": true })),
                login,
                true,
            )
            .await;
        assert_eq!(denied.status, StatusCode::FORBIDDEN, "{}", denied.text());
    }

    let enabled = app
        .request(
            "PATCH",
            &format!("/api/projects/{project_id}/settings"),
            Some(json!({ "watermarkEnabled": true, "auditEnabled": true })),
            &app.admin,
            true,
        )
        .await;
    assert_eq!(enabled.status, StatusCode::OK, "{}", enabled.text());
    assert_eq!(enabled.json()["watermarkEnabled"], true);
    assert_eq!(enabled.json()["auditEnabled"], true);

    let snapshot = app.snapshot(&project_id).await;
    assert_eq!(snapshot["meta"]["watermarkEnabled"], true);
    assert_eq!(snapshot["meta"]["auditEnabled"], true);

    let token = issue_token(&app, &project_id, 1280, 720).await;
    assert_eq!(token["projectId"], project_id);
    assert_eq!(token["userId"], app.admin.user_id);
    let code = token["code"].as_str().expect("code");
    assert_eq!(code.len(), 32);
    assert!(code.chars().all(|ch| ch.is_ascii_hexdigit()));
    assert_eq!(token["sessionShort"].as_str().expect("session").len(), 12);
    assert!(
        token["expiresAt"].as_i64().expect("expiry") > token["issuedAt"].as_i64().expect("issued")
    );

    let raw_tokens: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM watermark_tokens WHERE project_id = ?")
            .bind(&project_id)
            .fetch_one(&app.state.db.pool)
            .await
            .expect("count");
    assert_eq!(raw_tokens, 1);
    let stored: String =
        sqlx::query_scalar("SELECT token_hash FROM watermark_tokens WHERE project_id = ?")
            .bind(&project_id)
            .fetch_one(&app.state.db.pool)
            .await
            .expect("hash");
    assert_ne!(stored, token["token"].as_str().expect("token"));

    let viewer_token = app
        .request(
            "POST",
            &format!("/api/projects/{project_id}/watermark-token"),
            Some(json!({ "viewportWidth": 800, "viewportHeight": 600, "dpr": 2.0 })),
            &viewer,
            true,
        )
        .await;
    assert_eq!(
        viewer_token.status,
        StatusCode::OK,
        "{}",
        viewer_token.text()
    );
    assert_eq!(viewer_token.json()["userId"], viewer.user_id);

    let oversized = app
        .request(
            "POST",
            &format!("/api/projects/{project_id}/watermark-token"),
            Some(json!({ "viewportWidth": 10000, "viewportHeight": 10000, "dpr": 4.0 })),
            &app.admin,
            true,
        )
        .await;
    assert_eq!(
        oversized.status,
        StatusCode::BAD_REQUEST,
        "{}",
        oversized.text()
    );
}

#[tokio::test(flavor = "multi_thread")]
#[expect(
    clippy::too_many_lines,
    reason = "one scenario covers PNG/JPEG, scaling, offset and isolation"
)]
async fn screenshot_decode_survives_png_jpeg_scale_and_offset() {
    let temp = tempfile::tempdir().expect("tempdir");
    let app = TestApp::new(temp.path()).await;
    let project_id = app.create_project_flags(true, true).await;
    let token = issue_token(&app, &project_id, 960, 540).await;
    let code = token["code"].as_str().expect("code").to_owned();
    assert_eq!(token["viewportWidth"], 960);

    let exact = render(&code, 960, 540, 0.008, 0);
    let decoded = decode(
        &app,
        &project_id,
        "exact.png",
        "image/png",
        &png_bytes(&exact),
    )
    .await;
    assert_eq!(decoded.status, StatusCode::OK, "{}", decoded.text());
    let body = decoded.json();
    assert_eq!(body["success"], true, "{body}");
    assert_eq!(body["userId"], app.admin.user_id);
    assert_eq!(body["projectId"], project_id);
    assert!(
        body["confidence"].as_f64().expect("confidence") > 0.1,
        "{body}"
    );

    let jpeg = decode(
        &app,
        &project_id,
        "exact.jpg",
        "image/jpeg",
        &jpeg_bytes(&exact),
    )
    .await;
    assert_eq!(jpeg.status, StatusCode::OK, "{}", jpeg.text());
    assert_eq!(jpeg.json()["success"], true, "{}", jpeg.text());

    let scaled = image::imageops::resize(&exact, 768, 432, image::imageops::FilterType::Triangle);
    let scaled_result = decode(
        &app,
        &project_id,
        "scaled.png",
        "image/png",
        &png_bytes(&scaled),
    )
    .await;
    assert_eq!(
        scaled_result.status,
        StatusCode::OK,
        "{}",
        scaled_result.text()
    );
    assert_eq!(
        scaled_result.json()["success"],
        true,
        "{}",
        scaled_result.text()
    );

    let offset = render(&code, 960, 540, 0.008, 7);
    let offset_result = decode(
        &app,
        &project_id,
        "offset.png",
        "image/png",
        &png_bytes(&offset),
    )
    .await;
    assert_eq!(
        offset_result.status,
        StatusCode::OK,
        "{}",
        offset_result.text()
    );
    assert_eq!(
        offset_result.json()["success"],
        true,
        "{}",
        offset_result.text()
    );

    let plain_image = plain(960, 540);
    let plain_result = decode(
        &app,
        &project_id,
        "plain.png",
        "image/png",
        &png_bytes(&plain_image),
    )
    .await;
    assert_eq!(
        plain_result.status,
        StatusCode::OK,
        "{}",
        plain_result.text()
    );
    assert_eq!(
        plain_result.json()["success"],
        false,
        "{}",
        plain_result.text()
    );

    let other_project = app.create_project_flags(true, false).await;
    let other_token = issue_token(&app, &other_project, 960, 540).await;
    let other_code = other_token["code"].as_str().expect("other code");
    let foreign = render(other_code, 960, 540, 0.008, 0);
    let foreign_result = decode(
        &app,
        &project_id,
        "foreign.png",
        "image/png",
        &png_bytes(&foreign),
    )
    .await;
    assert_eq!(
        foreign_result.status,
        StatusCode::OK,
        "{}",
        foreign_result.text()
    );
    assert_eq!(
        foreign_result.json()["success"],
        false,
        "{}",
        foreign_result.text()
    );

    let invalid = decode(&app, &project_id, "note.txt", "text/plain", b"not an image").await;
    assert_eq!(
        invalid.status,
        StatusCode::BAD_REQUEST,
        "{}",
        invalid.text()
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn native_crops_and_partial_codewords_identify_the_user() {
    let temp = tempfile::tempdir().expect("tempdir");
    let app = TestApp::new(temp.path()).await;
    let project_id = app.create_project_flags(true, false).await;
    let token = issue_token(&app, &project_id, 960, 540).await;
    let code = token["code"].as_str().expect("code");
    let full = render(code, 960, 540, 0.008, 0);

    let offset_crop = crop(&full, 37, 53, 300, 260);
    assert_decodes(
        &app,
        &project_id,
        "offset-crop.png",
        "image/png",
        &png_bytes(&offset_crop),
    )
    .await;

    let vertical_strip = crop(&full, 213, 0, 80, 540);
    assert_decodes(
        &app,
        &project_id,
        "vertical-strip.png",
        "image/png",
        &png_bytes(&vertical_strip),
    )
    .await;

    let horizontal_strip = crop(&full, 0, 301, 960, 80);
    assert_decodes(
        &app,
        &project_id,
        "horizontal-strip.png",
        "image/png",
        &png_bytes(&horizontal_strip),
    )
    .await;

    // 4 aligned supercell rows = 4 × 12 = 48 distinct bits, the documented
    // minimum. The strip starts on a cell boundary so exactly four rows fit.
    let minimum_partial = crop(&full, 0, 304, 960, 64);
    assert_decodes(
        &app,
        &project_id,
        "partial-48bit.png",
        "image/png",
        &png_bytes(&minimum_partial),
    )
    .await;

    // 3 supercell rows = 36 bits. This is below the evidence threshold and must
    // fail rather than guess a token.
    let too_small = crop(&full, 0, 304, 960, 48);
    assert_rejects(
        &app,
        &project_id,
        "partial-36bit.png",
        "image/png",
        &png_bytes(&too_small),
    )
    .await;

    assert_decodes(
        &app,
        &project_id,
        "offset-crop.jpg",
        "image/jpeg",
        &jpeg_bytes(&offset_crop),
    )
    .await;
}

#[tokio::test(flavor = "multi_thread")]
async fn legacy_raster_layout_still_decodes_crops_and_jpeg() {
    let temp = tempfile::tempdir().expect("tempdir");
    let app = TestApp::new(temp.path()).await;
    let project_id = app.create_project_flags(true, false).await;
    let token = issue_token(&app, &project_id, 960, 540).await;
    let code = token["code"].as_str().expect("code");
    let full = render_raster(code, 960, 540, 0.008, 0);

    assert_decodes(
        &app,
        &project_id,
        "legacy-full.png",
        "image/png",
        &png_bytes(&full),
    )
    .await;
    let offset_crop = crop(&full, 37, 53, 300, 260);
    assert_decodes(
        &app,
        &project_id,
        "legacy-crop.png",
        "image/png",
        &png_bytes(&offset_crop),
    )
    .await;
    assert_decodes(
        &app,
        &project_id,
        "legacy-crop.jpg",
        "image/jpeg",
        &jpeg_bytes(&offset_crop),
    )
    .await;
}

#[tokio::test(flavor = "multi_thread")]
async fn dpr_two_device_pixels_and_css_resolution_screenshots_decode() {
    let temp = tempfile::tempdir().expect("tempdir");
    let app = TestApp::new(temp.path()).await;
    let project_id = app.create_project_flags(true, false).await;
    let token = issue_token_dpr(&app, &project_id, 800, 600, 2.0).await;
    let code = token["code"].as_str().expect("code");
    assert_eq!(token["dpr"], 2.0);

    let device = render(code, 1600, 1200, 0.008, 0);
    let device_crop = crop(&device, 37, 53, 400, 400);
    assert_decodes(
        &app,
        &project_id,
        "dpr2-crop.png",
        "image/png",
        &png_bytes(&device_crop),
    )
    .await;

    let css = image::imageops::resize(&device, 800, 600, image::imageops::FilterType::Triangle);
    assert_decodes(
        &app,
        &project_id,
        "dpr2-css.png",
        "image/png",
        &png_bytes(&css),
    )
    .await;
}

#[tokio::test(flavor = "multi_thread")]
async fn multiple_tokens_resolve_the_right_user_without_ambiguity() {
    let temp = tempfile::tempdir().expect("tempdir");
    let app = TestApp::new(temp.path()).await;
    let project_id = app.create_project_flags(true, false).await;
    let viewer = create_user(&app, "wm-viewer").await;
    add_member(&app, &project_id, "wm-viewer", "viewer").await;
    let admin_token = issue_token(&app, &project_id, 960, 540).await;
    let viewer_token = app
        .request(
            "POST",
            &format!("/api/projects/{project_id}/watermark-token"),
            Some(json!({ "viewportWidth": 960, "viewportHeight": 540, "dpr": 1.0 })),
            &viewer,
            true,
        )
        .await;
    assert_eq!(
        viewer_token.status,
        StatusCode::OK,
        "{}",
        viewer_token.text()
    );
    let admin_code = admin_token["code"].as_str().expect("admin code");
    let viewer_code = viewer_token.json()["code"]
        .as_str()
        .expect("viewer code")
        .to_owned();

    let admin_shot = render(admin_code, 960, 540, 0.008, 0);
    let decoded_admin = decode(
        &app,
        &project_id,
        "admin.png",
        "image/png",
        &png_bytes(&crop(&admin_shot, 37, 53, 300, 260)),
    )
    .await;
    assert_eq!(decoded_admin.status, StatusCode::OK);
    let body = decoded_admin.json();
    assert_eq!(body["success"], true, "{body}");
    assert_eq!(body["userId"], app.admin.user_id);

    let viewer_shot = render(&viewer_code, 960, 540, 0.008, 0);
    let decoded_viewer = decode(
        &app,
        &project_id,
        "viewer.png",
        "image/png",
        &png_bytes(&crop(&viewer_shot, 37, 53, 300, 260)),
    )
    .await;
    assert_eq!(decoded_viewer.status, StatusCode::OK);
    let body = decoded_viewer.json();
    assert_eq!(body["success"], true, "{body}");
    assert_eq!(body["userId"], viewer.user_id);
}

#[tokio::test(flavor = "multi_thread")]
async fn foreign_unknown_and_blank_screenshots_do_not_false_positive() {
    let temp = tempfile::tempdir().expect("tempdir");
    let app = TestApp::new(temp.path()).await;
    let project_id = app.create_project_flags(true, false).await;
    let other_project = app.create_project_flags(true, false).await;
    let token = issue_token(&app, &project_id, 960, 540).await;
    let code = token["code"].as_str().expect("code");
    let other = issue_token(&app, &other_project, 960, 540).await;
    let other_code = other["code"].as_str().expect("other code");

    let own = render(code, 960, 540, 0.008, 0);
    let own_crop = crop(&own, 37, 53, 300, 260);
    assert_decodes(
        &app,
        &project_id,
        "own.png",
        "image/png",
        &png_bytes(&own_crop),
    )
    .await;

    let foreign = render(other_code, 960, 540, 0.008, 0);
    assert_rejects(
        &app,
        &project_id,
        "foreign.png",
        "image/png",
        &png_bytes(&crop(&foreign, 37, 53, 300, 260)),
    )
    .await;

    let unknown = render("0f1e2d3c4b5a69788796a5b4c3d2e1f0", 960, 540, 0.008, 0);
    assert_rejects(
        &app,
        &project_id,
        "unknown.png",
        "image/png",
        &png_bytes(&crop(&unknown, 37, 53, 300, 260)),
    )
    .await;

    let blank = plain(960, 540);
    assert_rejects(
        &app,
        &project_id,
        "blank.png",
        "image/png",
        &png_bytes(&crop(&blank, 37, 53, 300, 260)),
    )
    .await;
}

#[tokio::test(flavor = "multi_thread")]
async fn screenshot_limits_are_enforced() {
    let temp = tempfile::tempdir().expect("tempdir");
    let byte_app = TestApp::new_with_screenshot_limits(temp.path(), 1024, 40_000_000).await;
    let byte_project = byte_app.create_project_flags(true, false).await;
    let token = issue_token(&byte_app, &byte_project, 800, 600).await;
    let code = token["code"].as_str().expect("code");
    let image = render(code, 800, 600, 0.008, 0);

    let too_large = decode(
        &byte_app,
        &byte_project,
        "large.png",
        "image/png",
        &png_bytes(&image),
    )
    .await;
    assert_eq!(too_large.status, StatusCode::PAYLOAD_TOO_LARGE);

    let temp = tempfile::tempdir().expect("tempdir");
    let pixel_app =
        TestApp::new_with_screenshot_limits(temp.path(), 25 * 1024 * 1024, 600_000).await;
    let pixel_project = pixel_app.create_project_flags(true, false).await;
    let token = issue_token(&pixel_app, &pixel_project, 800, 600).await;
    let code = token["code"].as_str().expect("code");
    let too_many_pixels_image = render(code, 1000, 700, 0.008, 0);
    let too_many_pixels = decode(
        &pixel_app,
        &pixel_project,
        "large-dimensions.png",
        "image/png",
        &png_bytes(&too_many_pixels_image),
    )
    .await;
    assert_eq!(too_many_pixels.status, StatusCode::PAYLOAD_TOO_LARGE);
}

#[tokio::test(flavor = "multi_thread")]
#[expect(
    clippy::too_many_lines,
    reason = "one scenario covers filters, CSV, permissions and the audit switch"
)]
async fn audit_records_filters_exports_and_respects_switch() {
    let temp = tempfile::tempdir().expect("tempdir");
    let app = TestApp::new(temp.path()).await;
    let project_id = app.create_project_flags(false, true).await;

    app.snapshot(&project_id).await;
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

    for (event, position) in [("start", 0_i64), ("heartbeat", 30_000), ("stop", 31_000)] {
        let response = app
            .request(
                "POST",
                &format!("/api/projects/{project_id}/playback"),
                Some(json!({ "event": event, "positionMs": position })),
                &app.admin,
                true,
            )
            .await;
        assert_eq!(response.status, StatusCode::OK, "{}", response.text());
    }

    let stale = app
        .request(
            "POST",
            &format!("/api/projects/{project_id}/playback"),
            Some(json!({ "event": "heartbeat", "positionMs": 99_999 })),
            &app.admin,
            true,
        )
        .await;
    assert_eq!(stale.status, StatusCode::CONFLICT, "{}", stale.text());

    let settings = app
        .request(
            "PATCH",
            &format!("/api/projects/{project_id}/settings"),
            Some(json!({ "watermarkEnabled": true })),
            &app.admin,
            true,
        )
        .await;
    assert_eq!(settings.status, StatusCode::OK, "{}", settings.text());

    let page = list_audit(&app, &project_id, "page=1&pageSize=50").await;
    let items = page["items"].as_array().expect("items");
    assert_eq!(page["total"], 6, "{page}");
    let actions = items
        .iter()
        .map(|item| item["action"].as_str().unwrap_or_default())
        .collect::<Vec<_>>();
    for expected in [
        "project.open",
        "export.ass",
        "playback.start",
        "playback.heartbeat",
        "playback.stop",
        "settings.update",
    ] {
        assert!(actions.contains(&expected), "missing {expected}: {page}");
    }
    let first = &items[0];
    assert_eq!(first["ip"], "127.0.0.1");
    assert_eq!(first["result"], "ok");
    assert_eq!(first["userName"], "管理员");
    assert!(first["userAgent"].as_str().is_some());

    let filtered = list_audit(&app, &project_id, "action=playback.start").await;
    assert_eq!(filtered["total"], 1, "{filtered}");
    assert_eq!(filtered["items"][0]["action"], "playback.start");

    let paged = list_audit(&app, &project_id, "page=2&pageSize=2").await;
    assert_eq!(paged["total"], 6);
    assert_eq!(paged["items"].as_array().expect("items").len(), 2);
    assert_eq!(paged["page"], 2);

    let csv = app
        .request(
            "GET",
            &format!("/api/projects/{project_id}/audit.csv?action=export.ass"),
            None,
            &app.admin,
            false,
        )
        .await;
    assert_eq!(csv.status, StatusCode::OK, "{}", csv.text());
    let text = csv.text();
    assert!(text.contains("projectId"), "{text}");
    assert!(text.contains("export.ass"), "{text}");

    let viewer = create_user(&app, "audit-viewer").await;
    add_member(&app, &project_id, "audit-viewer", "viewer").await;
    let denied = app
        .request(
            "GET",
            &format!("/api/projects/{project_id}/audit"),
            None,
            &viewer,
            false,
        )
        .await;
    assert_eq!(denied.status, StatusCode::FORBIDDEN);

    let editor = create_user(&app, "audit-editor").await;
    add_member(&app, &project_id, "audit-editor", "editor").await;
    let denied = app
        .request(
            "GET",
            &format!("/api/projects/{project_id}/audit"),
            None,
            &editor,
            false,
        )
        .await;
    assert_eq!(denied.status, StatusCode::FORBIDDEN);

    let before = list_audit(&app, &project_id, "page=1&pageSize=200").await["total"]
        .as_i64()
        .expect("total");
    let disabled = app
        .request(
            "PATCH",
            &format!("/api/projects/{project_id}/settings"),
            Some(json!({ "auditEnabled": false })),
            &app.admin,
            true,
        )
        .await;
    assert_eq!(disabled.status, StatusCode::OK, "{}", disabled.text());
    app.snapshot(&project_id).await;
    let after = list_audit(&app, &project_id, "page=1&pageSize=200").await["total"]
        .as_i64()
        .expect("total");
    assert_eq!(
        after,
        before + 1,
        "disabling audit records the switch change, keeps old rows and stops later ones"
    );

    let purge = app
        .request(
            "POST",
            &format!("/api/projects/{project_id}/audit/purge"),
            Some(json!({ "beforeMs": i64::MAX / 2 })),
            &app.admin,
            true,
        )
        .await;
    assert_eq!(purge.status, StatusCode::OK, "{}", purge.text());
    assert!(purge.json()["deleted"].as_i64().expect("deleted") >= before);
    let purged = list_audit(&app, &project_id, "page=1&pageSize=200").await;
    assert_eq!(purged["total"], 0, "{purged}");
}

#[tokio::test(flavor = "multi_thread")]
async fn audit_disabled_project_records_nothing() {
    let temp = tempfile::tempdir().expect("tempdir");
    let app = TestApp::new(temp.path()).await;
    let project_id = app.create_project().await;
    app.snapshot(&project_id).await;
    let page = list_audit(&app, &project_id, "page=1&pageSize=10").await;
    assert_eq!(page["total"], 0, "{page}");
}

#[tokio::test(flavor = "multi_thread")]
async fn legacy_project_creation_defaults_switches_off() {
    let temp = tempfile::tempdir().expect("tempdir");
    let app = TestApp::new(temp.path()).await;
    let preview = app
        .request(
            "POST",
            "/api/projects/import-preview",
            Some(json!({ "name": "legacy", "ass": ASS_SAMPLE })),
            &app.admin,
            true,
        )
        .await;
    let upload_id = preview.json()["uploadId"]
        .as_str()
        .expect("upload")
        .to_owned();
    let created = app
        .request(
            "POST",
            "/api/projects",
            Some(json!({
                "name": "legacy",
                "uploadId": upload_id,
                "chineseStyle": "中文",
                "foreignStyle": "外文",
            })),
            &app.admin,
            true,
        )
        .await;
    assert_eq!(created.status, StatusCode::OK, "{}", created.text());
    let project_id = created.json()["id"].as_str().expect("id").to_owned();
    let snapshot = app.snapshot(&project_id).await;
    assert_eq!(snapshot["meta"]["watermarkEnabled"], false);
    assert_eq!(snapshot["meta"]["auditEnabled"], false);
}

#[tokio::test(flavor = "multi_thread")]
async fn decode_requires_csrf_and_owner() {
    let temp = tempfile::tempdir().expect("tempdir");
    let app = TestApp::new(temp.path()).await;
    let project_id = app.create_project_flags(true, false).await;
    let token = issue_token(&app, &project_id, 640, 360).await;
    let code = token["code"].as_str().expect("code");
    let png = png_bytes(&render(code, 640, 360, 0.008, 0));

    let (boundary, body) = common::multipart_with_type("shot.png", "image/png", &png);
    let no_csrf = send(
        &app.app,
        Request::builder()
            .method("POST")
            .uri(format!("/api/projects/{project_id}/watermark/decode"))
            .header(header::COOKIE, &app.admin.cookie)
            .header(
                header::CONTENT_TYPE,
                format!("multipart/form-data; boundary={boundary}"),
            )
            .body(Body::from(body))
            .expect("request"),
    )
    .await;
    assert_eq!(no_csrf.status, StatusCode::FORBIDDEN);

    let editor = create_user(&app, "decode-editor").await;
    add_member(&app, &project_id, "decode-editor", "editor").await;
    let denied = app
        .upload_file(
            &format!("/api/projects/{project_id}/watermark/decode"),
            "shot.png",
            "image/png",
            &png,
            &editor,
        )
        .await;
    assert_eq!(denied.status, StatusCode::FORBIDDEN, "{}", denied.text());
}
