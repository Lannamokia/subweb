# subweb — Aegisub 风格听译协作 Web 应用

React 18 + TypeScript + Vite 前端，Rust/Axum + Tokio + SQLx 后端。默认 Docker 镜像
使用 SQLite，可切换 PostgreSQL / MySQL / MariaDB；FFmpeg 负责多码率 HLS、定位 PCM、
关键帧，RustFFT 离线生成多级频谱瓦片；WebSocket 提供 presence、行级编辑提示、操作幂等、
版本冲突与断线重同步。

前端在没有后端时仍可运行完整 mock 演示（localStorage + 模拟协作者），所有既有
Vitest / Playwright 测试保持通过。生产镜像以 `VITE_API_MODE=remote` 构建，直接连接
同一个容器内的 Rust 服务。

## 字幕组岗位手册

面向片源、时轴、翻译、特效、校对、压制的分工使用文档见
[`docs/role-guides/README.md`](docs/role-guides/README.md)。每份岗位文档都包含
该岗位的标准流程、交接清单和快捷键表；总览包含权限、流水线与全局快捷键。

## 目录

```text
server/                  Rust workspace crate
  src/api/               REST、健康检查、WebSocket
  src/ass/               ASS 解析、动态 Format、语义导出
  src/media/             ffprobe、HLS、PCM、RustFFT 频谱、任务队列
  src/service/           项目导入、Mutation 事务、冲突、快照
  migrations/sqlite|postgres|mysql/   分别维护的迁移
  tests/                 SQLite/WebSocket/媒体集成测试 + 数据库矩阵
src/                     React 编辑器、remote/mock 服务适配器
tests/                   Vitest 与 mock Playwright
tests/e2e-remote/        remote 模式 Playwright
fixtures/                ASS 语义往返样例、极短测试视频
Dockerfile               单镜像：前端资源 + Rust release + FFmpeg
compose*.yaml            默认 CPU、GPU、DRI、外部数据库拆分示例
rust-toolchain.toml      固定 Rust 1.100.1 工具链
Cargo.lock               已提交
```

## 快速启动（Docker，CPU）

```bash
cp .env.example .env
# 必须修改 SECRET_KEY；也可设置 ADMIN_PASSWORD，否则随机密码写入 /data/initial-admin.txt
./scripts/build-image.sh
docker compose up -d
docker compose exec subweb cat /data/initial-admin.txt   # 未设置 ADMIN_PASSWORD 时
curl http://127.0.0.1:8080/health/ready
```

打开 `http://127.0.0.1:8080`，用 `ADMIN_USERNAME`（默认 `admin`）和密码登录。
数据、SQLite、上传视频与生成产物都保存在 `subweb-data` 卷的 `/data`。

不使用 compose 时：

```bash
./scripts/build-image.sh
docker run -d --name subweb -p 8080:8080 \
  -v subweb-data:/data \
  -e SECRET_KEY="$(openssl rand -hex 32)" \
  -e ADMIN_PASSWORD='change-me' \
  subweb:local
```

镜像以非 root 用户 `10001` 运行，内置健康检查、FFmpeg、curl、tini 和前端资源。
`Dockerfile` 不再编译源码；`scripts/build-image.sh` 先在宿主机完成严格检查、前端 `dist`
和 Rust release，再复制 `.docker-build/subweb-server` 并打包。Cargo/npm 缓存因此可跨镜像构建复用。
直接执行 `docker build` 前必须已生成这些产物；推荐始终使用该脚本。前端构建会写入 API 模式标记，Docker 打包检测到非 `remote` 的 `dist` 会直接失败，避免误将 mock 演示构建放入生产镜像。

### GPU

- NVIDIA：宿主安装驱动和 NVIDIA Container Toolkit，然后
  `docker compose -f compose.yaml -f compose.nvidia.yaml up -d`。
- Intel QSV / VAAPI：宿主暴露 `/dev/dri`，然后
  `docker compose -f compose.yaml -f compose.dri.yaml up -d`。
- `TRANSCODER_BACKEND=auto|nvenc|qsv|vaapi|cpu`。`auto` 会真实编码一帧来探测
  `h264_nvenc`、`h264_qsv`、`h264_vaapi`，全部失败才回退 `libx264`；显式指定 GPU
  但探测失败时任务失败并给出原因，不会静默换后端。
- `QSV_LOW_POWER=auto|on|off`：`auto` 先真实探测 `h264_qsv -low_power 1`，失败后回退普通
  QSV；`on` 要求低功耗模式，不支持时任务失败；`off` 禁用。档位里的 `qsvLowPower` 可显式
  覆盖部署默认值（档位为 `auto` 时继承环境变量）。实际是否启用写入
  `media_assets.qsv_low_power_used`，状态 API/状态栏可查看。
- 实际后端记录在 `media_assets.backend`，状态栏显示“就绪（qsv · low_power…）”。

### 转码档位与带宽预设

管理员在“文件 → 转码档位设置…”中查看/新增/修改/启用禁用档位；普通用户只读。档位持久化在
`transcode_profiles`，上传时选择并写入 `media_assets.profile_json` 快照。运行/排队任务始终
读取快照，管理员事后修改档位不会让同一任务混用新旧参数。已有媒体不会自动重建；
“媒体与转码档位…”提供显式“用所选档位重新转码”路径
（`POST /api/projects/{id}/media/{assetId}/retranscode`）。

内置四档按中国大陆 50 Mbps 家庭上传估算，统一预留 5% 协议开销，目标所有并发观众总上传
≤40 Mbps；ABR 观众同一时刻只下载一个视频档 + 音频，不能把阶梯码率相加：

| 档位 | 视频档位 | 音频 | 最高单路（含5%） | 建议人数 | 估算总上传 |
|---|---|---:|---:|---:|---:|
| 1–4 人高清 | 1080p 8000k / 720p 4000k / 540p 2000k / 360p 800k | 192k | 8.6016 Mbps | 4 | 34.4064 Mbps |
| 5–8 人均衡 | 720p 4000k / 540p 2000k / 360p 800k | 192k | 4.4016 Mbps | 8 | 35.2128 Mbps |
| 9–12 人省流 | 540p 2500k / 360p 1000k / 240p 500k | 192k | 2.8266 Mbps | 12 | 33.9192 Mbps |
| 13–20 人多人 | 540p 1500k / 360p 800k / 240p 400k | 192k | 1.7766 Mbps | 20 | 35.5320 Mbps |

maxrate/bufsize 默认分别约为视频码率的 1.1 倍和 2 倍；API 返回计算后的
`bandwidth.singleOverheadMbps`、`estimatedTotalMbps` 与警告。自定义档位不强制限制在预设内，
超过 40 Mbps 目标时保存/展示 UI 会明确警告。估算不含其他网络业务，实际取决于并发和播放器
ABR 行为。档位始终按源分辨率裁剪、不放大。

### 外部数据库与 Web/Worker 拆分

```bash
export POSTGRES_PASSWORD=change-me
./scripts/build-image.sh && docker compose -f compose.external-db.yaml up -d
# 等同于先执行 migrate，再启动 web 与 worker；两者共享 /data 媒体卷。
```

也可只替换 `DATABASE_URL`，先以 `APP_ROLE=migrate` 运行同一镜像：

```bash
docker run --rm -e APP_ROLE=migrate \
  -e DATABASE_URL='postgres://user:pass@db:5432/subweb' \
  -e SECRET_KEY=... -e ADMIN_PASSWORD=... subweb:local
```

SQLite 默认启用 WAL、外键和 busy timeout，适合单实例；多容器写入请使用
PostgreSQL/MySQL/MariaDB 并共享媒体卷。

## 本地开发

```bash
npm install
npm run dev            # mock 演示，http://127.0.0.1:5173
npm run lint
npm run typecheck
npm test               # 140 个 Vitest
npm run e2e            # 56 个 mock Playwright（含路由拦截的 remote 模拟）
```

后端：

```bash
export CARGO_HOME="$PWD/.tools/cargo" RUSTUP_HOME="$PWD/.tools/rustup"
export PATH="$PWD/.tools/cargo/bin:$PATH"
cargo run --bin subweb-server
# 或按需：DATA_DIR=./data PORT=8080 ADMIN_PASSWORD=... cargo run --bin subweb-server
```

remote 开发：后端先运行，再将前端以 remote 模式启动（Vite 已代理 `/api`、`/ws`）：

```bash
VITE_API_MODE=remote npm run dev
```

也可以构建后由后端直接提供：

```bash
VITE_API_MODE=remote npm run build
WEB_DIR="$PWD/dist" ./target/release/subweb-server
```

服务选择：

- `VITE_API_MODE=remote`：构建期默认连接真实后端（Docker 镜像使用）。
- `localStorage['subweb-service']='remote' | 'mock'`：运行期强制切换（刷新生效）。
- 未设置时默认 mock，保留无后端演示路径。

## 初始管理员与配置

首次启动且用户表为空时创建管理员：

- 设置 `ADMIN_USERNAME` / `ADMIN_PASSWORD` 时使用该密码；
- 未设置 `ADMIN_PASSWORD` 时生成随机密码，写入 `$DATA_DIR/initial-admin.txt`（权限 0600）
  并在日志提示。登录后应尽快修改密码或改用受控账号，并删除该文件。
- `SECRET_KEY` 为空时会生成进程内随机值并警告：会话在重启后失效，生产必须显式设置。

主要环境变量见 `.env.example`：`APP_ROLE=all|web|worker|migrate`、`DATABASE_URL`、
`WORKER_CONCURRENCY`、`TRANSCODER_BACKEND`、`QSV_LOW_POWER`、`HLS_SEGMENT_SECS`、`MEDIA_TIMEOUT_SECS`、
`MAX_UPLOAD_BYTES`、`MAX_LINES`、`MAX_SPEAKER_NAME`、`MAX_FONT_BYTES`、`MAX_PROJECT_FONTS`、
`MAX_PROJECT_FONT_BYTES`、`MAX_FONT_ZIP_BYTES`、`MAX_FONT_ZIP_ENTRIES`、
`MAX_FONT_ZIP_UNCOMPRESSED_BYTES`、`WATERMARK_TOKEN_TTL_SECS`、`MAX_SCREENSHOT_BYTES`、
`MAX_SCREENSHOT_PIXELS`、`SCREENSHOT_DECODE_TIMEOUT_SECS`、`AUDIT_RETENTION_DAYS`、
`S3_REQUEST_TIMEOUT_SECS`、`S3_PRESIGN_TTL_SECS`、`MULTIPART_PART_SIZE`、
`MULTIPART_UPLOAD_TTL_SECS`、`COOKIE_SECURE`、
`ALLOWED_ORIGINS`、`SESSION_TTL_SECS`、`TRUSTED_PROXY_HOPS`、`FFMPEG_PATH`、`FFPROBE_PATH`、`LOG_FORMAT`。

## 已实现

### 账号、权限与安全

- 初始管理员可创建/禁用用户、重置密码、授予管理员；用户可自助改密并轮换会话。
- Argon2id 密码摘要；服务端会话表；HttpOnly / SameSite=Lax Cookie，HTTPS 下 `Secure`。
- 登录滑动窗口限速（默认按直连 IP + 用户名，只有 `TRUSTED_PROXY_HOPS>0` 时才信任
  `X-Forwarded-For`）；所有写请求要求 `X-CSRF-Token`（服务端会话绑定）；WebSocket
  校验 Origin 和项目角色。
- `owner|editor|viewer`：viewer 只读/播放，editor 可编辑内容，owner/管理员可管理成员、
  删除项目和恢复快照；禁止移除/降级最后一名 owner。
- 统一 JSON 错误 `{error:{code,message,requestId}}`，响应头 `x-request-id`，安全响应头与 CSP。
- 上传大小、行数、说话人名称长度限制；文件以 UUID 落盘，不使用用户文件名拼路径。

### ASS 语义

- 动态 `Format:` 映射；Dialogue/Comment；SSA/ASS 时间；`-1/0` 布尔；颜色、边距、
  Layer、Actor、Effect、`\N`/`\n`、override block。
- Text 只在 Format 指定位置之后整体保留，因此 Text 内逗号不会被再次拆分。
- 保留 Script Info、样式顺序、其他未知区段、`[Fonts]`/`[Graphics]` 附件原文；导入与导出
  均清理无用的 `[Aegisub Project Garbage]` 区段。原始 ASS 单独保存，导出基于当前数据库
  重新生成，不覆盖原文件。
- 时间导出为 `H:MM:SS.cc`，内部整数毫秒；导入导出共用同一实现。
- Actor 即说话人；重命名/合并会事务性更新引用；名称禁止逗号/换行。
- 复制空轴：仅单行、复制时间/Layer/Margin/Effect/Comment/Actor，Text 置空，Style 换成
  项目显式配置的中文或外文默认样式；默认样式不存在时拒绝。

### API（均位于 `/api`）

- `POST /auth/login`、`POST /auth/logout`、`GET /me`、`POST /me/password`
- 管理员用户管理：`GET/POST /users`、`PATCH/DELETE /users/{id}`（创建/禁用/删除/重置密码/
  授予管理员；删除为墓碑删除，保留项目与历史归属、清理会话和项目成员关系；
  通过 `/users` 创建账号后再邀请为项目成员）
- `GET/POST /projects`、`POST /projects/import-preview`、`GET/DELETE /projects/{id}`
- `GET /projects/{id}/export.ass`
- `GET/PUT /projects/{id}/cover`（16:9 项目封面，PUT 仅 owner/管理员）
- `GET /transcoder/hardware`、`POST /transcoder/probe`、`PUT /transcoder/settings`
- `POST /projects/{id}/fonts/import-zip`（递归 ZIP 字体导入）
- `POST /projects/{id}/operations/{operationId}/revert`（单步回滚，409 冲突）
- `GET /projects/{id}/operations/{operationId}/payload` → `{forward,inverse}`
- `GET /api/admin/storage`、`PUT /api/admin/storage`、`POST /api/admin/storage/test`
- `GET /projects/storage-availability`、`GET/PUT /projects/{id}/storage`
- `POST /projects/{id}/media/uploads[/{uploadId}/sign|complete|abort]`（S3 分片直传）
- `GET /media/{assetId}/audio-url`（对象存储 PCM 短时签名 + Range）
- `PATCH /projects/{id}/settings`（owner；水印/审计开关）
- `POST /projects/{id}/watermark-token`（当前会话 token）
- `POST /projects/{id}/watermark/decode`（owner，multipart 截图）
- `GET /projects/{id}/audit`、`GET /projects/{id}/audit.csv`、`POST /projects/{id}/audit/purge`
- `POST /projects/{id}/playback`（start/heartbeat/stop）
- `GET/POST/PATCH/DELETE` 成员；`GET/POST` 快照、`POST .../snapshots/{id}/restore`
- `GET/POST /projects/{id}/lines`、`PATCH/DELETE .../lines/{lineId}`、`POST .../lines/batch`、
  `POST .../lines/{lineId}/duplicate-empty`
- `GET/POST .../speakers`、`PATCH/DELETE .../speakers/{id}`、`POST .../speakers/merge`
- `GET/PUT .../styles`、`PATCH .../styles/defaults`
- `GET/POST /transcode-profiles`、`PATCH/DELETE /transcode-profiles/{id}`（管理员写）
- `POST/GET .../media?profileId=`、`GET .../media/versions`、
  `POST .../media/versions/{assetId}/activate`、`DELETE .../media/versions/{assetId}`、
  `POST .../media/retry`、`POST .../media/cancel`、`POST .../media/{assetId}/retranscode`
- `GET /projects/{id}/attachments`、`GET /projects/{id}/attachments/{id}`（ASS 内嵌字体/图像附件字节）
- `GET/POST /projects/{id}/fonts`、`GET/DELETE /projects/{id}/fonts/{fontId}`、
  `GET .../fonts/{fontId}/sfnt`（项目级自定义字体；权限见上）
- 鉴权媒体：`GET /api/media/{assetId}/hls/{path}`（Range）、`/audio?startMs&endMs`（f32le）、
  `/spectrum/manifest.json`、`/spectrum/{level}/{tile}`、`/keyframes.json`
- `GET /projects/{id}/operations?after=`、`GET .../operations/{id}/payload`
- `GET /health/live`、`GET /health/ready`；ready 检查数据库与数据目录，不把 GPU 当存活条件。

写操作通过 `POST /projects/{id}/operations` 提交 Mutation 批量，`operationId` 幂等；
`update-lines` 带行 `baseVersion`，冲突返回 409 与当前服务端行，绝不静默覆盖。

### WebSocket

`/ws/projects/{projectId}`，Cookie + Origin + 角色校验。消息：`hello`、`presence`、
`operation`、`operation-ack`、`operation-rejected`、`resync-required`、`pong`。
客户端可发送 `presence`（正在编辑行）、`operation`、`resync`、`ping`。断线自动重连后
前端重新拉取快照，未确认草稿由冲突提示兜底。

### 媒体流水线

数据库任务队列（状态、进度、租约、重试次数、幂等键），单 Worker 串行/可配并发：

1. `ffprobe` 解析容器、流、时长、分辨率、帧率、音轨。
2. 关键帧索引。
3. 48 kHz 双声道 s16 PCM 定位音频，试听与波形共用。
4. 按 Aegisub FFTW 默认质量 3 离线生成频谱：源音轨采样率、1024 点无窗 FFT、
   64 采样 hop、512 个线性 bin、`log10(1 + 9·|FFT|/√2048)` 归一化；
   生成 1/4/16 倍 hop 的三级 uint8 瓦片（512 列/瓦片，列优先，manifest v3）。
5. 关键帧对齐的 fMP4 HLS，按所选档位生成（默认 360/540/720/1080 组合，按源分辨率裁剪、
   不放大），音频码率来自档位，2–3 秒切片，所有档位共同 GOP/切片边界。
6. 临时目录完成后原子 rename，写 `ready.json`；失败/取消可重试，命令超时/取消会终止子进程。

频谱由后端计算，前端只拉取可视瓦片并调色；当前行使用橙色频谱色调，每行起点红、
终点蓝。远程模式视频使用本地打包的 hls.js（Safari 原生 HLS），选区音频走 48 kHz 双声道 PCM，
播放选区前会暂停视频音轨，避免双路发声。空格播放当前选中行，Ctrl+P 从播放头连续播放/暂停。

项目通过 `project_active_media` 显式记录当前媒体版本；新上传/直传会自动激活新版本，
但 worker 完成旧任务不会改写用户后来切换的 active 指针。版本列表按创建时间倒序，
可重新激活任意 ready 旧版；删除仅允许非当前、非处理中的版本，并真实清理该版本的
本地 `DATA_DIR/media/{assetId}/` 或对象存储 source object + asset prefix。迁移 0007
会把升级前每个项目的最新媒体回填为 active，缺指针时仍回退到最新记录。

媒体状态返回 `cacheKey`：频谱瓦片、关键帧与 HLS 分片 URL 带版本参数，响应使用
`Cache-Control: private, max-age=31536000, immutable`；manifest 和 HLS playlist 使用
`private, no-cache` 并保留 Range。重新转码会更新版本，防止旧产物被 immutable 缓存复用。
JASSUB/libass 的 worker、WASM、默认字体和 Vite 指纹静态资源同样使用一年
`private, immutable` 缓存；`index.html` 使用 `private, no-cache`，确保发布后可及时拿到新入口。
旧版频谱需在媒体对话框重新转码一次后升级为 manifest v3。

### JASSUB / libass 字幕预览

remote 模式的 HLS 视频使用本地打包的 JASSUB 2.5.38（libass WASM）渲染完整 ASS：
`src/media/jassubPreview.ts` 管理唯一 worker 实例，编辑后用 150ms 节流更新 track，
卸载/切换项目时 `destroy()` 终止 worker；worker、WASM、默认字体全部由 Vite 打进
`dist/assets`，不依赖 CDN。项目 `[Fonts]` 附件经 `/api/projects/{id}/attachments`
读取；只有可解码且通过字体 magic 校验的附件会传给 JASSUB，文件名引用/损坏附件会在预览
诊断中明确提示，并使用本地默认/系统字体回退。

**PlayRes 与多分辨率坐标策略**：不修改 ASS、不重写字幕坐标、不把脚本永久改写成某个
HLS 档位。`PlayResX/PlayResY` 固定为 libass 的脚本/存储坐标；Canvas 通过视频 intrinsic
宽高和容器 CSS 尺寸计算实际内容矩形（排除 letterbox/pillarbox），渲染尺寸 =
内容矩形 × devicePixelRatio。JASSUB 2.5.x 的 public `manualRender` 在 canvas-only 模式
无法把 storage 固定在 PlayRes，因此实现使用其 renderer 的
`_resizeCanvas(renderW, renderH, playResX, playResY)`，并断开 JASSUB 自带的、会按画布
比例重排的 ResizeObserver；ResizeObserver / video metadata/`resize` / hls.js
`LEVEL_SWITCHED` / DPR 变化都会触发重算。PlayRes 缺失或非法时按 libass 默认规则
（384×288 或由单个已知值推导）并在预览诊断中提示；不会崩溃或悄悄拉伸。

**视频舞台严格比例**：remote media ready 时以媒体 width/height 为初始比例，
`loadedmetadata` 后用 `video.videoWidth/videoHeight` 校正；工作区按可用高度、
transport、说话人条和右侧最小宽度计算视频舞台宽高，视频/JASSUB 层严格铺满同比例
舞台，自动覆盖手动 split。无媒体或 mock 保留手动左右比例。可访问 `/?jassub-test=1` 使用合成时钟和固定 1920×1080 复杂测试稿（`\pos`、`\move`、
`\org`、`\clip`、`\p` 绘图、对齐/边距、Comment），在 1920×1080、1280×720、640×360、
800×600 黑边、600×800 黑边和 DPR 1/2 下做 Canvas 像素几何断言。

### 项目级自定义字体

每个项目可独立上传/查看/下载/删除自定义字体，供该项目 ASS 与 JASSUB 预览使用：

- 支持 TTF/OTF/WOFF/WOFF2；按真实文件 magic + `ttf-parser`/WOFF 解码校验，不依赖扩展名。
  TTC/OTC 集合字体当前 JASSUB/libass 预览链不能可靠选择字形，上传会返回明确错误。
- 元数据保存 project id、字体 id、原文件名、随机存储名、family/subfamily（name 表可解析时）、
  格式、大小、SHA-256、上传者和时间。唯一约束 `(project_id, sha256)` 拒绝同项目重复内容；
  同名不同内容允许；跨项目同内容/同名互不影响。
- 文件写入 `DATA_DIR/fonts/<projectId>/<uuid>.<format>`，不使用用户文件名拼路径，不接受
  `..`/路径分隔符；绝不写入全局字体目录。删除项目会删除该项目字体目录。
- viewer 可列表/下载/SFNT 预览；editor/owner 可上传/删除；所有读取和删除都同时约束
  projectId + fontId，跨项目返回 404。上传/删除要求 CSRF。
- 预览按当前项目加载项目字体 + 合法 ASS `[Fonts]` 内嵌字体；上传/删除后前端递增字体
  revision，销毁旧 JASSUB worker 并重新加载，旧项目字体缓存清除。ASS Style/`\fn` 使用
  字体 family 名称匹配。
- 限制：`MAX_FONT_BYTES`、`MAX_PROJECT_FONTS`、`MAX_PROJECT_FONT_BYTES`；超限、损坏、
  重复内容、TTC 均有明确错误。
- **导出 ASS 不嵌入项目自定义字体**；原始 ASS 的 `[Fonts]` 附件仍按既有语义保留。
  项目字体文件随 `/data/fonts/<projectId>/` 一起备份、迁移和下载；部署备份必须同时包含
  数据库与该目录，否则新环境预览会回退到默认/系统字体。详细设计/测试见
  `docs/PROJECT_FONTS.md`。

API：

- `GET /api/projects/{id}/fonts`（viewer）
- `POST /api/projects/{id}/fonts`（editor，multipart `file`）
- `GET /api/projects/{id}/fonts/{fontId}`（原文件）
- `GET /api/projects/{id}/fonts/{fontId}/sfnt`（解码后的 SFNT，供 JASSUB）
- `DELETE /api/projects/{id}/fonts/{fontId}`（editor，CSRF）

UI：文件 → “项目字体…”；显示名称、family/subfamily、格式、大小、上传者、校验和摘要，
viewer 只读。JASSUB 只在当前项目加载这些字体和合法内嵌附件。

### 前端界面（2026-12 改造）

- **登录与主题**：登录/项目选择页重做（`src/components/AuthGate.tsx`），品牌标识为内联
  SVG、无外部 CDN 资源；输入框文字/背景对比度 ≥ 4.5；密码可见性切换、错误 `role=alert`、
  加载态与键盘提交。深浅主题默认跟随 `prefers-color-scheme`，可手动切换并持久化
  （`subweb-theme`，`src/store/themeStore.ts`），登录页与菜单栏均有切换按钮。
- **项目海报墙与封面**：登录/刷新后无论项目数量都先进入响应式海报墙，用户点击后才加载
  编辑器；新建完成后直接进入新项目。owner/管理员可上传本地图片或从该项目已转码视频
  播放、逐帧选帧，二者统一进入支持拖动/缩放/重置的16:9裁剪器，输出1280×720 JPEG。
  服务端再次解码校验、标准化并按项目隔离保存；`GET/PUT /api/projects/{id}/cover`，
  `coverVersion` 驱动私有 immutable 缓存失效，删除项目时清理封面。浏览器不支持 H.264
  时自动使用 `GET /api/media/{assetId}/frame?ms=`（FFmpeg accurate_seek JPEG）选帧，
  不支持的浏览器也能完成同一时间轴与裁剪流程。
- **退出登录**：菜单栏右侧用户区与“文件 → 退出登录”调用真实 `POST /auth/logout`，
  随后完整清理当前项目状态（WS、HLS/JASSUB、字体缓存、水印 token、播放心跳、
  本地项目选择）并回到登录页；`editorStore` 用会话代际（epoch）保证退出/切换后
  旧异步响应不会写回状态（`src/store/sessionStore.ts`、`src/store/editorStore.ts`）。
- **返回项目画廊**：文件菜单提供“退出到项目画廊”，退出登录只保留在用户菜单；
  不再保留旧的切换项目弹窗。返回前 flush 未保存草稿，仍有冲突/保存失败时明确确认，
  然后清理 WS/HLS/JASSUB/字体/水印/播放状态并回到可搜索海报墙；EditorApp 以 epoch
  整体重挂载，旧项目组件全部卸载。remote 测试夹具只清理本次测试新增的项目。
- **转码硬件后端**： “文件 → 转码硬件后端…”展示四家后端（NVENC/QSV/VAAPI/CPU）的
  已探测/可用/不可用/实际使用/低功耗状态；管理员可触发真实逐后端探测并持久化设置，
  QSV 同时验证 normal 与 low_power。内置 NVIDIA / Intel QSV / AMD VAAPI 三家 Docker
  GPU 配置指导（驱动、Container Toolkit、`--gpus all`、`/dev/dri`、video/render 组、
  low_power），代码块带复制按钮（`src/components/HardwareDialog.tsx`、`GpuGuide.tsx`）。
- **项目字体 ZIP 导入**：字体对话框接受单字体或 .zip；ZIP 递归导入走
  `POST /projects/{id}/fonts/import-zip`，服务端递归遍历、逐项校验/去重/限额并返回
  成功/跳过/错误明细，带上传进度；mock 模式仅解析 ZIP 目录做演示并明确标注未真实解压
  （`src/services/zipListing.ts`、`fontImport.ts`）。
- **音频视图**：顶部时间标尺为独立命中区域，点击/拖动只移动播放头（seek 视频），
  绝不修改行起止；刻度随缩放自适应（100ms…10min 主/次刻度，纯函数
  `src/utils/ruler.ts`）。body 左键按住拖动 = 快速选区（按下点为起点、实时更新终点、
  反向拖动交换起止），每行红/蓝头尾竖线可拖动，当前行频谱转换为橙色并保留纹理；
  拖动到左右边缘会连续滚动，选行自动定位，连续播放时当前时间行浅蓝高亮。
  pointerup 合并为一次提交、pointercancel 恢复原值。波形视图为真实可用的
  min/max 峰值显示（5s 有界瓦片 + LRU，`src/media/waveform.ts`），与频谱共享
  缩放/滚动/播放/选区；长视频不整体加载 PCM，未来可无缝切换到后端波形瓦片端点。
- **样式管理**：字幕 → “样式管理…”（`src/components/StylesDialog.tsx`）在线编辑
  ASS V4+ 全部字段（四类颜色带取色器与 alpha、九宫格对齐、编码表等），保存走
  `replace-styles` Mutation 真实持久化（mock 与 remote 同一 operations 管道），
  JASSUB 预览 150ms 节流自动刷新；删除被引用样式被拒绝并支持重映射，重命名
  同步更新引用行；viewer 只读；字体名使用可搜索、可键盘操作的 combobox 复用项目
  字体 family，同时保留任意手动 ASS 字体名；项目默认中/外文样式在此配置。
- **成员面板**：工具栏右侧在线头像区可点击（`src/components/MembersDialog.tsx`），
  显示在线/正在编辑行；owner 可搜索用户目录（管理员）或精确用户名邀请、调整
  owner/editor/viewer 角色、移除成员；最后一名 owner 保护前后端双重强制；
  viewer/editor 只读；项目切换/退出时面板随之关闭。
- **编辑历史与单步回溯**：顶部“已保存”状态可点击，打开“编辑历史”
  （`src/components/EditHistoryDialog.tsx`）——与“项目安全与审计”完全不同的
  页面/数据源（operations 编辑管道，不是审计）。按步骤显示操作者、精确时间、
  动作摘要与字段级 before → after，支持按操作者/动作筛选与分页；每步可
  “回溯此操作”：带行版本/存在性冲突检查（之后有修改则拒绝，绝不静默覆盖），
  回溯本身生成新记录、历史只增不删。mock 全功能可用；remote 的明细 payload
  与回滚端点契约见 `docs/FRONTEND_BACKEND_HANDOFF.md` 第 7 节。
- **全局设置（仅管理员）**：用户菜单 → “全局设置（管理员）…”或 `#/settings` 打开
  全屏工作区（`src/components/GlobalSettingsPage.tsx`），非管理员无入口、直接访问显示
  安全提示。四个标签：用户管理（真实 `GET/POST /api/users`、`PATCH/DELETE /users/{id}`：
  创建/搜索/禁用启用/删除/重置密码/授予撤销管理员，最后可用管理员保护）、转码硬件后端与
  转码档位（与弹窗复用同一 Panel，全局一份状态）、对象存储。项目切换/退出登录自动关闭。
- **对象存储与浏览器直传**：管理员在全局设置配置 S3 兼容存储（endpoint/region/bucket/
  path-style/密钥 write-only 不回显/前缀/私有 bucket/CDN base），带校验、测试连接与
  HTTPS/CORS/CSP 部署指导；项目创建向导与“媒体与转码档位”中 owner 可选择
  本地/对象存储（只影响新媒体，迁移需后端任务）。对象存储项目走浏览器分片直传
  （`src/services/directUpload.ts`：initiate → 预签名分片 → 受限并发 PUT 记 ETag →
  complete 入队；进度/重试/取消 abort；密钥绝不下发），真实后端已实现 S3 分片直传、
  Worker offload 与签名播放；mock 演示完整状态机并标注“未连接 S3”。详见
  `docs/OBJECT_STORAGE.md`。
- **统一弹窗**：所有对话框复用 `DialogShell`（圆角/阴影/间距/按钮层级、header/body/footer、
  Escape 与遮罩关闭、焦点管理与焦点返回、aria 语义）；转码档位页改为 grid 布局并修复
  全部输入框/textarea 横向溢出（1280×720、1920×1080 与窄窗口均有 Playwright 断言）。

### 转码硬件探测与设置

- `GET /transcoder/hardware` 返回四家后端（nvenc/qsv/vaapi/cpu）、最近真实探测时间、QSV
  low_power 与最近任务实际后端；未探测为 `probed=false, available=null`。
- `POST /transcoder/probe`（管理员 + CSRF）逐后端执行真实单帧编码；QSV 同时探测普通与
  `-low_power 1`。单个失败写入 `detail`，整体仍 200，不把显式后端静默替换为 CPU。
- `PUT /transcoder/settings`（管理员 + CSRF）持久化到 `app_settings`；新任务在上传时把
  `TRANSCODER_BACKEND` 写入 `media_assets.transcoder_backend` 快照，运行中任务继续使用快照。
- 本机实测 QSV normal 与 low_power、VAAPI、libx264；NVENC 无硬件时返回不可用诊断。

### 编辑历史与单步回滚

- operations 保存客户端 `meta.summary`（最多 500 字符）与服务端计算的权威 `inverse`；
  payload 返回 `{forward,inverse}`，旧数组形状仍被前端兼容。
- `POST /projects/{id}/operations/{operationId}/revert` 事务校验 `baseRevision`、当前行版本、
  行存在性、说话人引用以及样式/重命名 forward 状态；任一不满足返回 409，绝不静默覆盖。
- 成功时逆操作作为一条新操作应用，revision+1，追加新历史并通过 WebSocket 广播；历史只增不删，
  同一新 `operationId` 幂等。覆盖文本/时间/增删行/说话人/合并/样式等逆操作。

### 对象存储（S3 / MinIO）

- 管理员全局设置与真实连接测试；secret 用 AES-256-GCM 加密保存，永不回显/写日志；
  生产 endpoint/CDN 必须 HTTPS（localhost 例外用于测试）。
- 浏览器 multipart 直传：服务端生成 key/uploadId、短时预签名分片 PUT、complete 后 HEAD
  校验大小并可选 SHA-256 校验，再入队；abort/过期清理残留分片。源文件不经过 Rust 上行。
- Worker 从 S3 下载源文件，完成后把 HLS/PCM/频谱/关键帧直接上传回 S3 并删除本地临时文件；
  local 项目路径与行为完全保留。
- 私有 bucket 播放：HLS playlist 由 Rust 仅做 URI 改写（不代理分片字节），分片/音频/频谱/
  关键帧用短时预签名 302 或 CDN URL；`audio-url` 返回字节范围，浏览器直接 Range 取 PCM。
- CSP 动态加入 endpoint/CDN 的精确 origin（`connect-src`/`media-src`），不用通配。
- 项目切换只影响新媒体；删除项目清理对象前缀；未完成直传由服务端清理。
- 详见 `docs/OBJECT_STORAGE.md`。

### 水印与项目审计

项目可分别启用可见 + 隐写水印和访问审计，创建时勾选，之后仅 owner/管理员可在
“文件 → 项目安全与审计…”修改；editor/viewer 只读。

- 可见水印为固定全视口、`pointer-events:none` 的平铺文字层，显示用户名/短 ID、项目名/
  短 ID、签发时间与会话短哈希；覆盖视频、表格、菜单和对话框，不进入 ASS 导出。
- 隐写层是独立 Canvas：每 16×16 设备像素单元用红/青 `alpha=0.008` 编码
  `SHA-256(token)` 前 128 bit + CRC16，红/蓝通道各变化约 2/255。12×12 单元组成
  192×192 像素超胞并整屏平铺，因此任意完整超胞都能取到全部 144 bit。服务端签发随机
  token 并持久化索引（绑定项目/用户/会话/签发/过期），客户端只拿到当前项目 token。
- owner 上传 PNG/JPEG 截图后，服务端在 `MAX_SCREENSHOT_PIXELS`/`MAX_SCREENSHOT_BYTES` 与
  解码超时限制内先按**原生像素**搜索像素偏移、整窗 stride 与码字相位/超胞旋转，
  返回用户、会话、签发/过期时间、图片 SHA-256、置信度与诊断。支持整幅缩放、像素偏移、
  JPEG 重编码，以及**至少 44 个可观测 bit 的任意裁剪**（例如 192×64 条带或
  256×256 的旧布局裁剪）；更低碎片、纯色和大面积遮挡会明确失败而不是猜人。
- 审计记录项目打开、媒体上传/激活/删除/重试/重转码/取消、播放 start/heartbeat/stop、ASS 导出、
  字体/成员/档位使用、设置变更和截图解码；字段含项目、用户、会话、动作、IP、脱敏 UA、
  目标、结果、metadata 与时间。关闭审计后停止新增但保留旧记录。
- 播放心跳每 30 秒；页面隐藏/关闭/项目切换/卸载时停止，服务端 120 秒无心跳或 12 小时
  总时长后使会话失效，断线不会无限播放。
- 所有新端点要求项目角色与 CSRF；token 签发 60 次/分钟、截图解码 10 次/分钟；原始 token
  不入库、不入日志。API 与算法细节见 `docs/WATERMARK_AUDIT.md`。

水印用于追责与威慑，**不阻止录屏、拍照、裁剪或转码**，不是 DRM。

### FFmpeg 预编译构建

Docker runtime 使用固定 **Jellyfin FFmpeg 8.1.3-2 bookworm amd64** deb
（SHA256 `75558a2282c6f6f3ce88dd10e87c4b4d3af4736a1a1c812a57c1c57f849b58f6`），构建时校验
SHA256，并检查 `h264_nvenc`、`h264_qsv`、`h264_vaapi`、`libx264` 与 `h264_qsv` 的
`low_power` 选项全部存在。包内自带 iHD/radeonsi VAAPI 驱动与 oneVPL 运行库；
NVIDIA 用户态驱动仍由宿主驱动 + NVIDIA Container Toolkit 提供，镜像不打包。
镜像设置 `FFMPEG_PATH=/usr/lib/jellyfin-ffmpeg/ffmpeg`、`FFPROBE_PATH=.../ffprobe`。

## 测试与验证

后端严格门槛（全部实际通过）：

```bash
cargo fmt --all -- --check
RUSTFLAGS="-D warnings" cargo check --workspace --all-targets --all-features
RUSTFLAGS="-D warnings" cargo test --workspace --all-features
cargo clippy --workspace --all-targets --all-features -- -D warnings
RUSTDOCFLAGS="-D warnings" cargo doc --workspace --all-features --no-deps
```

- Rust 单元/集成：ASS 语义往返、导入/编辑/导出、幂等、版本冲突、角色权限、CSRF、
  last-owner 保护、快照恢复、WebSocket presence/ping/operation、真实 FFmpeg 媒体
  （HLS/PCM/频谱/关键帧/鉴权/Range）、档位权限/快照/重转码、字体附件可用性、QSV
  low_power 真实编码与 fake-ffmpeg 失败/回退。
- 数据库矩阵：SQLite、PostgreSQL 16、MariaDB 11、MySQL 8 分别执行迁移与核心工作流：

```bash
# 使用空数据库；测试会执行迁移并创建测试管理员
TEST_POSTGRES_URL='postgres://postgres:testpass@127.0.0.1:15432/subweb' \
  cargo test --test postgres --all-features -- --nocapture
TEST_MYSQL_URL='mysql://root:testpass@127.0.0.1:13306/subweb' \
  cargo test --test mysql --all-features -- --nocapture
```

真实 QSV 硬件测试（没有 QSV 时请勿设置 `TEST_QSV`）：

```bash
TEST_QSV=1 RUST_LOG=info cargo test --test qsv --all-features -- --nocapture
```

- 前端：140 个 Vitest、56 个 mock Playwright、lint、typecheck、生产构建全部通过。
- JASSUB 几何/像素 Playwright（`?jassub-test=1`，合成时钟，不依赖 H.264）：
  3 个用例覆盖 worker/WASM 加载、真实像素、\pos/\move/\org/\clip/绘图/对齐、ABR 档位切换、
  CSS 黑边、DPR 1/2、track 更新与 PlayRes 缺失诊断：

```bash
SUBWEB_REMOTE_BASE=http://127.0.0.1:4173 \
  npx playwright test -c playwright.remote.config.ts tests/e2e-remote/jassub.spec.ts
```

- `tests/e2e-remote/jassub-backend.spec.ts`：真实后端创建项目、上传视频、等待 HLS 资产、
  在编辑器中加载 JASSUB 并断言 Canvas 真实红色像素与布局 PlayRes。
- `tests/e2e-remote/profiles.spec.ts`：管理员档位设置 UI、带宽文案、媒体档位选择；viewer
  只读。
- `tests/e2e-remote/project-fonts.spec.ts`：真实后端项目字体上传 → JASSUB 像素变化 →
  项目切换不串字体 → 删除后回退，另一项目字体不受影响。
- `tests/e2e-remote/watermark-audit.spec.ts`：真实 Chromium 截图经真实后端解码，覆盖
  PNG/JPEG/缩放/偏移、跨项目与跨用户隔离、关闭开关后不可检测、审计后台与 CSV。
- `tests/e2e-remote/features.spec.ts`：编辑历史明细含 before；真实单步回溯成功，后续修改时
  409 冲突且不覆盖。
- `tests/e2e-remote/storage-s3.spec.ts`：真实 Chromium + MinIO 分片直传、Worker offload、
  签名 HLS/音频/频谱播放。
- Rust `hardware.rs`：四后端真实探测、QSV low_power、管理员权限/CSRF、设置持久化与任务快照。
- Rust `font_zip.rs`：嵌套目录、混合文件、重复、损坏、加密、路径穿越、条目/解压/字节限制。
- Rust `history.rs`：summary/payload、文本/时间/增删行/说话人/样式回滚、幂等与 409 冲突。
- Rust `object_storage.rs`：真实 MinIO 设置/测试、浏览器等价 multipart、Worker、签名播放与清理。
- Rust `users_search.rs`：owner 非管理员最小字段搜索、权限与限流。
- 对象存储集成使用 MinIO `RELEASE.2025-04-22T22-12-26Z`（真实容器、私有 bucket、
  `MINIO_API_CORS_ALLOW_ORIGIN`）；Rust 与 Chromium 两套测试均完成直传 → Worker →
  签名播放。最终镜像 `subweb:local`（416MB，非 root 10001）在独立容器中跑完 21 个
  remote Playwright；容器内 `POST /transcoder/probe` 实测 QSV normal/low_power、VAAPI、
  CPU 可用，NVENC 因无 GPU 返回不可用。
- Rust `server/tests/security.rs`：开关权限、token 会话绑定、截图大小/像素/格式限制、
  合成 PNG/JPEG 解码、审计筛选/分页/CSV、关闭后保留旧记录与保留期清理。
- Rust `project_fonts_are_isolated_validated_and_cleaned_up`：两项目同文件名不同内容隔离、
  跨项目读/删 404、viewer 只读、非法/TTC/超大小/数量/容量、重复内容、删除项目目录清理。
- `tests/e2e-remote/session.spec.ts`：真实后端退出登录（会话失效并可重新登录）、
  硬件后端对话框（无探测接口时明确提示 + 三家 Docker 指导）、项目切换器。
- `tests/e2e-remote/features.spec.ts`：样式管理经 operations 管道真实持久化（服务端
  导出可见）、成员面板真实 API（邀请/角色/移除/最后 owner 保护）、编辑历史明细与
  真实单步回滚/后续修改冲突。
- `tests/e2e-remote/admin.spec.ts`：全局用户管理真实 CRUD（创建/禁用/删除/重置密码后真实
  登录/授予撤销管理员/最后管理员保护）、非管理员无入口且 #/settings 被拒绝、
  对象存储设置表单与项目存储选择真实可用。
- `tests/e2e-remote/styles-fonts.spec.ts`：专用临时项目上传两个字体后，用样式字体
  combobox 搜索/键盘选择、保存并经服务端导出验证。
- `tests/e2e-remote/isolation.spec.ts`：即使已有项目，helper 也必须新建并进入本测试项目。
- remote 夹具（`tests/e2e-remote/test.ts`）：每个测试前快照 users/projects/既有项目内容指纹，
  结束后先重试删除新增项目（含停止媒体任务），再删除新增用户，最后断言既有项目
  revision/媒体/字体/成员等指纹与用户集合完全恢复。任何测试禁止进入非专用项目。
- remote Playwright（登录、创建专用项目、编辑保存、刷新持久化、导出等；会真实写入
  users/projects，必须只对隔离测试实例执行，不要指向生产/工作实例）：

```bash
VITE_API_MODE=remote npm run build
DATA_DIR=./data PORT=8080 ADMIN_PASSWORD=test-pass-123 \
  WEB_DIR="$PWD/dist" ./target/release/subweb-server
SUBWEB_REMOTE_BASE=http://127.0.0.1:8080 \
SUBWEB_ADMIN_PASSWORD=test-pass-123 npm run e2e:remote
```

- 本机实测 GPU：`auto` 探测后选择 `qsv` 并完成真实 HLS；显式 `vaapi` 成功；显式 `cpu`
  成功；`h264_nvenc` 探测失败（宿主无 NVIDIA 设备），任务按预期失败并给出原因。
  没有 NVIDIA 硬件，未宣称 NVENC 实际编码通过；Docker GPU 透传未在本机验证。

### 本机 QSV normal / low_power 实测

- 宿主：Intel iHD 驱动 26.1.6，`/dev/dri/renderD128` 与 `card1` 可访问，`vainfo` 提供
  `VAProfileH264High : VAEntrypointEncSliceLP`；FFmpeg 8.1.1（宿主）与 Debian 5.1.9（镜像）
  均包含 `h264_qsv`，`ffmpeg -h encoder=h264_qsv` 显示 `-low_power` 选项。
- 用 640×360、25fps、4 秒的极短 H.264/AAC 测试片，分别设置
  `TRANSCODER_BACKEND=qsv QSV_LOW_POWER=on` 与 `off`，上传后跑完整
  ffprobe→PCM→RustFFT 频谱→HLS 流水线。两者均：
  - `state=ready`、`backend=qsv`；
  - `qsvLowPowerUsed=true` / `false`（状态 API、`ready.json` 与 `media_assets` 一致）；
  - `ffprobe` 得到 4.000s、640×360、25fps、100 帧，HLS 切片 3s+1s、ENDLIST。
- 实际 QSV 参数核心为（低功耗时多 `-low_power 1`）：

```text
-c:v h264_qsv -preset veryfast -pix_fmt nv12 [-low_power 1]
-b:v:0 800k -maxrate:v:0 880k -bufsize:v:0 1600k
-c:a aac -b:a 192k -ac 2
-f hls -hls_time 3 -hls_segment_type fmp4 -var_stream_map v:0,a:0,name:360p
```

- 没有测量 CPU/GPU 封装功耗瓦数，因此**不宣称节电比例**；只确认低功耗编码路径被真实采用。
  NVENC 无硬件仍探测失败并明确失败，不伪造通过。QSV `on` 不支持时（fake-ffmpeg 测试）
  返回错误而非静默降级；`auto` 会回退普通 QSV。

严格模式结果：项目代码的编译器、Clippy、rustdoc、测试与 release 构建均无警告/错误。
运行时日志中的 `sqlx::query slow statement ...` 是 SQLx 对迁移语句的运行时提示，不是编译警告；
第三方依赖自身若产生警告会原样列出，不做“零警告”伪称。

## 备份与升级

- SQLite：备份整个 `/data`（`app.db` + `media/`）；WAL 模式下建议停止实例或使用
  `sqlite3 app.db ".backup"`。
- 外部数据库：数据库备份与 `/data/media` 分开备份，两者需要保持同一时间点。
- 升级：先运行同一镜像的 `APP_ROLE=migrate`，确认迁移成功后再切换 web/worker；
  回滚前先备份数据库与媒体，旧版本不会自动降级迁移。
- 生成的 `initial-admin.txt`、`SECRET_KEY` 和数据库凭据不要提交到版本库。

## 已知限制（诚实边界）

- JASSUB/libass 已真实接入，支持完整 ASS 样式/override；项目自定义字体按项目隔离并可
  上传/下载/删除。仅内嵌且可解码的 ASS 字体附件可用，文件名引用/损坏附件会明确提示并
  回退默认字体。TTC/OTC 集合字体当前不支持并明确拒绝。项目字体不会嵌入导出 ASS，
  必须随 `/data` 一起备份。
- 媒体上传通过“文件 → 媒体与转码档位…”完成，支持档位选择、媒体版本切换/删除与重新转码。
  本地上传保留真实文件名用于展示，磁盘路径仍使用受控的 `source.{ext}`；HLS 控制栏可选择
  自动 ABR 或 master 中实际提供的档位，切换档位不重载媒体、不重置字幕。本地上传使用 XHR
  显示真实字节/百分比进度，默认上限 64 GiB（`MAX_UPLOAD_BYTES`）；超限、断连和解析失败会
  清理临时 UUID 目录。上传字节进度与后台处理进度分开显示；处理阶段（分析/频谱/转码）
  按真实 FFmpeg/频谱工作量映射百分比，remote 模式约每 0.75 秒轮询刷新，终态自动停止。
  没有暂停/断点续传 UI。
- 本机 Playwright 使用 bundled Chromium，不含 H.264/AAC 专有解码器。HLS 元素/接口与
  JASSUB Canvas 像素已用合成时钟/静态帧验证；实际 H.264 视频帧播放需在 Chrome/Edge/Firefox
  及 Safari 原生 HLS 目标浏览器手工确认。多分辨率/ABR 字幕坐标已用 JASSUB 测试稿验证，
  不依赖视频解码。
- GPU 实机边界见上：QSV normal/low_power、VAAPI、CPU 已实测，NVENC 仅验证失败探测；
  未测得功耗瓦数，不宣称节电比例；不同发行版 FFmpeg 的硬件编码器可用性可能不同。
- 不做通用 Lua 自动化；自动化菜单提供“竖排文字…”（按 grapheme/shaping 拆分横排为竖排列，
  支持项目字体与回退、行内样式/移动/淡入淡出，复杂 shaping 可自动转矢量并在结果中给出
  warnings）。竖排块按源行有效 alignment/margin 或显式 `\pos/\move` 锚点整体定位，底部
  对齐不会从 `marginV` 继续向下展开；弹窗提供独立 JASSUB/libass 只读预览、九宫格整块对齐、
  可拖拽整块中心和 `centerX/centerY` 精确覆盖，并在 remote 模式以独立 HLS 视频作为真实
  画面背景。仍不支持卡拉 OK 逐字计时、可视化旋转/矢量
  裁剪、CRDT 同框逐字符合并；菜单中未实现项保持禁用/隐藏。
- 水印只用于追责威慑，不阻止录屏、拍照或裁剪，也不是 DRM；裁剪需保留至少 44 个
  可观测设备像素 bit，更低碎片、大面积遮挡或极端重编码可能使隐写码字无法恢复。
  审计与 token 解码均依赖服务端数据库和 `SECRET_KEY`。
- 对象存储切换只影响新上传，不自动迁移旧媒体；旧资产继续按原 backend 播放。CDN 模式假定
  CDN 自身完成鉴权；私有 bucket 无 CDN 时 HLS 分片/音频/频谱走短时预签名 302，playlist
  文本由 Rust 改写（不是媒体字节代理）。
- 对象存储测试使用 MinIO `RELEASE.2025-04-22T22-12-26Z`；生产 S3/CDN 的 CORS、生命周期
  和 HTTPS 证书需按提供商配置。未实测真实云厂商 S3/CDN。
- 单机 SQLite 适合单实例；拆分 web/worker 或水平扩容请改用外部数据库与共享媒体卷。
