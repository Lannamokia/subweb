//! Process configuration loaded from environment variables.

use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::str::FromStr;

use crate::error::AppError;

/// Process role selected by `APP_ROLE`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AppRole {
    /// Serve HTTP and run one media worker.
    All,
    /// Serve HTTP only.
    Web,
    /// Process media jobs only.
    Worker,
    /// Run migrations and exit.
    Migrate,
}

impl FromStr for AppRole {
    type Err = AppError;

    fn from_str(value: &str) -> Result<Self, Self::Err> {
        match value.trim().to_ascii_lowercase().as_str() {
            "all" | "" => Ok(Self::All),
            "web" => Ok(Self::Web),
            "worker" => Ok(Self::Worker),
            "migrate" => Ok(Self::Migrate),
            other => Err(AppError::config(format!(
                "invalid APP_ROLE {other:?}; expected all|web|worker|migrate"
            ))),
        }
    }
}

/// Encoder backend requested for media transcoding.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TranscoderBackend {
    /// Probe hardware encoders and fall back to CPU.
    Auto,
    /// NVIDIA NVENC.
    Nvenc,
    /// Intel Quick Sync.
    Qsv,
    /// VAAPI.
    Vaapi,
    /// Software x264.
    Cpu,
}

impl FromStr for TranscoderBackend {
    type Err = AppError;

    fn from_str(value: &str) -> Result<Self, Self::Err> {
        match value.trim().to_ascii_lowercase().as_str() {
            "auto" | "" => Ok(Self::Auto),
            "nvenc" => Ok(Self::Nvenc),
            "qsv" => Ok(Self::Qsv),
            "vaapi" => Ok(Self::Vaapi),
            "cpu" => Ok(Self::Cpu),
            other => Err(AppError::config(format!(
                "invalid TRANSCODER_BACKEND {other:?}"
            ))),
        }
    }
}

impl TranscoderBackend {
    /// Stable identifier exposed by the API.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Auto => "auto",
            Self::Nvenc => "nvenc",
            Self::Qsv => "qsv",
            Self::Vaapi => "vaapi",
            Self::Cpu => "cpu",
        }
    }
}

/// Immutable runtime configuration.
#[derive(Debug, Clone)]
pub struct AppConfig {
    /// Listen address.
    pub bind: SocketAddr,
    /// Persistent data directory.
    pub data_dir: PathBuf,
    /// `SQLx` connection string.
    pub database_url: String,
    /// Process role.
    pub role: AppRole,
    /// Session lifetime in seconds.
    pub session_ttl_secs: i64,
    /// Set the `Secure` attribute on cookies.
    pub cookie_secure: bool,
    /// Additional accepted WebSocket origins.
    pub allowed_origins: Vec<String>,
    /// Maximum upload size in bytes.
    pub max_upload_bytes: usize,
    /// Maximum number of subtitle lines per project.
    pub max_lines: usize,
    /// Maximum speaker name length.
    pub max_speaker_name: usize,
    /// Maximum bytes per uploaded project font.
    pub max_font_bytes: usize,
    /// Maximum number of custom fonts per project.
    pub max_project_fonts: usize,
    /// Maximum total bytes of custom fonts per project.
    pub max_project_font_bytes: usize,
    /// Maximum ZIP upload bytes for project font import.
    pub max_font_zip_bytes: usize,
    /// Maximum entries in a font ZIP.
    pub max_font_zip_entries: usize,
    /// Maximum total uncompressed bytes in a font ZIP.
    pub max_font_zip_uncompressed_bytes: usize,
    /// S3 request timeout seconds.
    pub s3_request_timeout_secs: u64,
    /// Presigned URL lifetime seconds.
    pub s3_presign_ttl_secs: i64,
    /// Multipart part size bytes.
    pub multipart_part_size: usize,
    /// Incomplete direct-upload lifetime seconds.
    pub multipart_upload_ttl_secs: i64,
    /// Watermark token lifetime in seconds.
    pub watermark_token_ttl_secs: i64,
    /// Maximum screenshot upload bytes.
    pub max_screenshot_bytes: usize,
    /// Maximum screenshot pixels.
    pub max_screenshot_pixels: usize,
    /// Screenshot decode timeout in seconds.
    pub screenshot_decode_timeout_secs: u64,
    /// Audit retention in days.
    pub audit_retention_days: i64,
    /// Worker concurrency.
    pub worker_concurrency: usize,
    /// Requested transcoder backend.
    pub transcoder_backend: TranscoderBackend,
    /// Default QSV low-power policy when a profile uses `auto`.
    pub qsv_low_power: crate::models::QsvLowPower,
    /// `FFmpeg` executable.
    pub ffmpeg_path: String,
    /// ffprobe executable.
    pub ffprobe_path: String,
    /// HLS segment duration in seconds.
    pub hls_segment_secs: u32,
    /// Per-command media timeout in seconds.
    pub media_timeout_secs: u64,
    /// Bootstrap administrator username.
    pub admin_username: String,
    /// Bootstrap administrator password. When absent a random password is written to disk.
    pub admin_password: Option<String>,
    /// Optional secret used to salt session token hashes.
    pub secret_key: String,
    /// Number of reverse proxies trusted for client IP extraction.
    pub trusted_proxy_hops: usize,
    /// Optional directory with built frontend assets.
    pub web_dir: PathBuf,
    /// Include a demo project on first start (used by tests).
    pub seed_demo: bool,
}

fn env_usize(key: &str, default: usize) -> Result<usize, AppError> {
    match std::env::var(key) {
        Ok(value) if !value.trim().is_empty() => value
            .trim()
            .parse()
            .map_err(|_| AppError::config(format!("{key} must be a positive integer"))),
        _ => Ok(default),
    }
}

fn env_i64(key: &str, default: i64) -> Result<i64, AppError> {
    match std::env::var(key) {
        Ok(value) if !value.trim().is_empty() => value
            .trim()
            .parse()
            .map_err(|_| AppError::config(format!("{key} must be an integer"))),
        _ => Ok(default),
    }
}

fn env_bool(key: &str, default: bool) -> bool {
    match std::env::var(key) {
        Ok(value) => matches!(
            value.trim().to_ascii_lowercase().as_str(),
            "1" | "true" | "yes" | "on"
        ),
        Err(_) => default,
    }
}

impl AppConfig {
    /// Load configuration from the process environment.
    ///
    /// # Errors
    ///
    /// Returns an error when a variable has an invalid value.
    pub fn from_env() -> Result<Self, AppError> {
        let data_dir =
            PathBuf::from(std::env::var("DATA_DIR").unwrap_or_else(|_| "data".to_string()));
        let bind = std::env::var("BIND_ADDR")
            .unwrap_or_else(|_| {
                let port = std::env::var("PORT").unwrap_or_else(|_| "8080".to_string());
                format!("0.0.0.0:{port}")
            })
            .parse()
            .map_err(|_| AppError::config("BIND_ADDR/PORT is invalid"))?;
        let default_db = format!("sqlite://{}/app.db", data_dir.display());
        let database_url = std::env::var("DATABASE_URL").unwrap_or(default_db);
        let role =
            AppRole::from_str(&std::env::var("APP_ROLE").unwrap_or_else(|_| "all".to_string()))?;
        let transcoder_backend = TranscoderBackend::from_str(
            &std::env::var("TRANSCODER_BACKEND").unwrap_or_else(|_| "auto".to_string()),
        )?;
        let qsv_low_power = crate::models::QsvLowPower::parse(
            &std::env::var("QSV_LOW_POWER").unwrap_or_else(|_| "auto".to_string()),
        )
        .map_err(AppError::config)?;
        let allowed_origins = std::env::var("ALLOWED_ORIGINS")
            .unwrap_or_default()
            .split(',')
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(ToOwned::to_owned)
            .collect();
        let mut secret_key = std::env::var("SECRET_KEY").unwrap_or_default();
        if secret_key.trim().is_empty() {
            secret_key = format!(
                "{}{}",
                uuid::Uuid::new_v4().simple(),
                uuid::Uuid::new_v4().simple()
            );
            tracing::warn!(
                "SECRET_KEY is not set; generated an ephemeral secret (sessions will not survive restart)"
            );
        }
        let admin_password = std::env::var("ADMIN_PASSWORD")
            .ok()
            .filter(|value| !value.is_empty());
        let web_dir =
            PathBuf::from(std::env::var("WEB_DIR").unwrap_or_else(|_| "dist".to_string()));
        Ok(Self {
            bind,
            data_dir,
            database_url,
            role,
            session_ttl_secs: env_i64("SESSION_TTL_SECS", 7 * 24 * 3600)?,
            cookie_secure: env_bool("COOKIE_SECURE", false),
            allowed_origins,
            max_upload_bytes: env_usize("MAX_UPLOAD_BYTES", 64 * 1024 * 1024 * 1024)?,
            max_lines: env_usize("MAX_LINES", 50_000)?,
            max_speaker_name: env_usize("MAX_SPEAKER_NAME", 100)?,
            max_font_bytes: env_usize("MAX_FONT_BYTES", 20 * 1024 * 1024)?,
            max_project_fonts: env_usize("MAX_PROJECT_FONTS", 50)?,
            max_project_font_bytes: env_usize("MAX_PROJECT_FONT_BYTES", 100 * 1024 * 1024)?,
            max_font_zip_bytes: env_usize("MAX_FONT_ZIP_BYTES", 128 * 1024 * 1024)?,
            max_font_zip_entries: env_usize("MAX_FONT_ZIP_ENTRIES", 1000)?,
            max_font_zip_uncompressed_bytes: env_usize(
                "MAX_FONT_ZIP_UNCOMPRESSED_BYTES",
                512 * 1024 * 1024,
            )?,
            s3_request_timeout_secs: u64::try_from(env_i64("S3_REQUEST_TIMEOUT_SECS", 30)?)
                .map_err(|_| AppError::config("S3_REQUEST_TIMEOUT_SECS must be positive"))?
                .max(1),
            s3_presign_ttl_secs: env_i64("S3_PRESIGN_TTL_SECS", 900)?.clamp(30, 3600),
            multipart_part_size: env_usize("MULTIPART_PART_SIZE", 8 * 1024 * 1024)?
                .max(5 * 1024 * 1024),
            multipart_upload_ttl_secs: env_i64("MULTIPART_UPLOAD_TTL_SECS", 86_400)?.max(600),
            watermark_token_ttl_secs: env_i64("WATERMARK_TOKEN_TTL_SECS", 86_400)?.max(300),
            max_screenshot_bytes: env_usize("MAX_SCREENSHOT_BYTES", 25 * 1024 * 1024)?,
            max_screenshot_pixels: env_usize("MAX_SCREENSHOT_PIXELS", 40_000_000)?,
            screenshot_decode_timeout_secs: u64::try_from(env_i64(
                "SCREENSHOT_DECODE_TIMEOUT_SECS",
                10,
            )?)
            .map_err(|_| AppError::config("SCREENSHOT_DECODE_TIMEOUT_SECS must be positive"))?
            .max(1),
            audit_retention_days: env_i64("AUDIT_RETENTION_DAYS", 90)?.max(1),
            worker_concurrency: env_usize("WORKER_CONCURRENCY", 1)?.max(1),
            transcoder_backend,
            qsv_low_power,
            ffmpeg_path: std::env::var("FFMPEG_PATH").unwrap_or_else(|_| "ffmpeg".to_string()),
            ffprobe_path: std::env::var("FFPROBE_PATH").unwrap_or_else(|_| "ffprobe".to_string()),
            hls_segment_secs: u32::try_from(env_i64("HLS_SEGMENT_SECS", 3)?)
                .map_err(|_| AppError::config("HLS_SEGMENT_SECS must be positive"))?
                .clamp(2, 10),
            media_timeout_secs: u64::try_from(env_i64("MEDIA_TIMEOUT_SECS", 7200)?)
                .map_err(|_| AppError::config("MEDIA_TIMEOUT_SECS must be positive"))?,
            admin_username: std::env::var("ADMIN_USERNAME").unwrap_or_else(|_| "admin".to_string()),
            admin_password,
            secret_key,
            trusted_proxy_hops: env_usize("TRUSTED_PROXY_HOPS", 0)?,
            web_dir,
            seed_demo: env_bool("SEED_DEMO", false),
        })
    }

    /// Directory for all media assets.
    #[must_use]
    pub fn media_dir(&self) -> PathBuf {
        self.data_dir.join("media")
    }

    /// Directory for uploads, temporary files and imports.
    #[must_use]
    pub fn tmp_dir(&self) -> PathBuf {
        self.data_dir.join("tmp")
    }

    /// Directory for generated media artefacts of one asset.
    #[must_use]
    pub fn asset_dir(&self, asset_id: &str) -> PathBuf {
        self.media_dir().join(asset_id)
    }

    /// Root directory for project-isolated custom fonts.
    #[must_use]
    pub fn fonts_dir(&self) -> PathBuf {
        self.data_dir.join("fonts")
    }

    /// Project-isolated custom font directory.
    #[must_use]
    pub fn project_fonts_dir(&self, project_id: &str) -> PathBuf {
        self.fonts_dir().join(project_id)
    }

    /// Create required data directories.
    ///
    /// # Errors
    ///
    /// Returns an error if a directory cannot be created.
    pub fn ensure_directories(&self) -> Result<(), AppError> {
        for dir in [
            self.data_dir.clone(),
            self.media_dir(),
            self.tmp_dir(),
            self.fonts_dir(),
        ] {
            std::fs::create_dir_all(&dir)
                .map_err(|err| AppError::io(format!("cannot create {}: {err}", dir.display())))?;
        }
        if let Some(parent) =
            sqlite_file_path(&self.database_url).and_then(|p| p.parent().map(Path::to_path_buf))
        {
            std::fs::create_dir_all(&parent).map_err(|err| {
                AppError::io(format!("cannot create {}: {err}", parent.display()))
            })?;
        }
        Ok(())
    }

    /// Whether the process should serve HTTP.
    #[must_use]
    pub const fn serves_http(&self) -> bool {
        matches!(self.role, AppRole::All | AppRole::Web)
    }

    /// Whether the process should process jobs.
    #[must_use]
    pub const fn runs_worker(&self) -> bool {
        matches!(self.role, AppRole::All | AppRole::Worker)
    }
}

/// Extract a SQLite file path from a `sqlite://` URL, if applicable.
#[must_use]
pub fn sqlite_file_path(url: &str) -> Option<PathBuf> {
    let rest = url.strip_prefix("sqlite:")?;
    let rest = rest.split('?').next().unwrap_or(rest);
    let rest = rest.strip_prefix("//").unwrap_or(rest);
    // SQLx accepts both sqlite:///abs/path (three slashes) and
    // sqlite:////abs/path (four slashes for a leading slash in the data dir).
    let path = if rest.starts_with("//") {
        &rest[1..]
    } else {
        rest
    };
    if path.is_empty() || path == ":memory:" {
        None
    } else {
        Some(PathBuf::from(path))
    }
}

#[cfg(test)]
mod tests {
    use super::sqlite_file_path;

    #[test]
    fn parses_sqlite_urls() {
        assert_eq!(
            sqlite_file_path("sqlite:////data/app.db"),
            Some(std::path::PathBuf::from("/data/app.db"))
        );
        assert_eq!(
            sqlite_file_path("sqlite:///tmp/app.db"),
            Some(std::path::PathBuf::from("/tmp/app.db"))
        );
        assert_eq!(
            sqlite_file_path("sqlite://data/app.db?mode=rwc"),
            Some(std::path::PathBuf::from("data/app.db"))
        );
        assert_eq!(sqlite_file_path("sqlite::memory:"), None);
        assert_eq!(sqlite_file_path("postgres://localhost/db"), None);
    }
}
