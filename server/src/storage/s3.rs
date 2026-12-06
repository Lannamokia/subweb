//! Minimal S3-compatible client with AWS Signature V4 and presigned URLs.
//!
//! Only the operations needed by Subweb are implemented: bucket/object
//! HEAD/GET/PUT/DELETE, listing for prefix cleanup, and multipart create/
//! complete/abort. Presigned PUT URLs are used by the browser direct uploader;
//! presigned GET URLs keep playback bytes off the Rust server.

use std::fmt::Write as _;
use std::path::Path;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use futures_util::StreamExt;
use hmac::{Hmac, Mac};
use reqwest::Method;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use tokio::io::AsyncWriteExt;
use url::Url;

use crate::error::AppError;

type HmacSha256 = Hmac<Sha256>;

/// Fully resolved object storage connection settings (secret included).
#[derive(Clone)]
pub struct S3Client {
    endpoint: Url,
    region: String,
    bucket: String,
    path_style: bool,
    access_key: String,
    secret_key: String,
    http: reqwest::Client,
    presign_ttl: Duration,
}

impl std::fmt::Debug for S3Client {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("S3Client")
            .field("endpoint", &self.endpoint)
            .field("region", &self.region)
            .field("bucket", &self.bucket)
            .field("path_style", &self.path_style)
            .field("access_key", &"***")
            .field("secret_key", &"***")
            .field("http", &"reqwest::Client")
            .field("presign_ttl", &self.presign_ttl)
            .finish()
    }
}

fn hmac(key: &[u8], data: &[u8]) -> Vec<u8> {
    let mut mac = HmacSha256::new_from_slice(key).expect("HMAC accepts arbitrary key length");
    mac.update(data);
    mac.finalize().into_bytes().to_vec()
}

fn hex_sha256(data: &[u8]) -> String {
    hex::encode(Sha256::digest(data))
}

fn uri_encode(value: &str, encode_slash: bool) -> String {
    let mut output = String::with_capacity(value.len());
    for byte in value.bytes() {
        let unreserved = byte.is_ascii_alphanumeric()
            || matches!(byte, b'-' | b'_' | b'.' | b'~')
            || (!encode_slash && byte == b'/');
        if unreserved {
            output.push(char::from(byte));
        } else {
            let _ = write!(output, "%{byte:02X}");
        }
    }
    output
}

fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let year = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = mp + if mp < 10 { 3 } else { -9 };
    let year = year + i64::from(month <= 2);
    (
        year,
        u32::try_from(month).unwrap_or(1),
        u32::try_from(day).unwrap_or(1),
    )
}

fn amz_now() -> (String, String) {
    let seconds = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    #[expect(
        clippy::cast_possible_wrap,
        reason = "timestamps fit in i64 for the supported deployment horizon"
    )]
    let seconds = seconds as i64;
    let days = seconds.div_euclid(86_400);
    let remainder = seconds.rem_euclid(86_400);
    let (year, month, day) = civil_from_days(days);
    let hour = remainder / 3_600;
    let minute = remainder % 3_600 / 60;
    let second = remainder % 60;
    let date = format!("{year:04}{month:02}{day:02}");
    let timestamp = format!("{date}T{hour:02}{minute:02}{second:02}Z");
    (date, timestamp)
}

fn scope(date: &str, region: &str) -> String {
    format!("{date}/{region}/s3/aws4_request")
}

fn signing_key(secret: &str, date: &str, region: &str) -> Vec<u8> {
    let k_date = hmac(format!("AWS4{secret}").as_bytes(), date.as_bytes());
    let k_region = hmac(&k_date, region.as_bytes());
    let k_service = hmac(&k_region, b"s3");
    hmac(&k_service, b"aws4_request")
}

impl S3Client {
    /// Build a client from validated settings.
    #[must_use]
    #[expect(
        clippy::too_many_arguments,
        reason = "S3 connection parameters are grouped into one validated client"
    )]
    pub fn new(
        endpoint: Url,
        region: &str,
        bucket: &str,
        path_style: bool,
        access_key: &str,
        secret_key: &str,
        http: reqwest::Client,
        presign_ttl: Duration,
    ) -> Self {
        Self {
            endpoint,
            region: region.to_owned(),
            bucket: bucket.to_owned(),
            path_style,
            access_key: access_key.to_owned(),
            secret_key: secret_key.to_owned(),
            http,
            presign_ttl,
        }
    }

    fn bucket_path(&self) -> String {
        let base = self.endpoint.path().trim_end_matches('/');
        if self.path_style {
            format!("{base}/{}", uri_encode(&self.bucket, false))
        } else {
            format!("{base}/")
        }
    }

    fn object_path(&self, key: &str) -> String {
        let base = self.endpoint.path().trim_end_matches('/');
        let encoded = key
            .split('/')
            .map(|part| uri_encode(part, false))
            .collect::<Vec<_>>()
            .join("/");
        if self.path_style {
            format!("{base}/{}/{}", uri_encode(&self.bucket, false), encoded)
        } else {
            format!("{base}/{encoded}")
        }
    }

    fn host(&self) -> String {
        let host = self.endpoint.host_str().unwrap_or_default();
        self.endpoint
            .port()
            .map_or_else(|| host.to_owned(), |port| format!("{host}:{port}"))
    }

    fn authority_host(&self) -> String {
        if self.path_style {
            self.host()
        } else {
            let port = self
                .endpoint
                .port()
                .map_or_else(String::new, |port| format!(":{port}"));
            format!("{}.{}{}", self.bucket, self.host(), port)
        }
    }

    fn base_url(&self, path: &str) -> Url {
        let scheme = self.endpoint.scheme();
        let host = self.authority_host();
        Url::parse(&format!("{scheme}://{host}{path}")).unwrap_or_else(|_| self.endpoint.clone())
    }

    /// URL of the bucket itself.
    #[must_use]
    pub fn bucket_url(&self) -> Url {
        self.base_url(&self.bucket_path())
    }

    /// URL of one object, without query.
    #[must_use]
    pub fn object_url(&self, key: &str) -> Url {
        self.base_url(&self.object_path(key))
    }

    fn canonical_query(params: &[(String, String)]) -> String {
        let mut encoded = params
            .iter()
            .map(|(key, value)| (uri_encode(key, true), uri_encode(value, true)))
            .collect::<Vec<_>>();
        encoded.sort();
        encoded
            .into_iter()
            .map(|(key, value)| format!("{key}={value}"))
            .collect::<Vec<_>>()
            .join("&")
    }

    fn canonical_request(
        method: &str,
        path: &str,
        query: &str,
        payload_hash: &str,
        host: &str,
    ) -> String {
        let canonical_headers = format!("host:{host}\n");
        let signed_headers = "host";
        format!(
            "{method}\n{}\n{query}\n{canonical_headers}\n{signed_headers}\n{payload_hash}",
            if path.is_empty() { "/" } else { path }
        )
    }

    #[expect(
        clippy::too_many_arguments,
        reason = "SigV4 signing needs method, path, query, payload, host and timestamp"
    )]
    fn authorization(
        &self,
        method: &str,
        path: &str,
        query: &str,
        payload_hash: &str,
        host: &str,
        date: &str,
        timestamp: &str,
    ) -> String {
        let scope = scope(date, &self.region);
        let canonical = Self::canonical_request(method, path, query, payload_hash, host);
        let to_sign = format!(
            "AWS4-HMAC-SHA256\n{timestamp}\n{scope}\n{}",
            hex_sha256(canonical.as_bytes())
        );
        let signature = hex::encode(hmac(
            &signing_key(&self.secret_key, date, &self.region),
            to_sign.as_bytes(),
        ));
        format!(
            "AWS4-HMAC-SHA256 Credential={}/{scope}, SignedHeaders=host, Signature={signature}",
            self.access_key
        )
    }

    async fn request(
        &self,
        method: Method,
        key: Option<&str>,
        params: Vec<(String, String)>,
        body: Option<Vec<u8>>,
        content_type: Option<&str>,
    ) -> Result<reqwest::Response, AppError> {
        let path = key.map_or_else(|| self.bucket_path(), |key| self.object_path(key));
        let query = Self::canonical_query(&params);
        let host = self.authority_host();
        let payload = body.clone().unwrap_or_default();
        let payload_hash = hex_sha256(&payload);
        let (date, timestamp) = amz_now();
        let authorization = self.authorization(
            method.as_str(),
            &path,
            &query,
            &payload_hash,
            &host,
            &date,
            &timestamp,
        );
        let mut url = self.base_url(&path);
        if !params.is_empty() {
            url.set_query(Some(&query));
        }
        let mut request = self
            .http
            .request(method, url)
            .header("x-amz-date", &timestamp)
            .header("x-amz-content-sha256", &payload_hash)
            .header("authorization", authorization);
        if let Some(content_type) = content_type {
            request = request.header("content-type", content_type);
        }
        if let Some(body) = body {
            request = request.body(body);
        }
        let response = request
            .send()
            .await
            .map_err(|err| AppError::Media(format!("对象存储请求失败：{err}")))?;
        Ok(response)
    }

    async fn ensure_success(response: reqwest::Response) -> Result<reqwest::Response, AppError> {
        let status = response.status();
        if status.is_success() {
            return Ok(response);
        }
        let text = response.text().await.unwrap_or_default();
        let detail = text.chars().take(300).collect::<String>();
        Err(AppError::Media(format!(
            "对象存储返回 HTTP {status}：{}",
            detail.trim()
        )))
    }

    /// HEAD bucket for connectivity/auth testing.
    ///
    /// # Errors
    ///
    /// Returns an error for network, auth or permission failures.
    pub async fn head_bucket(&self) -> Result<(), AppError> {
        let response = self
            .request(Method::HEAD, None, Vec::new(), None, None)
            .await?;
        Self::ensure_success(response).await.map(|_| ())
    }

    /// Presign a GET request for one object.
    #[must_use]
    pub fn presign_get(&self, key: &str) -> (String, i64) {
        self.presign(&Method::GET, key, Vec::new())
    }

    /// Presign a PUT request for one multipart part.
    #[must_use]
    pub fn presign_upload_part(
        &self,
        key: &str,
        upload_id: &str,
        part_number: u32,
    ) -> (String, i64) {
        self.presign(
            &Method::PUT,
            key,
            vec![
                ("partNumber".to_owned(), part_number.to_string()),
                ("uploadId".to_owned(), upload_id.to_owned()),
            ],
        )
    }

    fn presign(
        &self,
        method: &Method,
        key: &str,
        mut params: Vec<(String, String)>,
    ) -> (String, i64) {
        let (date, timestamp) = amz_now();
        let scope = scope(&date, &self.region);
        let expires = i64::try_from(self.presign_ttl.as_secs()).unwrap_or(900);
        params.extend([
            ("X-Amz-Algorithm".to_owned(), "AWS4-HMAC-SHA256".to_owned()),
            (
                "X-Amz-Credential".to_owned(),
                format!("{}/{scope}", self.access_key),
            ),
            ("X-Amz-Date".to_owned(), timestamp.clone()),
            ("X-Amz-Expires".to_owned(), expires.to_string()),
            ("X-Amz-SignedHeaders".to_owned(), "host".to_owned()),
        ]);
        let query = Self::canonical_query(&params);
        let path = self.object_path(key);
        let host = self.authority_host();
        let canonical =
            Self::canonical_request(method.as_str(), &path, &query, "UNSIGNED-PAYLOAD", &host);
        let to_sign = format!(
            "AWS4-HMAC-SHA256\n{timestamp}\n{scope}\n{}",
            hex_sha256(canonical.as_bytes())
        );
        let signature = hex::encode(hmac(
            &signing_key(&self.secret_key, &date, &self.region),
            to_sign.as_bytes(),
        ));
        let mut url = self.object_url(key);
        url.set_query(Some(&format!("{query}&X-Amz-Signature={signature}")));
        let expires_at = now_millis() + expires * 1000;
        (url.to_string(), expires_at)
    }

    /// Upload bytes with a signed PUT.
    ///
    /// # Errors
    ///
    /// Returns an error on network/non-2xx responses.
    pub async fn put_bytes(
        &self,
        key: &str,
        bytes: Vec<u8>,
        content_type: &str,
    ) -> Result<(), AppError> {
        let response = self
            .request(
                Method::PUT,
                Some(key),
                Vec::new(),
                Some(bytes),
                Some(content_type),
            )
            .await?;
        Self::ensure_success(response).await.map(|_| ())
    }

    /// Fetch a small object (playlists/manifests) as bytes.
    ///
    /// # Errors
    ///
    /// Returns an error on network/non-2xx responses.
    pub async fn get_bytes(&self, key: &str) -> Result<Vec<u8>, AppError> {
        let response = self
            .request(Method::GET, Some(key), Vec::new(), None, None)
            .await?;
        let response = Self::ensure_success(response).await?;
        let bytes = response
            .bytes()
            .await
            .map_err(|err| AppError::Media(format!("读取对象失败：{err}")))?;
        Ok(bytes.to_vec())
    }

    /// Download an object to a local file with streaming writes.
    ///
    /// # Errors
    ///
    /// Returns an error on network/non-2xx or file failures.
    pub async fn download_to_file(&self, key: &str, path: &Path) -> Result<u64, AppError> {
        let response = self
            .request(Method::GET, Some(key), Vec::new(), None, None)
            .await?;
        let response = Self::ensure_success(response).await?;
        let mut file = tokio::fs::File::create(path).await?;
        let mut stream = response.bytes_stream();
        let mut total = 0_u64;
        while let Some(chunk) = stream.next().await {
            let chunk = chunk.map_err(|err| AppError::Media(format!("下载对象失败：{err}")))?;
            total += u64::try_from(chunk.len()).unwrap_or(0);
            file.write_all(&chunk).await?;
        }
        file.flush().await?;
        Ok(total)
    }

    /// HEAD one object and return its size.
    ///
    /// # Errors
    ///
    /// Returns an error when the object does not exist or is inaccessible.
    pub async fn object_size(&self, key: &str) -> Result<u64, AppError> {
        let response = self
            .request(Method::HEAD, Some(key), Vec::new(), None, None)
            .await?;
        let response = Self::ensure_success(response).await?;
        response
            .headers()
            .get(reqwest::header::CONTENT_LENGTH)
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.parse().ok())
            .ok_or_else(|| AppError::Media("对象缺少 Content-Length".to_owned()))
    }

    /// Delete one object.
    ///
    /// # Errors
    ///
    /// Returns an error on network/non-2xx responses.
    pub async fn delete_object(&self, key: &str) -> Result<(), AppError> {
        let response = self
            .request(Method::DELETE, Some(key), Vec::new(), None, None)
            .await?;
        if response.status() == reqwest::StatusCode::NOT_FOUND {
            return Ok(());
        }
        Self::ensure_success(response).await.map(|_| ())
    }

    /// List all keys under a prefix (pagination aware).
    ///
    /// # Errors
    ///
    /// Returns an error on network/XML failures.
    pub async fn list_prefix(&self, prefix: &str) -> Result<Vec<String>, AppError> {
        let mut keys = Vec::new();
        let mut token: Option<String> = None;
        loop {
            let mut params = vec![
                ("list-type".to_owned(), "2".to_owned()),
                ("prefix".to_owned(), prefix.to_owned()),
            ];
            if let Some(token) = &token {
                params.push(("continuation-token".to_owned(), token.clone()));
            }
            let response = self.request(Method::GET, None, params, None, None).await?;
            let response = Self::ensure_success(response).await?;
            let body = response
                .bytes()
                .await
                .map_err(|err| AppError::Media(format!("列出对象失败：{err}")))?;
            let (page, next) = parse_list_objects(&body)?;
            keys.extend(page);
            if next.is_none() {
                break;
            }
            token = next;
        }
        Ok(keys)
    }

    /// Delete every object under one prefix.
    ///
    /// # Errors
    ///
    /// Returns an error when listing or deleting fails.
    pub async fn delete_prefix(&self, prefix: &str) -> Result<usize, AppError> {
        let keys = self.list_prefix(prefix).await?;
        let mut deleted = 0;
        for key in keys {
            self.delete_object(&key).await?;
            deleted += 1;
        }
        Ok(deleted)
    }

    /// Start a multipart upload and return the S3 upload id.
    ///
    /// # Errors
    ///
    /// Returns an error on network/XML failures.
    pub async fn create_multipart(
        &self,
        key: &str,
        content_type: &str,
    ) -> Result<String, AppError> {
        let response = self
            .request(
                Method::POST,
                Some(key),
                vec![("uploads".to_owned(), String::new())],
                Some(Vec::new()),
                Some(content_type),
            )
            .await?;
        let response = Self::ensure_success(response).await?;
        let body = response
            .bytes()
            .await
            .map_err(|err| AppError::Media(format!("创建分片上传失败：{err}")))?;
        parse_upload_id(&body)
    }

    /// Complete a multipart upload.
    ///
    /// # Errors
    ///
    /// Returns an error on network/non-2xx responses.
    pub async fn complete_multipart(
        &self,
        key: &str,
        upload_id: &str,
        parts: &[(u32, String)],
    ) -> Result<(), AppError> {
        let mut xml = String::from("<CompleteMultipartUpload>");
        for (number, etag) in parts {
            let _ = write!(
                xml,
                "<Part><PartNumber>{number}</PartNumber><ETag>{}</ETag></Part>",
                quick_xml::escape::escape(etag)
            );
        }
        xml.push_str("</CompleteMultipartUpload>");
        let response = self
            .request(
                Method::POST,
                Some(key),
                vec![("uploadId".to_owned(), upload_id.to_owned())],
                Some(xml.into_bytes()),
                Some("application/xml"),
            )
            .await?;
        Self::ensure_success(response).await.map(|_| ())
    }

    /// Abort a multipart upload; a missing upload is treated as success.
    ///
    /// # Errors
    ///
    /// Returns an error on other network/non-2xx responses.
    pub async fn abort_multipart(&self, key: &str, upload_id: &str) -> Result<(), AppError> {
        let response = self
            .request(
                Method::DELETE,
                Some(key),
                vec![("uploadId".to_owned(), upload_id.to_owned())],
                None,
                None,
            )
            .await?;
        if response.status() == reqwest::StatusCode::NOT_FOUND {
            return Ok(());
        }
        Self::ensure_success(response).await.map(|_| ())
    }
}

fn now_millis() -> i64 {
    let duration = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    i64::try_from(duration.as_millis()).unwrap_or(i64::MAX)
}

#[derive(Debug, Default, Deserialize)]
struct ListBucketResult {
    #[serde(rename = "Contents", default)]
    contents: Vec<ListEntry>,
    #[serde(rename = "NextContinuationToken", default)]
    next: Option<String>,
}

#[derive(Debug, Deserialize)]
struct ListEntry {
    #[serde(rename = "Key")]
    key: String,
}

fn parse_list_objects(body: &[u8]) -> Result<(Vec<String>, Option<String>), AppError> {
    let result: ListBucketResult = quick_xml::de::from_reader(body)
        .map_err(|err| AppError::Media(format!("解析对象列表失败：{err}")))?;
    Ok((
        result.contents.into_iter().map(|entry| entry.key).collect(),
        result.next.filter(|value| !value.is_empty()),
    ))
}

#[derive(Debug, Deserialize)]
struct InitiateResult {
    #[serde(rename = "UploadId")]
    upload_id: String,
}

fn parse_upload_id(body: &[u8]) -> Result<String, AppError> {
    let result: InitiateResult = quick_xml::de::from_reader(body)
        .map_err(|err| AppError::Media(format!("解析 UploadId 失败：{err}")))?;
    if result.upload_id.is_empty() {
        return Err(AppError::Media("对象存储未返回 UploadId".to_owned()));
    }
    Ok(result.upload_id)
}

#[cfg(test)]
mod tests {
    use super::{amz_now, civil_from_days, uri_encode};

    #[test]
    fn encodes_s3_paths() {
        assert_eq!(uri_encode("a b", true), "a%20b");
        assert_eq!(uri_encode("a/b", false), "a/b");
        assert_eq!(uri_encode("a/b", true), "a%2Fb");
        assert_eq!(uri_encode("中文", true), "%E4%B8%AD%E6%96%87");
    }

    #[test]
    fn converts_epoch_days() {
        assert_eq!(civil_from_days(0), (1970, 1, 1));
        assert_eq!(civil_from_days(19_000), (2022, 1, 8));
    }

    #[test]
    fn formats_amz_timestamp() {
        let (date, timestamp) = amz_now();
        assert_eq!(date.len(), 8);
        assert!(timestamp.ends_with('Z'));
        assert!(timestamp.contains('T'));
    }
}
