# 对象存储（S3 / MinIO）

对象存储用于把**源视频上行**与**播放下行**从 Rust 服务器剥离：浏览器用短时预签名 URL
直传分片到 S3，Worker 从 S3 下载源文件、转码后把 HLS/PCM/频谱/关键帧直接上传回 S3，
播放时 Rust 只做鉴权与 302 跳转（或返回 CDN URL）。字幕/操作/审计/成员等数据仍在数据库，
项目字体仍在本地 `DATA_DIR/fonts`。

## 1. 全局设置与安全

管理员端点：

- `GET /api/admin/storage` → `ObjectStorageSettings`（secret 仅回显 `secretSet`）
- `PUT /api/admin/storage` → 保存；`secretAccessKey` 省略/空表示不更换
- `POST /api/admin/storage/test` → 用已保存凭据真实 `HEAD bucket`
- `GET /api/projects/storage-availability` → `{objectStorageAllowed}`

设置保存在 `app_settings`：

```
storage.enabled / endpoint / region / bucket / path_style
storage.access_key_id / secret / prefix / private_bucket / cdn_base_url
```

Secret Access Key 用 `AES-256-GCM` 加密，密钥由 `SECRET_KEY` 派生；
格式为 base64(nonce || ciphertext || tag)。更换 `SECRET_KEY` 后旧 secret 无法解密，
接口会要求重新输入。任何响应、日志、错误都不会包含 secret。

校验：endpoint 必须是 http(s)，生产必须 HTTPS（仅 `localhost/127.0.0.1/::1` 允许 HTTP
以便本地 MinIO）；bucket 非空且不含 `/`；prefix 只允许字母数字 `._-/` 且拒绝 `..`；
CDN 生产必须 HTTPS。私有 bucket 为默认，测试时不要设置为公开读。

## 2. 项目存储选择

- `GET /api/projects/{id}/storage`（viewer）→ `{backend, objectStorageAllowed, existingMediaCount}`
- `PUT /api/projects/{id}/storage`（owner + CSRF）→ `{backend: "local"|"object"}`

切换**只影响之后上传的媒体**；已有媒体不会迁移，DB 中每个 `media_assets` 保存
`storage_backend` 与 `object_key`，Worker 按资产自身后端处理。对象存储未启用时
切到 object 返回 409。对象存储项目拒绝普通 `/media` 表单上传，避免 Rust 中转源文件。

## 3. 浏览器 multipart 直传

```
POST /api/projects/{id}/media/uploads
  { "name", "size", "type" } → { uploadId, key, partSize }
POST /api/projects/{id}/media/uploads/{uploadId}/sign
  { "partNumbers": [1..] } → { parts: [{partNumber,url,expiresAt}] }
POST /api/projects/{id}/media/uploads/{uploadId}/complete
  { "parts": [{partNumber,etag}], "size", "sha256"? } → { ok: true }
POST /api/projects/{id}/media/uploads/{uploadId}/abort
```

- key 由服务端生成：`<prefix>/projects/<projectId>/uploads/<uploadRecordId>/source.<ext>`，
  浏览器不能指定路径；partSize 默认 8 MiB（至少 5 MiB），必要时自动增大以满足 ≤10000 片。
- initiate 调 S3 `CreateMultipartUpload`；sign 生成 ≤15 分钟（`S3_PRESIGN_TTL_SECS`）的
  限定 key/partNumber 的预签名 PUT；complete 调 `CompleteMultipartUpload`，再用 HEAD
  校验对象大小与声明一致；提供 `sha256` 时服务端流式下载比对（大小仍受限）。
- 通过后创建 `media_assets(storage_backend='object', object_key=key,
  transcoder_backend=<当前设置快照>)` 并入队现有转码流水线。
- abort 调 S3 `AbortMultipartUpload`；`media_uploads` 记录 pending/complete/aborted/expired，
  每小时清理过期 pending（abort + 删除对象）。
- 浏览器需要 bucket CORS：允许站点 Origin 的 GET/PUT/HEAD，ExposeHeaders 至少 `ETag`；
  MinIO 可用 `MINIO_API_CORS_ALLOW_ORIGIN=https://your.site` 配置全局 CORS。Range 请求用于
  `audio-url`，CORS 需允许 `Range` 请求头。

本项目 MinIO 集成测试使用 `MINIO_API_CORS_ALLOW_ORIGIN` 而非 bucket CORS（该 MinIO
版本对 bucket CORS API 返回 not implemented）；生产 S3/CDN 请按提供商文档配置等价规则。

## 4. Worker 与对象布局

Worker 对 `storage_backend='object'` 资产：

1. 读取 `storage.object_key`，用签名 GET 流式下载到本地临时 `DATA_DIR/media/<asset>/`；
2. 正常 ffprobe、关键帧、PCM、频谱、HLS；
3. 删除旧的 `<prefix>/projects/<project>/media/<asset>/` 输出前缀；
4. 上传：
   - `.../media/<asset>/hls/**`（master、variant、init、分片）
   - `.../media/<asset>/pcm.raw`
   - `.../media/<asset>/keyframes.json`
   - `.../media/<asset>/spectrum/**`（manifest + 瓦片）
5. 删除本地临时目录；源文件对象保留在 `uploads/<uploadId>/source.*` 供重新转码。
6. 失败/取消时清理输出前缀；删除项目时 abort pending upload 并删除整个
   `<prefix>/projects/<project>/`。

Local 项目路径完全保留：`DATA_DIR/media/<asset>/...`，播放仍由 `serve_file` 支持 Range。

## 5. 播放与频谱/音频

- 配置 `cdnBaseUrl` 时：所有请求直接 302 到 `${cdnBaseUrl}/${key}`；HLS 相对播放列表、
  Range 与 CORS 由 CDN 负责。
- 未配置 CDN、私有 bucket 时：
  - `.m3u8`：Rust 读取对象文本（仅小 playlist），把相对 URI 改写为
    `/api/media/<asset>/hls/<resolved>`；不代理分片字节。
  - 其他 HLS 文件：302 到短时预签名 S3 GET；浏览器直接读取对象。
  - `/api/media/<asset>/audio-url?startMs&endMs`：读取 `audio.json`（缺失回退 16kHz
    单声道）并 HEAD PCM，返回预签名 URL + `startBytes/endBytes/totalBytes` 及
    `sampleRate/channels/format`；前端按 s16le 解析并用 `Range` 直接向 S3 取音频。
  - `/api/media/<asset>/spectrum/manifest.json`、`/spectrum/{level}/{tile}`、
    `/keyframes.json`：302 到预签名 GET。
- 旧 `/audio` 在 object 项目返回 302 到整个 PCM（兼容旧前端）；新前端使用 `audio-url`。
- 动态 CSP：启用存储时把 endpoint 与 CDN 的**精确 origin**加入 `connect-src` 与
  `media-src`，不使用 `https:` 通配。保存设置后内存缓存立即更新。

## 6. 环境变量

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `MAX_FONT_ZIP_BYTES` | 128 MiB | 字体 ZIP 上传上限 |
| `MAX_FONT_ZIP_ENTRIES` | 1000 | ZIP 条目上限 |
| `MAX_FONT_ZIP_UNCOMPRESSED_BYTES` | 512 MiB | ZIP 解压总量上限 |
| `S3_REQUEST_TIMEOUT_SECS` | 30 | S3 请求超时 |
| `S3_PRESIGN_TTL_SECS` | 900 | 预签名 URL 有效期（30–3600） |
| `MULTIPART_PART_SIZE` | 8 MiB | 分片大小（至少 5 MiB） |
| `MULTIPART_UPLOAD_TTL_SECS` | 86400 | 未完成直传保留时间 |

## 7. 备份与迁移

- 数据库与本地 `/data` 必须一起备份；对象存储项目还需备份 bucket/prefix
  （源文件 + HLS/PCM/频谱/关键帧）。
- 项目从 local 切到 object **不会迁移旧媒体**；旧资产继续按 local 播放，新上传才走 S3。
- 删除项目会删除数据库记录与对象前缀；S3 生命周期规则应额外清理未完成 multipart。

## 8. 测试证据与边界

- `server/tests/object_storage.rs`（真实 MinIO）：
  - 设置保存/读取/连接测试；secret 不回显；HTTPS 校验；
  - 浏览器等价 multipart 直传（预签名 PUT）→ complete → Worker 下载/转码/上传；
  - 对象 key 存在性、源大小 HEAD；
  - HLS master/variant 改写、分片 302 + Range；
  - `audio-url` + Range、频谱瓦片、keyframes 302；
  - viewer 直传 403、size 不一致 400、abort 清理、删除项目清理前缀。
- `tests/e2e-remote/storage-s3.spec.ts`（真实 Chromium + MinIO）：
  - UI 选择 object 后端，浏览器直传分片（CORS/ETag）；
  - Worker 完成 HLS/PCM/频谱/关键帧；
  - 浏览器 fetch master/variant/segment、audio Range、频谱、关键帧均成功。
- 边界：任意裁剪/后处理不影响存储；签名 URL 过期后需重新请求端点；未实现旧媒体自动迁移、
  对象生命周期策略和 CDN 鉴权签名（CDN 模式假定 CDN 自身完成鉴权）。
