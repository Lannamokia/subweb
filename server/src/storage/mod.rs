//! Object storage settings, encryption, project backend selection and cleanup.

pub mod s3;

use std::collections::BTreeMap;
use std::time::{Duration, Instant};

use aes_gcm::Aes256Gcm;
use aes_gcm::aead::{Aead, KeyInit};
use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use serde::{Deserialize, Serialize};
use url::Url;

use crate::auth::now_ms;
use crate::config::AppConfig;
use crate::error::AppError;
use crate::state::AppState;

pub use s3::S3Client;

const KEY_ENABLED: &str = "storage.enabled";
const KEY_ENDPOINT: &str = "storage.endpoint";
const KEY_REGION: &str = "storage.region";
const KEY_BUCKET: &str = "storage.bucket";
const KEY_PATH_STYLE: &str = "storage.path_style";
const KEY_ACCESS_KEY: &str = "storage.access_key_id";
const KEY_SECRET: &str = "storage.secret";
const KEY_PREFIX: &str = "storage.prefix";
const KEY_PRIVATE: &str = "storage.private_bucket";
const KEY_CDN: &str = "storage.cdn_base_url";

/// Public object storage settings returned to administrators.
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
#[expect(
    clippy::struct_excessive_bools,
    reason = "the public S3 settings contract has independent boolean flags"
)]
pub struct StoragePublic {
    /// Allow projects to select object storage.
    pub enabled: bool,
    /// S3-compatible endpoint.
    pub endpoint: String,
    /// Region.
    pub region: String,
    /// Bucket.
    pub bucket: String,
    /// Path-style addressing.
    pub path_style: bool,
    /// Access key id (not secret).
    pub access_key_id: String,
    /// Whether a secret is stored.
    pub secret_set: bool,
    /// Object key prefix.
    pub prefix: String,
    /// Private bucket (playback uses signed URLs/CDN).
    pub private_bucket: bool,
    /// Optional CDN base URL.
    pub cdn_base_url: String,
}

impl StoragePublic {
    /// Whether storage is usable for new uploads.
    #[must_use]
    pub fn usable(&self) -> bool {
        self.enabled
            && !self.endpoint.trim().is_empty()
            && !self.bucket.trim().is_empty()
            && !self.access_key_id.trim().is_empty()
            && self.secret_set
    }
}

/// Fully resolved storage connection (secret included).
#[derive(Clone)]
pub struct StorageConfig {
    /// Public settings.
    pub public: StoragePublic,
    /// Secret access key.
    pub secret_access_key: String,
}

impl std::fmt::Debug for StorageConfig {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("StorageConfig")
            .field("public", &self.public)
            .field("secret_access_key", &"***")
            .finish()
    }
}

impl StorageConfig {
    /// Build a signed S3 client.
    ///
    /// # Errors
    ///
    /// Returns invalid for a malformed endpoint.
    pub fn client(
        &self,
        http: reqwest::Client,
        presign_ttl: Duration,
    ) -> Result<S3Client, AppError> {
        let endpoint = Url::parse(self.public.endpoint.trim())
            .map_err(|_| AppError::Invalid("对象存储 endpoint 不是合法 URL".to_owned()))?;
        Ok(S3Client::new(
            endpoint,
            if self.public.region.trim().is_empty() {
                "us-east-1"
            } else {
                self.public.region.trim()
            },
            self.public.bucket.trim(),
            self.public.path_style,
            self.public.access_key_id.trim(),
            &self.secret_access_key,
            http,
            presign_ttl,
        ))
    }

    /// Prefix for one project's media objects.
    #[must_use]
    pub fn project_prefix(&self, project_id: &str) -> String {
        join_key(&self.public.prefix, &format!("projects/{project_id}/"))
    }

    /// Prefix for one media asset's derived outputs.
    #[must_use]
    pub fn asset_prefix(&self, project_id: &str, asset_id: &str) -> String {
        join_key(
            &self.project_prefix(project_id),
            &format!("media/{asset_id}/"),
        )
    }
}

/// Save payload for administrator storage settings.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageInput {
    /// Allow object storage.
    pub enabled: bool,
    /// Endpoint.
    pub endpoint: String,
    /// Region.
    pub region: String,
    /// Bucket.
    pub bucket: String,
    /// Path style.
    pub path_style: bool,
    /// Access key.
    pub access_key_id: String,
    /// New secret; omitted/empty keeps the saved one.
    #[serde(default)]
    pub secret_access_key: Option<String>,
    /// Prefix.
    pub prefix: String,
    /// Private bucket.
    pub private_bucket: bool,
    /// CDN base URL.
    pub cdn_base_url: String,
}

/// Result of a storage connectivity test.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageTestResult {
    /// Whether the test passed.
    pub ok: bool,
    /// Human-readable result.
    pub message: String,
    /// Latency in milliseconds when measured.
    pub latency_ms: Option<u64>,
    /// Whether the bucket answered.
    pub bucket_reachable: Option<bool>,
}

fn setting_map(rows: &[sqlx::any::AnyRow]) -> Result<BTreeMap<String, String>, AppError> {
    let mut map = BTreeMap::new();
    for row in rows {
        let key = crate::service::text_field(row, "setting_key")?;
        let value = crate::service::text_field(row, "value")?;
        map.insert(key, value);
    }
    Ok(map)
}

async fn raw_settings(state: &AppState) -> Result<BTreeMap<String, String>, AppError> {
    let rows = crate::db_query!(
        "SELECT setting_key, value FROM app_settings WHERE setting_key LIKE 'storage.%'"
    )
    .fetch_all(&state.db.pool)
    .await?;
    setting_map(&rows)
}

fn bool_value(map: &BTreeMap<String, String>, key: &str, default: bool) -> bool {
    map.get(key).map_or(default, |value| {
        matches!(value.as_str(), "1" | "true" | "yes" | "on")
    })
}

fn public_from_map(map: &BTreeMap<String, String>) -> StoragePublic {
    StoragePublic {
        enabled: bool_value(map, KEY_ENABLED, false),
        endpoint: map.get(KEY_ENDPOINT).cloned().unwrap_or_default(),
        region: map.get(KEY_REGION).cloned().unwrap_or_default(),
        bucket: map.get(KEY_BUCKET).cloned().unwrap_or_default(),
        path_style: bool_value(map, KEY_PATH_STYLE, true),
        access_key_id: map.get(KEY_ACCESS_KEY).cloned().unwrap_or_default(),
        secret_set: map.get(KEY_SECRET).is_some_and(|value| !value.is_empty()),
        prefix: map.get(KEY_PREFIX).cloned().unwrap_or_default(),
        private_bucket: bool_value(map, KEY_PRIVATE, true),
        cdn_base_url: map.get(KEY_CDN).cloned().unwrap_or_default(),
    }
}

/// Load public settings (no secret) from the database.
///
/// # Errors
///
/// Returns an error when the query fails.
pub async fn load_public(state: &AppState) -> Result<StoragePublic, AppError> {
    Ok(public_from_map(&raw_settings(state).await?))
}

/// Build a full config with decrypted secret, if storage is enabled and configured.
///
/// # Errors
///
/// Returns invalid when the saved secret cannot be decrypted or storage is not configured.
pub async fn load_config(state: &AppState) -> Result<StorageConfig, AppError> {
    let map = raw_settings(state).await?;
    let public = public_from_map(&map);
    if !public.usable() {
        return Err(AppError::Conflict("对象存储未启用或配置不完整".to_owned()));
    }
    let encrypted = map
        .get(KEY_SECRET)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| AppError::Conflict("对象存储 secret 未设置".to_owned()))?;
    let secret_access_key = decrypt_secret(&state.config, encrypted)?;
    Ok(StorageConfig {
        public,
        secret_access_key,
    })
}

fn secret_cipher(config: &AppConfig) -> Result<Aes256Gcm, AppError> {
    use sha2::{Digest, Sha256};
    let key = Sha256::digest(format!("subweb-storage:{}", config.secret_key).as_bytes());
    Aes256Gcm::new_from_slice(&key)
        .map_err(|_| AppError::internal("cannot derive storage encryption key"))
}

fn encrypt_secret(config: &AppConfig, secret: &str) -> Result<String, AppError> {
    use argon2::password_hash::rand_core::{OsRng, RngCore};
    let cipher = secret_cipher(config)?;
    let mut nonce = [0_u8; 12];
    OsRng.fill_bytes(&mut nonce);
    let encrypted = cipher
        .encrypt((&nonce).into(), secret.as_bytes())
        .map_err(|_| AppError::internal("cannot encrypt storage secret"))?;
    let mut payload = nonce.to_vec();
    payload.extend_from_slice(&encrypted);
    Ok(STANDARD.encode(payload))
}

fn decrypt_secret(config: &AppConfig, encoded: &str) -> Result<String, AppError> {
    let payload = STANDARD
        .decode(encoded)
        .map_err(|_| AppError::Invalid("对象存储 secret 无法解码，请重新保存".to_owned()))?;
    if payload.len() < 13 {
        return Err(AppError::Invalid(
            "对象存储 secret 数据损坏，请重新保存".to_owned(),
        ));
    }
    let (nonce, ciphertext) = payload.split_at(12);
    let cipher = secret_cipher(config)?;
    let plaintext = cipher
        .decrypt(aes_gcm::Nonce::from_slice(nonce), ciphertext)
        .map_err(|_| {
            AppError::Invalid(
                "对象存储 secret 无法解密（SECRET_KEY 可能已更换），请重新保存".to_owned(),
            )
        })?;
    String::from_utf8(plaintext)
        .map_err(|_| AppError::Invalid("对象存储 secret 不是 UTF-8".to_owned()))
}

fn normalize_prefix(value: &str) -> Result<String, AppError> {
    let trimmed = value.trim().trim_matches('/');
    if trimmed.is_empty() {
        return Ok(String::new());
    }
    if !trimmed
        .chars()
        .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-' | '/'))
    {
        return Err(AppError::Invalid(
            "对象存储前缀只能包含字母、数字、点、横线、下划线和斜线".to_owned(),
        ));
    }
    if trimmed.split('/').any(|part| part == "..") {
        return Err(AppError::Invalid("对象存储前缀不能包含 ..".to_owned()));
    }
    Ok(format!("{trimmed}/"))
}

fn validate_public(public: &StoragePublic, secret_present: bool) -> Result<(), AppError> {
    let endpoint = Url::parse(public.endpoint.trim())
        .map_err(|_| AppError::Invalid("endpoint 必须是 http(s) URL".to_owned()))?;
    if !matches!(endpoint.scheme(), "http" | "https") {
        return Err(AppError::Invalid("endpoint 必须是 http(s) URL".to_owned()));
    }
    if endpoint.scheme() == "http" {
        let host = endpoint.host_str().unwrap_or_default();
        let loopback = matches!(host, "localhost" | "127.0.0.1" | "::1");
        if !loopback {
            return Err(AppError::Invalid(
                "生产对象存储必须使用 HTTPS（仅 localhost/127.0.0.1 允许 HTTP）".to_owned(),
            ));
        }
    }
    if public.bucket.trim().is_empty() || public.bucket.contains('/') {
        return Err(AppError::Invalid("bucket 不能为空且不能包含 /".to_owned()));
    }
    if public.bucket.len() > 255 {
        return Err(AppError::Invalid("bucket 名称过长".to_owned()));
    }
    if public.access_key_id.trim().is_empty() {
        return Err(AppError::Invalid("accessKeyId 不能为空".to_owned()));
    }
    if !secret_present {
        return Err(AppError::Invalid(
            "首次保存必须提供 secretAccessKey".to_owned(),
        ));
    }
    if !public.cdn_base_url.trim().is_empty() {
        let cdn = Url::parse(public.cdn_base_url.trim())
            .map_err(|_| AppError::Invalid("CDN base URL 不是合法 URL".to_owned()))?;
        if cdn.scheme() != "https"
            && !(cdn.scheme() == "http"
                && matches!(cdn.host_str(), Some("localhost" | "127.0.0.1" | "::1")))
        {
            return Err(AppError::Invalid(
                "CDN base URL 生产环境必须使用 HTTPS".to_owned(),
            ));
        }
    }
    Ok(())
}

/// Save administrator storage settings, encrypting the secret at rest.
///
/// # Errors
///
/// Returns validation or database errors.
pub async fn save_settings(
    state: &AppState,
    input: StorageInput,
) -> Result<StoragePublic, AppError> {
    let map = raw_settings(state).await?;
    let existing_secret = map.get(KEY_SECRET).cloned().unwrap_or_default();
    let provided = input
        .secret_access_key
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let secret_value = match provided {
        Some(secret) => encrypt_secret(&state.config, secret)?,
        None => existing_secret,
    };
    let mut public = StoragePublic {
        enabled: input.enabled,
        endpoint: input.endpoint.trim().to_owned(),
        region: input.region.trim().to_owned(),
        bucket: input.bucket.trim().to_owned(),
        path_style: input.path_style,
        access_key_id: input.access_key_id.trim().to_owned(),
        secret_set: !secret_value.is_empty(),
        prefix: normalize_prefix(&input.prefix)?,
        private_bucket: input.private_bucket,
        cdn_base_url: input.cdn_base_url.trim().to_owned(),
    };
    if public.enabled || !public.endpoint.is_empty() || !public.bucket.is_empty() {
        validate_public(&public, !secret_value.is_empty())?;
    }
    if public.region.is_empty() {
        "us-east-1".clone_into(&mut public.region);
    }
    let now = now_ms();
    let mut tx = state.db.begin_write().await?;
    for (key, value) in [
        (
            KEY_ENABLED,
            if public.enabled { "1" } else { "0" }.to_owned(),
        ),
        (KEY_ENDPOINT, public.endpoint.clone()),
        (KEY_REGION, public.region.clone()),
        (KEY_BUCKET, public.bucket.clone()),
        (
            KEY_PATH_STYLE,
            if public.path_style { "1" } else { "0" }.to_owned(),
        ),
        (KEY_ACCESS_KEY, public.access_key_id.clone()),
        (KEY_SECRET, secret_value),
        (KEY_PREFIX, public.prefix.clone()),
        (
            KEY_PRIVATE,
            if public.private_bucket { "1" } else { "0" }.to_owned(),
        ),
        (KEY_CDN, public.cdn_base_url.clone()),
    ] {
        crate::db_query!("DELETE FROM app_settings WHERE setting_key = ?")
            .bind(key)
            .execute(&mut *tx)
            .await?;
        crate::db_query!(
            "INSERT INTO app_settings (setting_key, value, updated_at) VALUES (?, ?, ?)",
        )
        .bind(key)
        .bind(value)
        .bind(now)
        .execute(&mut *tx)
        .await?;
    }
    tx.commit().await?;
    *state.storage.write().await = Some(public.clone());
    Ok(public)
}

/// Test connectivity with saved credentials.
///
/// # Errors
///
/// Returns invalid when storage is not configured.
pub async fn test_connection(state: &AppState) -> Result<StorageTestResult, AppError> {
    let config = load_config(state).await?;
    let client = config.client(
        state.http.clone(),
        Duration::from_secs(state.config.s3_request_timeout_secs),
    )?;
    let started = Instant::now();
    match client.head_bucket().await {
        Ok(()) => Ok(StorageTestResult {
            ok: true,
            message: format!("已连接 bucket「{}」，凭据有效", config.public.bucket),
            latency_ms: Some(u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX)),
            bucket_reachable: Some(true),
        }),
        Err(error) => Ok(StorageTestResult {
            ok: false,
            message: error.to_string(),
            latency_ms: Some(u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX)),
            bucket_reachable: Some(false),
        }),
    }
}

/// Join an object key prefix and a relative path.
#[must_use]
pub fn join_key(prefix: &str, relative: &str) -> String {
    let prefix = prefix.trim_matches('/');
    let relative = relative.trim_start_matches('/');
    if prefix.is_empty() {
        relative.to_owned()
    } else {
        format!("{prefix}/{relative}")
    }
}

/// Read one project's storage backend.
///
/// # Errors
///
/// Returns an error when the query fails.
pub async fn project_backend(state: &AppState, project_id: &str) -> Result<String, AppError> {
    let value: Option<String> =
        crate::db_query_scalar!("SELECT storage_backend FROM projects WHERE id = ?")
            .bind(project_id)
            .fetch_optional(&state.db.pool)
            .await?;
    Ok(value.unwrap_or_else(|| "local".to_owned()))
}

/// Project storage selection response.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectStorageInfo {
    /// `local` or `object`.
    pub backend: String,
    /// Global storage availability.
    pub object_storage_allowed: bool,
    /// Existing media count.
    pub existing_media_count: i64,
}

/// Read project storage information.
///
/// # Errors
///
/// Returns not-found for unknown projects and database errors.
pub async fn project_info(
    state: &AppState,
    project_id: &str,
) -> Result<ProjectStorageInfo, AppError> {
    let backend = crate::db_query_scalar!("SELECT storage_backend FROM projects WHERE id = ?")
        .bind(project_id)
        .fetch_optional(&state.db.pool)
        .await?
        .ok_or_else(|| AppError::NotFound("project".to_owned()))?;
    let count: i64 =
        crate::db_query_scalar!("SELECT COUNT(*) FROM media_assets WHERE project_id = ?",)
            .bind(project_id)
            .fetch_one(&state.db.pool)
            .await?;
    let public = load_public(state).await?;
    Ok(ProjectStorageInfo {
        backend,
        object_storage_allowed: public.usable(),
        existing_media_count: count,
    })
}

/// Change one project's backend. Only new media use the new backend.
///
/// # Errors
///
/// Returns invalid/conflict for unknown backends or disabled object storage.
pub async fn set_project_backend(
    state: &AppState,
    project_id: &str,
    backend: &str,
) -> Result<ProjectStorageInfo, AppError> {
    if !matches!(backend, "local" | "object") {
        return Err(AppError::Invalid(
            "backend must be local or object".to_owned(),
        ));
    }
    if backend == "object" {
        let public = load_public(state).await?;
        if !public.usable() {
            return Err(AppError::Conflict("对象存储未启用或配置不完整".to_owned()));
        }
    }
    let updated = crate::db_query!("UPDATE projects SET storage_backend = ? WHERE id = ?")
        .bind(backend)
        .bind(project_id)
        .execute(&state.db.pool)
        .await?;
    if updated.rows_affected() == 0 {
        return Err(AppError::NotFound("project".to_owned()));
    }
    project_info(state, project_id).await
}

/// CSP origins for configured endpoint and CDN.
#[must_use]
pub fn csp_origins(public: &StoragePublic) -> Vec<String> {
    let mut origins = Vec::new();
    for value in [&public.endpoint, &public.cdn_base_url] {
        if value.trim().is_empty() {
            continue;
        }
        if let Ok(url) = Url::parse(value.trim()) {
            let origin = url.origin().ascii_serialization();
            if origin != "null" && !origins.contains(&origin) {
                origins.push(origin);
            }
        }
    }
    origins
}

/// Delete all object data for one project (best effort caller).
///
/// # Errors
///
/// Returns storage errors; callers should log and continue project deletion.
pub async fn delete_project_objects(state: &AppState, project_id: &str) -> Result<usize, AppError> {
    let config = load_config(state).await?;
    let client = config.client(
        state.http.clone(),
        Duration::from_secs(state.config.s3_request_timeout_secs),
    )?;
    client
        .delete_prefix(&config.project_prefix(project_id))
        .await
}
