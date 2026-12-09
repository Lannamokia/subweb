//! HTTP router, middleware and health endpoints.

pub mod attachments;
pub mod auth;
pub mod fonts;
pub mod hardware;
pub mod lines;
pub mod media;
pub mod operations;
pub mod profiles;
pub mod projects;
pub mod security;
pub mod speakers;
pub mod storage;
pub mod styles;
pub mod uploads;
pub mod users;
pub mod vertical_text;
pub mod ws;

use std::fmt::Write as _;
use std::net::SocketAddr;

use axum::extract::{ConnectInfo, DefaultBodyLimit, Request, State};
use axum::http::{HeaderValue, Method, StatusCode, header};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post, put};
use axum::{Json, Router};
use serde_json::json;
use tower_http::services::{ServeDir, ServeFile};
use tower_http::trace::TraceLayer;

use crate::audit::client_info;
use crate::error::{AppError, scope_request_id};
use crate::state::AppState;

/// Start the HTTP server until shutdown.
///
/// # Errors
///
/// Returns an error when binding or serving fails.
pub async fn serve(state: AppState) -> Result<(), AppError> {
    let bind = state.config.bind;
    let listener = tokio::net::TcpListener::bind(bind)
        .await
        .map_err(|err| AppError::io(format!("cannot bind {bind}: {err}")))?;
    let app = router(&state);
    tracing::info!(%bind, "http server listening");
    axum::serve(
        listener,
        app.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .with_graceful_shutdown(async move { state.shutdown.cancelled().await })
    .await
    .map_err(|err| AppError::io(format!("server error: {err}")))
}

/// Build the application router.
#[expect(
    clippy::too_many_lines,
    reason = "the route table is intentionally kept in one place"
)]
pub fn router(state: &AppState) -> Router {
    let api = Router::new()
        .route("/auth/login", post(auth::login))
        .route("/auth/logout", post(auth::logout))
        .route("/me", get(auth::me))
        .route("/me/password", post(users::change_password))
        .route("/users", get(users::list).post(users::create))
        .route(
            "/users/{user_id}",
            axum::routing::patch(users::update).delete(users::delete),
        )
        .route(
            "/transcode-profiles",
            get(profiles::list).post(profiles::create),
        )
        .route(
            "/transcode-profiles/{profile_id}",
            axum::routing::patch(profiles::update).delete(profiles::delete),
        )
        .route("/transcoder/hardware", get(hardware::status))
        .route("/transcoder/probe", post(hardware::probe))
        .route("/transcoder/settings", put(hardware::update_settings))
        .route("/projects", get(projects::list).post(projects::create))
        .route("/projects/import-preview", post(projects::import_preview))
        .route("/projects/storage-availability", get(storage::availability))
        .route(
            "/admin/storage",
            get(storage::get_settings).put(storage::put_settings),
        )
        .route("/admin/storage/test", post(storage::test_settings))
        .route(
            "/projects/{project_id}",
            get(projects::snapshot).delete(projects::delete),
        )
        .route(
            "/projects/{project_id}/cover",
            get(projects::cover).put(projects::set_cover),
        )
        .route("/projects/{project_id}/export.ass", get(projects::export))
        .route(
            "/projects/{project_id}/settings",
            axum::routing::patch(security::patch_settings),
        )
        .route(
            "/projects/{project_id}/storage",
            get(storage::get_project).put(storage::put_project),
        )
        .route(
            "/projects/{project_id}/watermark-token",
            post(security::issue_token),
        )
        .route(
            "/projects/{project_id}/watermark/decode",
            post(security::decode),
        )
        .route("/projects/{project_id}/audit", get(security::list_audit))
        .route(
            "/projects/{project_id}/audit.csv",
            get(security::audit_csv_export),
        )
        .route(
            "/projects/{project_id}/audit/purge",
            post(security::purge_audit),
        )
        .route("/projects/{project_id}/playback", post(security::playback))
        .route("/projects/{project_id}/attachments", get(attachments::list))
        .route(
            "/projects/{project_id}/attachments/{attachment_id}",
            get(attachments::content),
        )
        .route(
            "/projects/{project_id}/fonts",
            get(fonts::list).post(fonts::upload),
        )
        .route(
            "/projects/{project_id}/fonts/import-zip",
            post(fonts::import_zip),
        )
        .route(
            "/projects/{project_id}/fonts/{font_id}",
            get(fonts::content).delete(fonts::delete),
        )
        .route(
            "/projects/{project_id}/fonts/{font_id}/sfnt",
            get(fonts::sfnt),
        )
        .route("/projects/{project_id}/members", get(projects::members))
        .route("/projects/{project_id}/members", post(projects::add_member))
        .route(
            "/projects/{project_id}/members/{user_id}",
            axum::routing::patch(projects::patch_member).delete(projects::remove_member),
        )
        .route(
            "/projects/{project_id}/vertical-text",
            post(vertical_text::create),
        )
        .route(
            "/projects/{project_id}/vertical-text/preview",
            post(vertical_text::preview),
        )
        .route(
            "/projects/{project_id}/operations",
            get(operations::list).post(operations::apply),
        )
        .route(
            "/projects/{project_id}/operations/{operation_id}/payload",
            get(operations::payload),
        )
        .route(
            "/projects/{project_id}/operations/{operation_id}/revert",
            post(operations::revert),
        )
        .route(
            "/projects/{project_id}/snapshots",
            get(projects::snapshots).post(projects::create_snapshot),
        )
        .route(
            "/projects/{project_id}/snapshots/{snapshot_id}/restore",
            post(projects::restore_snapshot),
        )
        .route(
            "/projects/{project_id}/lines",
            get(lines::list).post(lines::create),
        )
        .route("/projects/{project_id}/lines/batch", post(lines::batch))
        .route(
            "/projects/{project_id}/lines/{line_id}",
            axum::routing::patch(lines::update).delete(lines::delete),
        )
        .route(
            "/projects/{project_id}/lines/{line_id}/duplicate-empty",
            post(lines::duplicate_empty),
        )
        .route(
            "/projects/{project_id}/speakers",
            get(speakers::list).post(speakers::create),
        )
        .route(
            "/projects/{project_id}/speakers/merge",
            post(speakers::merge),
        )
        .route(
            "/projects/{project_id}/speakers/{speaker_id}",
            axum::routing::patch(speakers::update).delete(speakers::delete),
        )
        .route(
            "/projects/{project_id}/styles",
            get(styles::list).put(styles::replace),
        )
        .route(
            "/projects/{project_id}/styles/defaults",
            axum::routing::patch(styles::defaults),
        )
        .route(
            "/projects/{project_id}/media",
            get(media::status)
                .post(media::upload)
                .layer(DefaultBodyLimit::max(
                    state.config.max_upload_bytes.saturating_add(1024 * 1024),
                )),
        )
        .route(
            "/projects/{project_id}/media/versions",
            get(media::versions),
        )
        .route(
            "/projects/{project_id}/media/versions/{asset_id}/activate",
            post(media::activate_version),
        )
        .route(
            "/projects/{project_id}/media/versions/{asset_id}",
            axum::routing::delete(media::delete_version),
        )
        .route("/projects/{project_id}/media/retry", post(media::retry))
        .route("/projects/{project_id}/media/cancel", post(media::cancel))
        .route(
            "/projects/{project_id}/media/{asset_id}/retranscode",
            post(media::retranscode),
        )
        .route(
            "/projects/{project_id}/media/uploads",
            post(uploads::initiate),
        )
        .route(
            "/projects/{project_id}/media/uploads/{upload_id}/sign",
            post(uploads::sign),
        )
        .route(
            "/projects/{project_id}/media/uploads/{upload_id}/complete",
            post(uploads::complete),
        )
        .route(
            "/projects/{project_id}/media/uploads/{upload_id}/abort",
            post(uploads::abort),
        )
        .route("/media/{asset_id}/hls/{*path}", get(media::hls))
        .route("/media/{asset_id}/frame", get(media::frame))
        .route("/media/{asset_id}/audio", get(media::audio))
        .route("/media/{asset_id}/audio-url", get(media::audio_url))
        .route(
            "/media/{asset_id}/spectrum/manifest.json",
            get(media::spectrum_manifest),
        )
        .route(
            "/media/{asset_id}/spectrum/{level}/{tile}",
            get(media::spectrum_tile),
        )
        .route("/media/{asset_id}/keyframes.json", get(media::keyframes))
        .fallback(not_found);

    let ws = Router::new().route("/ws/projects/{project_id}", get(ws::upgrade));

    let mut app = Router::new()
        .nest("/api", api)
        .merge(ws)
        .route("/health/live", get(health_live))
        .route("/health/ready", get(health_ready))
        .layer(middleware::from_fn_with_state(
            state.clone(),
            request_context,
        ))
        .layer(DefaultBodyLimit::max(
            state
                .config
                .max_font_zip_bytes
                .max(state.config.max_screenshot_bytes)
                .saturating_add(1024 * 1024),
        ))
        .layer(TraceLayer::new_for_http())
        .with_state(state.clone());

    let index = state.config.web_dir.join("index.html");
    if state.config.web_dir.is_dir() && index.is_file() {
        let static_files = tower::ServiceBuilder::new()
            .layer(middleware::from_fn(static_cache))
            .service(ServeDir::new(&state.config.web_dir).not_found_service(ServeFile::new(index)));
        app = app.fallback_service(static_files);
    }
    app
}

async fn static_cache(request: Request, next: Next) -> Response {
    let fingerprinted = request.uri().path().starts_with("/assets/");
    let mut response = next.run(request).await;
    if response.status().is_success() {
        response.headers_mut().insert(
            header::CACHE_CONTROL,
            if fingerprinted {
                HeaderValue::from_static("private, max-age=31536000, immutable")
            } else {
                HeaderValue::from_static("private, no-cache")
            },
        );
    }
    response
}

async fn request_context(
    State(state): State<AppState>,
    mut request: Request,
    next: Next,
) -> Response {
    let address = request
        .extensions()
        .get::<ConnectInfo<std::net::SocketAddr>>()
        .copied();
    let info = client_info(&state.config, request.headers(), address);
    request.extensions_mut().insert(info);
    let id = request
        .headers()
        .get("x-request-id")
        .and_then(|value| value.to_str().ok())
        .filter(|value| !value.is_empty() && value.len() <= 128)
        .map_or_else(|| uuid::Uuid::new_v4().to_string(), ToOwned::to_owned);
    let mut response = scope_request_id(id.clone(), next.run(request)).await;
    let headers = response.headers_mut();
    headers.insert(
        "x-request-id",
        HeaderValue::from_str(&id).unwrap_or_else(|_| HeaderValue::from_static("invalid")),
    );
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    headers.insert(header::X_FRAME_OPTIONS, HeaderValue::from_static("DENY"));
    headers.insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("no-referrer"),
    );
    let origins = {
        let public = state.storage.read().await;
        public.as_ref().map_or_else(Vec::new, |public| {
            if public.enabled {
                crate::storage::csp_origins(public)
            } else {
                Vec::new()
            }
        })
    };
    let mut extra = String::new();
    for origin in &origins {
        let _ = write!(extra, " {origin}");
    }
    let csp = format!(
        "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:{extra}; connect-src 'self' ws: wss:{extra}; worker-src 'self' blob:; font-src 'self' data:; frame-ancestors 'none'; base-uri 'self'; form-action 'self'"
    );
    headers.insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_str(&csp)
            .unwrap_or_else(|_| HeaderValue::from_static("default-src 'self'")),
    );
    response
}

async fn not_found() -> AppError {
    AppError::NotFound("endpoint".to_owned())
}

async fn health_live() -> impl IntoResponse {
    Json(json!({ "status": "ok" }))
}

async fn health_ready(State(state): State<AppState>) -> Response {
    let database = state.db.ping().await;
    let storage = state
        .config
        .data_dir
        .metadata()
        .is_ok_and(|meta| meta.is_dir());
    if database.is_ok() && storage {
        (StatusCode::OK, Json(json!({ "status": "ready" }))).into_response()
    } else {
        let error = database.err().map_or_else(
            || "data directory is not accessible".to_owned(),
            |err| err.to_string(),
        );
        (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({ "status": "unavailable", "error": error })),
        )
            .into_response()
    }
}

/// Guard that only allows safe methods without CSRF.
#[must_use]
pub fn is_safe_method(method: &Method) -> bool {
    matches!(*method, Method::GET | Method::HEAD | Method::OPTIONS)
}
