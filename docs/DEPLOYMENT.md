# 部署运维

本文面向实例部署与维护人员，覆盖镜像构建、GPU、外部数据库、反向代理、备份恢复和排错。产品功能见 [README](../README.md)，实现细节见[技术参考](TECHNICAL.md)。

## 1. 运行形态

最简单的方式是单容器 `APP_ROLE=all`：同时提供 API、WebSocket、静态前端和一个媒体 Worker，默认使用 SQLite 和本地媒体目录。

需要更高媒体并发或滚动升级时可拆分：

```text
反向代理
   │
   ├─ subweb web    APP_ROLE=web     只提供 API/WS/静态资源
   └─ subweb worker APP_ROLE=worker  只领取媒体任务
          │
          ├─ PostgreSQL / MySQL / MariaDB
          └─ 共享 DATA_DIR 或 S3 对象存储
```

Web 和 Worker 必须使用同一数据库；本地存储模式下还必须挂载同一个 `DATA_DIR` 卷。对象存储模式仍需要共享数据库，但媒体产物不依赖共享本地卷。

当前镜像固定为 **Linux amd64**，因为内置的 Jellyfin FFmpeg deb 是 bookworm amd64 包。ARM64 需要另行提供兼容的 FFmpeg 构建和镜像。

## 2. 构建与发布

### 从源码构建

构建机需要：

- Docker + Compose v2。
- Node.js 22。
- Rust；`rust-toolchain.toml` 固定工具链，`scripts/build-image.sh` 会使用仓库内的 `.tools` 缓存。

```bash
cp .env.example .env
# 修改 .env 中的 SECRET_KEY
./scripts/build-image.sh
docker compose up -d
```

脚本执行 `cargo fmt/check/clippy/test/doc/release`、`npm build` 和 Docker 打包。它还会检查前端产物必须为 `remote` 模式，避免把 mock 演示放进生产镜像。

也可以把构建好的镜像迁移到运行机：

```bash
docker save subweb:local | gzip > subweb-linux-amd64.tar.gz
# 运行机：
gzip -dc subweb-linux-amd64.tar.gz | docker load
docker compose up -d
```

运行机只需要 Docker、`.env`、Compose 文件、持久卷和 GPU 宿主驱动；无需 Node.js、Rust 或宿主 FFmpeg。

### 发布检查

```bash
curl -fsS http://127.0.0.1:8080/health/ready
docker compose ps
docker compose logs --tail=100 subweb
```

`/health/live` 只检查进程存活；`/health/ready` 还检查数据库和数据目录。GPU 不可用不会让容器变成 unhealthy，转码能力通过管理界面和任务错误诊断。

## 3. GPU 转码

镜像包含固定版本 Jellyfin FFmpeg，带有 `h264_nvenc`、`h264_qsv`、`h264_vaapi`、`libx264` 和 QSV `low_power` 支持。宿主机仍需要正确的内核/用户态驱动和 Docker 设备透传。

### 通用行为

- `TRANSCODER_BACKEND=auto|nvenc|qsv|vaapi|cpu`，默认 `auto`。
- `auto` 会真实编码一帧进行探测；全部失败才回退 CPU。
- 显式指定 GPU 后端但探测失败时，任务失败并报告原因，不会静默使用 CPU。
- 启动后可在“文件 → 转码硬件后端…”触发重新探测；管理员也可在“全局设置 → 转码硬件后端”查看实际可用状态。
- 实际使用的后端记录在媒体资产，状态栏和媒体管理页可见。

### NVIDIA NVENC

宿主机安装 NVIDIA 驱动和 NVIDIA Container Toolkit，确认：

```bash
nvidia-smi
docker info | grep -i nvidia
```

使用覆盖文件启动：

```bash
docker compose -f compose.yaml -f compose.nvidia.yaml up -d
```

`compose.nvidia.yaml` 使用 `gpus: all`。如果驱动或 Toolkit 未安装，容器可能启动失败或探测不到 NVENC。

### Intel QSV / AMD VAAPI

确认宿主存在 `/dev/dri/renderD128`，并且运行容器的用户能访问 render 设备：

```bash
ls -l /dev/dri
getent group render video
```

使用：

```bash
docker compose -f compose.yaml -f compose.dri.yaml up -d
```

Compose 会加入 `video` 和 `render` 组。不同发行版的组 GID 可能不同；若页面仍显示不可用，进入容器检查：

```bash
docker compose exec subweb id
docker compose exec subweb ls -l /dev/dri
```

必要时用数字 GID 的 `group_add` 覆盖。Intel QSV 低功耗模式由 `QSV_LOW_POWER=auto|on|off` 控制；档位中的 `qsvLowPower` 可覆盖部署默认值。

AMD 用户通常使用 VAAPI；驱动、`/dev/dri` 与 render 权限要求相同。硬件编码是否可用最终以应用的真实探测结果为准。

### 编码参数

- 视频统一转为 BT.709；HDR/宽色域输入会做色调映射。
- 编码 preset 为 `fast`。
- 默认 HLS 分片 3 秒，所有档位共享 GOP 和切片边界。
- 音频默认 AAC 192 kbps、双声道。
- 档位按源分辨率裁剪，不放大源视频。

## 4. 数据库

### SQLite（默认）

```dotenv
DATABASE_URL=sqlite:////data/app.db
APP_ROLE=all
```

适合单实例。SQLite 启用 WAL、外键、busy timeout，并对写事务串行化/重试。不要把同一个 SQLite 文件同时挂给多个写入实例。

### PostgreSQL / MySQL / MariaDB

单实例也可以直接把 `DATABASE_URL` 指向外部数据库：

```dotenv
DATABASE_URL=postgres://subweb:password@db:5432/subweb
# 或
DATABASE_URL=mysql://subweb:password@db:3306/subweb?charset=utf8mb4
```

拆分示例使用 PostgreSQL：

```bash
export POSTGRES_PASSWORD='change-me'
export ADMIN_PASSWORD='initial-admin-password'
docker compose -f compose.external-db.yaml run --rm migrate
docker compose -f compose.external-db.yaml up -d
```

`compose.external-db.yaml` 已包含数据库、迁移、Web、Worker 和共享媒体卷。它直接使用本地 `subweb:local` 镜像，不会在容器内编译源码，因此运行前必须先在构建机完成镜像构建或 `docker load`。MySQL/MariaDB 可按相同角色自行编写 Compose 服务；应用侧只需要正确的 `DATABASE_URL`。

应用在所有角色启动时都会检查迁移，但生产升级建议先单独执行一次 `APP_ROLE=migrate`，确认成功后再滚动 Web/Worker。

## 5. 对象存储

管理员在“全局设置 → 对象存储”配置 S3 兼容服务，不需要在环境变量里写 access key：

- endpoint、region、bucket、路径前缀。
- path-style（MinIO 通常开启）。
- 私有 bucket；可选 CDN base URL。
- access key / secret key 只写不回显，服务端使用 `SECRET_KEY` 派生密钥加密保存。
- 先使用“测试连接”，再为项目选择对象存储。

要求：

- 浏览器能访问 endpoint 或 CDN。
- bucket CORS 允许项目 origin 的 `GET/PUT/HEAD/POST` 和必要请求头。
- 生产使用 HTTPS；localhost 测试可用 HTTP。
- CDN 模式由 CDN 自己完成鉴权，私有 bucket 无 CDN 时使用短时预签名 URL。
- 切换存储只影响新上传，不迁移旧资产。

分片直传、对象布局和 CORS 示例见 [OBJECT_STORAGE.md](OBJECT_STORAGE.md)。

## 6. 反向代理与 HTTPS

推荐由 Nginx、Caddy 或 Traefik 终止 TLS，再代理到容器 `8080`。Nginx 示例：

```nginx
server {
    listen 443 ssl http2;
    server_name subweb.example.com;

    client_max_body_size 0;
    proxy_request_buffering off;

    location / {
        proxy_pass http://127.0.0.1:8080;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_read_timeout 600s;
    }
}
```

对应生产 `.env`：

```dotenv
COOKIE_SECURE=true
TRUSTED_PROXY_HOPS=1
```

- `TRUSTED_PROXY_HOPS` 必须与实际代理层数一致；只有位于受信代理之后才读取 `X-Forwarded-For`。
- 同源 WebSocket 默认接受；跨域前端需要配置 `ALLOWED_ORIGINS`。
- 本地直连 HTTP 时 `COOKIE_SECURE` 保持 `false`，否则浏览器不会发送登录 Cookie。
- 代理必须允许 WebSocket Upgrade，并关闭大文件请求缓冲或提高超时。
- 如果对象存储/CDN 与站点不同源，按存储文档配置 CORS，不要用通配放宽 CSP。

## 7. 配置参考

完整示例见 [.env.example](../.env.example)。常用默认值：

### 网络与进程

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `PUBLISH_PORT` | `8080` | Compose 发布端口，仅 Compose 使用 |
| `PORT` | `8080` | 容器内监听端口 |
| `BIND_ADDR` | `0.0.0.0:$PORT` | 覆盖完整监听地址时使用 |
| `APP_ROLE` | `all` | `all`、`web`、`worker`、`migrate` |
| `DATA_DIR` | `/data`（镜像） | 数据库、媒体、字体、封面和临时目录 |
| `WEB_DIR` | `/app/dist`（镜像） | 前端静态资源目录 |
| `RUST_LOG` | `info` | 日志过滤 |
| `LOG_FORMAT` | 文本 | 设置为 `json` 输出结构化日志 |

### 安全与会话

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `SECRET_KEY` | 临时随机 | 生产必填；会话签名和敏感配置加密 |
| `ADMIN_USERNAME` | `admin` | 首次启动管理员用户名 |
| `ADMIN_PASSWORD` | 随机 | 留空时写 `/data/initial-admin.txt` |
| `COOKIE_SECURE` | `false` | HTTPS 部署必须设为 `true` |
| `SESSION_TTL_SECS` | `604800` | 会话有效期，默认 7 天 |
| `ALLOWED_ORIGINS` | 空 | 额外允许的 WebSocket 来源，逗号分隔 |
| `TRUSTED_PROXY_HOPS` | `0` | 受信反向代理层数 |

### 媒体与转码

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `TRANSCODER_BACKEND` | `auto` | `auto/nvenc/qsv/vaapi/cpu` |
| `QSV_LOW_POWER` | `auto` | `auto/on/off` |
| `WORKER_CONCURRENCY` | `1` | 并行媒体任务数 |
| `HLS_SEGMENT_SECS` | `3` | HLS 切片秒数，限制在 2–10 |
| `MEDIA_TIMEOUT_SECS` | `7200` | 单个媒体任务超时 |
| `MAX_UPLOAD_BYTES` | 64 GiB | 本地上传上限 |
| `MAX_LINES` | `50000` | 单项目字幕行上限 |
| `MAX_SPEAKER_NAME` | `100` | 说话人名称最大字符数 |
| `FFMPEG_PATH` | 镜像固定值 | 默认 `/usr/lib/jellyfin-ffmpeg/ffmpeg` |
| `FFPROBE_PATH` | 镜像固定值 | 默认 `/usr/lib/jellyfin-ffmpeg/ffprobe` |

### 字体

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `MAX_FONT_BYTES` | 20 MiB | 单字体文件上限 |
| `MAX_PROJECT_FONTS` | `50` | 单项目字体数量 |
| `MAX_PROJECT_FONT_BYTES` | 100 MiB | 单项目字体总容量 |
| `MAX_FONT_ZIP_BYTES` | 128 MiB | 字体 ZIP 上传上限 |
| `MAX_FONT_ZIP_ENTRIES` | `1000` | ZIP 条目上限 |
| `MAX_FONT_ZIP_UNCOMPRESSED_BYTES` | 512 MiB | ZIP 解压总量上限 |

### 水印、审计与对象存储

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `WATERMARK_TOKEN_TTL_SECS` | `86400` | 隐写 token 有效期 |
| `MAX_SCREENSHOT_BYTES` | 25 MiB | 水印截图上传上限 |
| `MAX_SCREENSHOT_PIXELS` | `40000000` | 截图解码像素上限 |
| `SCREENSHOT_DECODE_TIMEOUT_SECS` | `10` | 水印解码超时 |
| `AUDIT_RETENTION_DAYS` | `90` | 访问审计保留天数 |
| `S3_REQUEST_TIMEOUT_SECS` | `30` | S3 请求超时 |
| `S3_PRESIGN_TTL_SECS` | `900` | 预签名有效期，限制在 30–3600 秒 |
| `MULTIPART_PART_SIZE` | 8 MiB | 分片大小，最小 5 MiB |
| `MULTIPART_UPLOAD_TTL_SECS` | `86400` | 未完成直传保留时间 |
| `SEED_DEMO` | `false` | 演示环境种子数据，生产不要开启 |

`S3_*` 与 multipart 参数只控制行为；存储连接信息在管理员 UI 中配置。

## 8. 备份与升级

### 需要备份的内容

- SQLite：整个 `/data`，包括 `app.db`、`media/`、`fonts/`、`covers/`。WAL 模式下建议停容器后复制，或使用 SQLite backup。
- 外部数据库：`pg_dump`、`mysqldump` 或 MariaDB 等价工具。
- 本地媒体模式的 `/data`；对象存储模式的整个 bucket/前缀。
- 字体和封面即使媒体在对象存储中也仍在 `/data`。
- 保存 `.env` 中的 `SECRET_KEY`；更换密钥会导致会话和加密的 S3 配置不可用。

示例（SQLite 卷，停实例后打包）：

```bash
docker compose stop subweb
docker run --rm \
  -v subweb-data:/data:ro \
  -v "$PWD":/backup \
  alpine tar czf /backup/subweb-data.tar.gz -C /data .
docker compose start subweb
```

卷名以实际 Compose 项目为准。恢复时先停止实例，清空目标卷后解包，再启动。

### 升级

1. 完成数据库、媒体、字体、封面和对象存储备份。
2. 部署新镜像；先运行迁移角色：

   ```bash
   docker compose run --rm -e APP_ROLE=migrate subweb
   ```

   外部数据库 Compose 使用：

   ```bash
   docker compose -f compose.external-db.yaml run --rm migrate
   ```

3. 检查迁移日志，然后更新 Web/Worker。
4. 轮询 `/health/ready`，再检查登录、HLS 播放、音频试听和一次转码探测。

数据库迁移不保证可逆。回滚应用前必须确认旧版本能读取当前 schema，否则应同时恢复备份的数据库。

## 9. 容量与性能

- 音频试听 PCM 为 48 kHz × 双声道 × s16，约 **192 KB/s，约 659 MiB/小时（约 691 MB/小时）**。这是每个媒体资产持续占用的本地磁盘或对象存储成本。
- HLS 体积取决于档位、源长度和内容复杂度；内置档位按给定码率上限估算。保留多个媒体版本会成倍增加产物。
- 对象存储模式可以去掉服务端上行和本地媒体容量压力，但 Worker 仍会短暂下载源文件。
- `WORKER_CONCURRENCY` 受 CPU/GPU、内存、磁盘和同时上传人数限制；CPU 转码尤其不建议盲目调高。
- 多个 Worker 需要外部数据库；使用本地存储时还必须共享同一 `DATA_DIR` 文件系统。

## 10. 故障排查

**容器 unhealthy**

```bash
docker compose ps
docker compose logs --tail=200 subweb
curl -v http://127.0.0.1:8080/health/ready
```

检查数据库 URL、`/data` 权限、磁盘空间和 `SECRET_KEY`。镜像以 UID/GID `10001` 运行，绑定宿主机目录时需要对应权限。

**登录后立刻掉线**

使用 HTTP 却设置了 `COOKIE_SECURE=true`，或反向代理没有正确传递协议/Host。检查 Cookie 属性和 `TRUSTED_PROXY_HOPS`。

**上传大文件失败**

同时检查应用 `MAX_UPLOAD_BYTES`、反向代理的 `client_max_body_size`、代理超时和磁盘空间。对象存储项目应确认 CORS 允许分片 PUT 和 `ETag` 响应头。

**硬件转码不可用**

先在管理界面执行真实探测。NVIDIA 检查驱动/Toolkit 和 `--gpus all`；Intel/AMD 检查 `/dev/dri` 和 video/render 组。显式设置 `cpu` 可验证媒体链路本身是否正常。

**对象存储能测试但不能播放**

检查 bucket 是否私有、预签名 endpoint 是否浏览器可达、CORS、CDN 鉴权，以及 HTTPS 证书。CDN 模式下预签名不会再由应用负责。

**字体不生效**

确认字体已加入当前项目并在样式编辑器中选择 family 名称；ASS 文件名引用和损坏附件会回退默认字体。TTC/OTC 集合字体不支持。

**升级后旧媒体听感或频谱仍旧**

媒体产物是版本化快照，不随应用升级自动重生成。对需要升级的媒体执行“用所选档位重新转码”。没有 `audio.json` 的旧资产按 16 kHz 单声道兼容读取。
