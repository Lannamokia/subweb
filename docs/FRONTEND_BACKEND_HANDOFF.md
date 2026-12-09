# 前端 → 后端交接：硬件探测/设置与 ZIP 字体递归导入

本轮前端已完成全部 UI、TypeScript 契约与 remote 调用路径。**以下端点已由 Rust
后端实现（2026-12）**，请求/响应形状保持下述 camelCase JSON 契约；前端仍保留
404/405 的“后端尚未提供……”降级提示，但真实后端不再返回该状态。

前端实现位置：

- 类型与错误归类：`src/services/hardware.ts`、`src/services/fontImport.ts`
- remote 调用：`src/services/remote/remoteBackend.ts`
  （`getHardwareStatus` / `probeHardware` / `updateHardwareSettings` / `importProjectFontsZip`）
- UI：`src/components/HardwareDialog.tsx`、`src/components/GpuGuide.tsx`、
  `src/components/ProjectFontsDialog.tsx`

## 1. 硬件探测状态

```
GET /api/transcoder/hardware
```

- 权限：登录用户可读（与转码档位只读一致）；无需 CSRF（GET）。
- 已实现：读取数据库持久化设置与最近一次真实探测结果。

响应 `200`：

```ts
interface HardwareStatus {
  configuredBackend: 'auto' | 'nvenc' | 'qsv' | 'vaapi' | 'cpu';
  configuredQsvLowPower: 'auto' | 'on' | 'off';
  /** 最近一次真实探测的毫秒时间戳；从未探测为 null */
  probedAt: number | null;
  backends: {
    backend: 'nvenc' | 'qsv' | 'vaapi' | 'cpu';
    /** FFmpeg 编码器名：h264_nvenc / h264_qsv / h264_vaapi / libx264 */
    encoder: string;
    /** 是否已执行过真实编码探测 */
    probed: boolean;
    /** true=可用，false=探测失败，null=未探测 */
    available: boolean | null;
    /** 仅 QSV 有意义：low_power 是否可用/启用；其他后端为 null */
    lowPower: boolean | null;
    /** 失败原因、驱动/编码器版本等诊断 */
    detail: string | null;
  }[];
  /** 最近一次任务实际使用的后端（来自 media_assets.backend / qsv_low_power_used） */
  lastUsed: { backend: 'nvenc' | 'qsv' | 'vaapi' | 'cpu'; lowPower: boolean; at: number } | null;
}
```

- `backends` 应始终包含全部四家（含 cpu），未探测时 `probed=false, available=null`。
- `configuredBackend/configuredQsvLowPower` 初值来自环境变量
  `TRANSCODER_BACKEND` / `QSV_LOW_POWER`；管理员通过下述 PUT 修改后应持久化
  （数据库设置表），并在重启后保留。

## 2. 触发真实探测（管理员）

```
POST /api/transcoder/probe
X-CSRF-Token: <session csrf>
```

- 权限：管理员；要求 CSRF。
- 行为：对每个后端用极短片**真实编码一帧**探测（与 `TRANSCODER_BACKEND=auto`
  现有探测逻辑一致），QSV 额外探测 `-low_power 1`；更新 `probedAt` 与每个后端的
  `available/lowPower/detail`。
- 响应：探测后的完整 `HardwareStatus`（同 GET）。
- 失败语义：单个后端探测失败写入 `available=false + detail`，整体请求仍 200；
  不静默把显式后端替换为 CPU。

## 3. 保存硬件设置（管理员）

```
PUT /api/transcoder/settings
X-CSRF-Token: <session csrf>
Content-Type: application/json

{ "backend": "auto|nvenc|qsv|vaapi|cpu", "qsvLowPower": "auto|on|off" }
```

- 校验枚举值，非法值返回统一错误 `{error:{code,message,requestId}}`。
- 持久化并作用于之后的新任务；运行中任务继续使用其快照（与转码档位语义一致）。
- 响应：更新后的完整 `HardwareStatus`。

## 4. 项目字体 ZIP 递归导入（editor+）

```
POST /api/projects/{id}/fonts/import-zip
X-CSRF-Token: <session csrf>
multipart/form-data: file=<*.zip>
```

- 权限与单字体上传一致（editor/owner + CSRF）；viewer 403。
- 行为：**递归遍历 ZIP 内任意子目录**，对每个条目：
  1. 仅处理 `.ttf/.otf/.woff/.woff2`（大小写不敏感）；目录项、其他文件、
     `__MACOSX/` 资源叉记入 `skipped`；
  2. 复用单字体上传的全部校验（真实 magic、`ttf-parser`/WOFF 解码、TTC/OTC 拒绝、
     `(project_id, sha256)` 去重、`MAX_FONT_BYTES` / `MAX_PROJECT_FONTS` /
     `MAX_PROJECT_FONT_BYTES` 限额），单个条目失败**不影响**其余条目；
  3. 同内容重复 → `skipped`（原因“内容重复”）；校验失败 → `errors`。
- 前端用 XMLHttpRequest 上传以获得真实上传进度，请保持单请求 multipart 语义。
- 已实现：递归遍历、逐项复用单字体校验/去重/限额，返回 imported/skipped/errors；
  ZIP 大小、条目数、解压总量均有限制；条目名只用于展示，落盘仍用 UUID。

响应 `200`：

```ts
interface FontZipImportResult {
  totalEntries: number;   // ZIP 内全部条目（含目录与非字体）
  fontEntries: number;    // 识别为字体的条目数
  imported: RemoteProjectFont[];                       // 与 GET /fonts 元素同形
  skipped: { name: string; reason: string }[];         // ZIP 内完整路径
  errors: { name: string; message: string }[];
}
```

- 安全：ZIP 条目名只用于展示与错误明细，**不得**用于拼文件系统路径；落盘仍用
  UUID（与单字体一致）。建议限制 ZIP 大小、条目数与解压后总大小（防 zip bomb），
  超限返回统一错误。
- 导入完成后前端会重新拉取 `GET /projects/{id}/fonts` 并递增字体 revision 刷新
  JASSUB，无需额外通知机制。

## 5. FFmpeg 构建要求（镜像交接项）

用户明确要求：**FFmpeg 使用预编译构建且同时包含 NVIDIA / AMD / Intel 三家支持**。
本轮未改 Dockerfile/FFmpeg；后端/镜像阶段需要保证运行时镜像内的 FFmpeg 满足：

- 编码器：`h264_nvenc`、`h264_qsv`（含 `-low_power` 选项）、`h264_vaapi`、`libx264`；
- 配套：Intel iHD 驱动（QSV/VAAPI on Intel）、Mesa VAAPI 驱动（AMD）、
  `libva`/`libdrm`；NVIDIA 侧由宿主驱动 + NVIDIA Container Toolkit 提供
  （镜像内不打包驱动）；
- 验证：`ffmpeg -hide_banner -encoders | grep -E 'nvenc|qsv|vaapi'` 三行俱在，
  并以第 2 节的真实编码探测作为运行时判据（编码器名称存在 ≠ 可用）。

前端 `GpuGuide`（`src/components/GpuGuide.tsx`）中的 Docker 配置指导按此假设撰写：
NVIDIA `--gpus all` + Container Toolkit；Intel/AMD `--device=/dev/dri` +
`video`/`render` 组；QSV low_power 语义与现有 `QSV_LOW_POWER` 一致。

## 6. 通用约定

- 所有新端点沿用统一错误格式 `{error:{code,message,requestId}}`、`x-request-id`
  响应头与 CSRF 校验；未登录 401。
- 未实现的端点请返回 404（前端据此显示“尚未提供”，而不是通用错误）。
- 前端对 404/405 的归类见 `src/services/hardware.ts` 的 `isApiNotImplementedStatus`。

## 7. 编辑历史明细与单步回滚

编辑历史与“项目安全与审计”是两套独立数据：历史来自 `operations`（编辑操作管道），
审计只记录安全/访问事件，两者不得混用。

### 7.1 提交操作时携带摘要与逆操作（扩展 `POST /projects/{id}/operations`）

前端已在请求 `meta` 中附带（当前服务端 serde 忽略未知字段，可安全先上线前端）：

```jsonc
{
  "meta": {
    "isUndo": false,
    "summary": "复制空轴（中文样式）",        // 客户端可读摘要，建议落库并在列表返回
    "inverseMutations": [ /* Mutation[] */ ] // 逆操作（含 before 值），建议落库
  }
}
```

建议在 `operations` 表新增 `summary`、`inverse` 列（或并入 payload JSON），
`GET /operations?after=` 返回的条目带上客户端 summary（缺省时维持服务端生成）。

### 7.2 操作明细

```
GET /projects/{id}/operations/{operationId}/payload
```

- 现状：返回 forward Mutation 数组（无 before 值）→ 前端 before 列显示 “—”，
  本地回溯不可用。
- 期望：返回 `{ "forward": Mutation[], "inverse": Mutation[] | null }`
  （前端已兼容两种形状）。

### 7.3 单步回滚

```
POST /projects/{id}/operations/{operationId}/revert
X-CSRF-Token: <session csrf>

{ "operationId": "<新操作 id，幂等>", "baseRevision": <客户端当前 revision> }
```

语义（与前端 `planRevert` 一致，见 `src/services/history.ts`）：

1. 读取目标操作存储的 inverse；不存在 → 409/422 并说明；
2. 对 inverse 中每条 mutation 做**当前状态检查**：`update-lines` 校验行版本
   等于 inverse 的 `baseVersion`；撤销“插入”要求行仍存在且未被修改；撤销“删除”
   要求行 id 未被占用；说话人删除式回滚要求无人再引用。任一不满足 →
   `409 {error:{code:"conflict",message}}`（附冲突目标），**绝不静默覆盖**；
3. 通过后在单个事务中应用 inverse、项目 revision+1、**追加一条新操作记录**
   （summary 建议为 `回溯：<原摘要>`），历史只增不删；
4. 响应 `{ "ok": true, "revision": <新 revision> }`，并通过 WebSocket 正常广播。

- 已实现：`POST /projects/{id}/operations/{operationId}/revert`。服务端事务校验
  baseRevision、逆操作与当前行版本，追加新历史并通过 WebSocket 广播；冲突返回 409。

## 8. 波形瓦片（可选优化，前端已实现 PCM 降级）

前端波形当前复用已鉴权的 `GET /api/media/{assetId}/audio?startMs&endMs`；新资产为
48 kHz 双声道 s16le，本地端点转成 f32le 并返回 `x-audio-sample-rate`/`x-audio-channels`，
对象存储走 `audio-url` 的 s16le + sampleRate/channels/format。多声道先 mixdown 成单声道，
再按 5s/瓦片有界懒加载 + LRU（`src/media/waveform.ts`），不会一次拉取整段音频。
无 `audio.json` 的旧资产回退 16 kHz 单声道。
若长视频需要更省带宽，可提供预生成峰值瓦片：

```
GET /api/media/{assetId}/waveform/manifest.json
  → { "version": 1, "tileMs": 5000, "columns": 512, "tileCount": <n> }
GET /api/media/{assetId}/waveform/{tileIndex}
  → application/octet-stream，uint8 对 (min, max) * columns，映射 -1..1
```

前端将优先使用该端点，404 时回退 PCM 方案（无需前后端同步上线）。

## 9. 成员管理的用户目录搜索

- 成员增删改已复用现有 `GET/POST/PATCH/DELETE /projects/{id}/members`，无需改动；
  最后 owner 保护、重复邀请、未知用户错误均由服务端返回并直接展示。
- `GET /users` 当前仅管理员可用；**owner（非管理员）无法搜索用户目录**，前端此时
  退化为“精确用户名邀请”。建议提供 `GET /users?query=<前缀>`（限 owner 及以上、
  限流、只返回 id/username/displayName），或项目作用域的邀请搜索端点。

## 10. 音频视图说明（纯前端，无新端点）

- 自适应刻度、标尺 seek、body 拖选、marker 拖动均为前端交互
  （`src/utils/ruler.ts`、`src/components/SpectrumPanel.tsx`），不依赖新端点。
- 波形视图与频谱共享缩放/滚动/播放状态；数据获取见第 8 节。

## 11. 全局设置与对象存储（浏览器直传）

设计目标：**剥离服务器上行带宽**。源视频由浏览器直接分片上传到 S3 兼容对象存储，
绝不设计为“浏览器 → Rust → S3”中转；AccessKey/Secret 只保存在服务端，
浏览器只持有**短时、限定 key/大小**的预签名 URL。前端实现：
`src/services/storage.ts`（契约/校验）、`src/services/directUpload.ts`（状态机）、
`src/components/GlobalSettingsPage.tsx`（管理员页面）。

### 11.1 全局对象存储设置（管理员）

```
GET /api/admin/storage      → ObjectStorageSettings（secret 永不回显）
PUT /api/admin/storage      → 保存；secretAccessKey 仅在更换时提交，缺省=不变
POST /api/admin/storage/test → StorageTestResult（服务端用已保存凭据真实连接）
GET /api/projects/storage-availability → { "objectStorageAllowed": boolean }（登录用户可读，创建向导用）
```

```ts
interface ObjectStorageSettings {
  enabled: boolean;            // 允许项目选择对象存储
  endpoint: string;            // S3 兼容 endpoint（生产必须 HTTPS）
  region: string;
  bucket: string;
  pathStyle: boolean;          // MinIO 等
  accessKeyId: string;
  secretSet: boolean;          // 只回显“是否已保存”，绝不返回 secret
  prefix: string;              // 对象 key 前缀
  privateBucket: boolean;      // 私有 bucket → 播放走签名 URL / CDN 鉴权
  cdnBaseUrl: string;          // CDN/自定义媒体 base URL（可空）
}
interface StorageTestResult {
  ok: boolean; message: string;
  latencyMs: number | null; bucketReachable: boolean | null;
}
```

- 校验/错误沿用统一格式；secret 相关字段绝不写入日志。
- 前端在 404 时显示“后端尚未提供对象存储接口”，表单只读，不上传任何数据。

### 11.2 项目存储后端（owner）

```
GET /api/projects/{id}/storage → ProjectStorageInfo（viewer 可读）
PUT /api/projects/{id}/storage { "backend": "local" | "object" }（owner + CSRF）
```

```ts
interface ProjectStorageInfo {
  backend: 'local' | 'object';
  objectStorageAllowed: boolean;   // 全局开关
  existingMediaCount: number | null;
}
```

- 切换只影响之后上传的媒体；已有媒体迁移是**显式后端任务**（另起端点/任务队列），
  前端文案已明确“不会即时搬迁”，不要在做完迁移任务前声称已迁移。
- 普通成员（editor/viewer）不能修改；全局 `enabled=false` 时 PUT object 应 409。

### 11.3 浏览器分片直传（multipart）

```
POST /api/projects/{id}/media/uploads
  body: { "name": string, "size": number, "type": string }
  → { "uploadId": string, "key": string, "partSize": number }
  （服务端完成 S3 CreateMultipartUpload；key 由服务端按 prefix/uuid 生成，
    校验 size 上限与扩展名；objectStorageAllowed=false 或非 object 项目 → 409）

POST /api/projects/{id}/media/uploads/{uploadId}/sign
  body: { "partNumbers": number[] }
  → { "parts": [{ "partNumber": number, "url": string, "expiresAt": number }] }
  （短时预签名 PUT URL，限定 key/partNumber/大小；建议 TTL ≤ 15min）

POST /api/projects/{id}/media/uploads/{uploadId}/complete
  body: { "parts": [{ "partNumber": number, "etag": string }], "size": number, "sha256"?: string }
  → 200 { "ok": true } 或直接返回 MediaStatus
  （服务端 CompleteMultipartUpload，HEAD 校验对象存在与大小一致（可比对 sha256），
    然后创建 media_asset 并入队现有转码流水线——Worker 从对象存储拉源文件）

POST /api/projects/{id}/media/uploads/{uploadId}/abort
  （S3 AbortMultipartUpload；前端取消/失败时调用；服务端另需生命周期兜底清理）
```

前端状态机（`DirectMultipartUploader`）：initiating → uploading（受限并发、
逐片即时签名、ETag 收集、单片重试≤2）→ completing → done/failed/aborted；
刷新后不把未完成直传当成功（状态只在内存）。

### 11.4 处理产物与播放带宽

- 转码产物（HLS fMP4、PCM、频谱瓦片、关键帧 JSON）应由 Worker **直接写入对象存储**
  （同一 bucket、prefix 下按 assetId 分目录），不写服务器磁盘（或写后同步删除）。
- 播放：私有 bucket 由后端签发**短时预签名 GET URL** 或经 CDN（带鉴权参数）提供；
  master/variant playlist 内的分片 URL 同样指向对象存储/CDN，避免播放流量回源 Rust。
- 实际实现未新增 `/urls`：现有 `/api/media/{assetId}/hls/...` 在 object 项目下对
  playlist 做 URI 改写、对其他文件 302 到预签名 URL/CDN；`/audio-url` 返回带字节范围的
  签名 URL。local 项目继续走原代理路径。
- 存储边界：字幕/操作/审计等数据库内容不变；项目字体文件可继续放本地
  （体积小），如需一并 offload 请在契约中说明；频谱/PCM/关键帧随媒体产物走对象存储。

### 11.5 媒体版本管理（已实现）

```
GET /api/projects/{id}/media/versions
  → [{ assetId, originalName, createdAt, updatedAt, state, progress, durationMs,
       width, height, fps, profileName, backend, storageBackend, active,
       renditions, error, cacheKey }]           # 项目成员可读，按创建时间倒序

POST /api/projects/{id}/media/versions/{assetId}/activate   # editor/owner + CSRF
  → MediaStatus                                 # 仅 ready 版本；跨项目 404

DELETE /api/projects/{id}/media/versions/{assetId}          # editor/owner + CSRF
  → { ok: true }                                # 当前版本/处理中版本 409；跨项目 404
```

`project_active_media` 显式保存当前版本，迁移 0007 回填每项目最新媒体；缺少指针时
`current_media_asset` 回退到最新记录。新上传/直传 complete 在同一事务内激活新版本；
Worker 完成旧任务不会改写 active。删除本地版本先 quarantine 目录，DB 删除成功后再
彻底移除（失败可回滚）；对象存储只删除该版本 source object 与 asset prefix。

### 11.6 部署指导（已内置在设置页 UI）

- bucket CORS：允许站点来源的 PUT/GET/HEAD，ExposeHeaders 含 ETag；
- HTTPS 页面要求 endpoint/CDN 均为 HTTPS（混合内容）；CSP 需放行
  connect-src（直传）与 media-src（播放）；
- 这些文案见 `src/services/storage.ts` 的 `STORAGE_DEPLOY_NOTES`。

## 12. 全局用户管理（已实现）

全局设置页的用户管理使用 `GET/POST /api/users`、`PATCH/DELETE /api/users/{id}`
（status/isAdmin/password/displayName）。删除为墓碑删除：账号立即失效并移出列表，
会话与项目成员关系清理；项目、字体与历史记录保留原用户 id，唯一 owner 的项目
自动转交给操作管理员。最后可用管理员与自我删除由服务端强制（前端同时预检）。
全局用户管理（账号/管理员）与项目成员管理
（`/projects/{id}/members`，owner/editor/viewer）是两套边界，前端入口分离。

## 13. 后端实现状态与测试证据（2026-12）

- 硬件：`GET /api/transcoder/hardware`、`POST /api/transcoder/probe`、
  `PUT /api/transcoder/settings` 已实现；设置持久化到 `app_settings`，探测结果持久化到
  `hardware_probes`，新任务写入 `media_assets.transcoder_backend` 快照。探测逐后端执行真实
  单帧编码，QSV 同时验证普通与 `-low_power 1`。
- ZIP 字体：`POST /api/projects/{id}/fonts/import-zip` 已实现，限制 ZIP 字节数、条目数与
  解压总量，拒绝加密/损坏/路径穿越条目；逐项复用单字体 magic/去重/限额并返回明细。
- 历史：operations 现在持久化客户端 `meta.summary`（服务端计算权威 inverse），payload 返回
  `{forward,inverse}`；`.../revert` 事务校验 `baseRevision`、当前行版本/存在性、样式与说话人
  状态，冲突 409，新操作追加历史并广播。前端 remote 回溯改为直接调用该端点。
- 用户目录：管理员仍获得完整列表；项目 owner（非管理员）可用 `GET /api/users?query=`
  获得最多 50 个 active 用户的最小字段（id/username/displayName），30 次/分钟限流。
- 对象存储：全局设置 CRUD/test、项目 storage GET/PUT、浏览器 multipart 直传
  initiate/sign/complete/abort、Worker 从 S3 下载源文件并上传 HLS/PCM/频谱/关键帧、
  私有 bucket 预签名 302 播放、`audio-url` Range 直取、CSP 动态放行 endpoint/CDN 均已实现。
  secret 使用 AES-256-GCM 加密保存，永不回显或写日志。
- FFmpeg：镜像固定 Jellyfin FFmpeg 8.1.3-2 bookworm deb（SHA256
  `75558a2282c6f6f3ce88dd10e87c4b4d3af4736a1a1c812a57c1c57f849b58f6`），构建期校验
  h264_nvenc/h264_qsv/h264_vaapi/libx264 与 h264_qsv 的 low_power 选项；运行时库随包提供。
- 自动化：`hardware.rs`、`font_zip.rs`、`history.rs`、`users_search.rs`、
  `object_storage.rs`（MinIO 真实 S3）、`storage-s3.spec.ts`（真实浏览器直传/播放）以及
  四库迁移矩阵覆盖上述契约。完整边界见 README 与 `docs/WATERMARK_AUDIT.md`。
- 竖排文字：`POST /api/projects/{id}/vertical-text`（editor/owner + CSRF）接收
  `{operationId,lineIds,expectedVersions,baseRevision,spacingRatio,mode,allowMissingGlyphs,alignment?,centerX?,centerY?}`，
  在服务端完成 grapheme/shaping/字体回退、两遍块布局与行内标签转换，作为一次原子 operation
  写入，响应 `{operationId,revision,generatedLines,generatedBySource,warnings,textUnits,drawingUnits,blockCenters}`，
  并通过 WebSocket 广播；任一行不安全或版本冲突时整体失败，不部分写入。上限为 200 个源行、
  20,000 个生成行、200,000 个输入字符，`spacingRatio` -1–2，缺省 0（负值压缩列内字距）；`mode` 为 `auto|text|drawing`。
  `alignment` 为可选 1–9 整块对齐（省略时每行跟随原 alignment），`centerX/centerY` 为可选
  整块中心精确覆盖（PlayRes 浮点；越界保留并 warning，不静默 clamp）。`\move` 起点块中心
  按 centerX/centerY，终点保持原 move 的相对平移。
- 竖排预览：`POST /api/projects/{id}/vertical-text/preview`（editor/owner + CSRF）使用与
  apply 完全相同的计算路径，但不写 DB、operation、历史、审计或 WebSocket；响应字段与 apply
  相同，`revision` 保持当前值，`operationId` 可以是随机/临时值。预览仍校验行存在、字体、
  标签与显式版本；不写项目状态。前端打开弹窗前会先 `flushAndSettle()` 落盘防抖文本，失败或
  仍为 dirty 时不打开；预览请求本身仍是只读的。
