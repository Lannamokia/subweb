# subweb

面向字幕组听译协作的 Aegisub 风格 Web 工作台。项目以已经打好时间轴的 ASS 为起点，让时轴、翻译、特效和校对在同一份稿件上工作，同时提供多码率 HLS 预览、预生成频谱、项目字体、成员协作、编辑历史和访问审计。

应用使用 React + TypeScript 构建编辑界面，Rust/Axum 提供 API、协作与媒体流水线。正式镜像默认使用 SQLite，也支持 PostgreSQL、MySQL 和 MariaDB；媒体可由本机存储或 S3 兼容对象存储承载。

## 主要能力

- **接近 Aegisub 的编辑体验**：视频、频谱/波形、字幕表格、编辑框和属性行布局；行选择、时间轴拖动、关键帧跳转和常用快捷键参考 Aegisub。
- **中/外文协作**：项目创建时从未上传的 ASS 中读取样式，并指定中文、外文默认样式；可复制单行空轴，也可按时间配对或按样式识别自动补全另一语言行。
- **媒体预览**：后台上传并转码为多档 HLS，播放器支持自动 ABR 和手动档位切换；视频字幕由 JASSUB/libass 按实际播放尺寸渲染。
- **听译音频**：频谱瓦片由后台预生成；试听与波形使用 48 kHz 双声道 PCM，支持选区、当前行、前后 500ms 和到结尾播放。
- **多人协作**：成员角色、在线状态、正在编辑行提示、行版本冲突保护、断线重连、编辑历史和单步回溯。
- **项目资源隔离**：项目级自定义字体、ASS 内嵌附件、项目封面和媒体版本均按项目隔离。
- **安全与追踪**：项目可选可见水印、隐写水印和访问审计；水印用于追责威慑，不是 DRM。
- **部署灵活**：单容器快速启动，可选 NVIDIA NVENC、Intel QSV 或 AMD VAAPI 硬件转码，也可拆分 Web/Worker 并使用外部数据库和对象存储。

## 快速部署

### 前置条件

- Linux amd64 主机；当前内置 FFmpeg 包为 Debian bookworm amd64。
- Docker 与 Docker Compose v2。
- 从源码构建镜像还需要 Node.js 22 和 Rust；Rust 工具链版本由 `rust-toolchain.toml` 固定。

镜像不在容器内编译源码。`scripts/build-image.sh` 在宿主机完成格式检查、测试、前端构建和 Rust release 构建，再把产物装入运行时镜像，因此重复构建可以复用 Cargo/npm 缓存。

### CPU 单容器

```bash
cp .env.example .env
# 编辑 .env，至少替换 SECRET_KEY：
# SECRET_KEY=$(openssl rand -hex 32)

./scripts/build-image.sh
docker compose up -d
curl http://127.0.0.1:8080/health/ready
```

打开 `http://127.0.0.1:8080`。默认端口可通过 `.env` 的 `PUBLISH_PORT` 修改。

首次启动且用户表为空时：

- 设置了 `ADMIN_PASSWORD`：使用该密码登录 `ADMIN_USERNAME`（默认 `admin`）。
- 未设置 `ADMIN_PASSWORD`：随机密码写入容器内 `/data/initial-admin.txt`，权限为 `0600`。

```bash
docker compose exec subweb cat /data/initial-admin.txt
# 登录后删除该文件
docker compose exec subweb rm -f /data/initial-admin.txt
```

生产环境必须显式设置稳定的 `SECRET_KEY`。如果留空，服务会生成进程内临时密钥，重启后所有会话失效。

### 把镜像带到另一台机器

宿主机架构一致时，可以导出已经构建好的镜像：

```bash
docker save subweb:local | gzip > subweb-linux-amd64.tar.gz
# 复制镜像、compose 文件和 .env 到目标机器后：
gzip -dc subweb-linux-amd64.tar.gz | docker load
docker compose up -d
```

目标机器仍需准备 Docker、数据卷和所选 GPU 的宿主驱动；不需要 Rust 或 Node.js。

### GPU 转码

应用会真实探测可用的硬件编码器；`TRANSCODER_BACKEND=auto` 时依次尝试 NVENC、QSV、VAAPI，全部不可用才回退 `libx264`。显式指定不可用的后端时任务会失败并给出原因，不会静默改回 CPU。启动后可在“文件 → 转码硬件后端…”重新探测并查看结果。

**NVIDIA**

宿主安装 NVIDIA 驱动和 NVIDIA Container Toolkit，然后：

```bash
docker compose -f compose.yaml -f compose.nvidia.yaml up -d
```

**Intel QSV / AMD VAAPI**

宿主需要暴露 `/dev/dri`，运行用户必须能访问 render 设备：

```bash
docker compose -f compose.yaml -f compose.dri.yaml up -d
```

QSV 低功耗模式由 `QSV_LOW_POWER=auto|on|off` 控制，也可在转码档位中覆盖。完整的驱动检查、权限和排错说明见 [部署运维](docs/DEPLOYMENT.md#3-gpu-转码)。

### 外部数据库与 Web/Worker 拆分

SQLite 适合单实例。需要水平拆分 Web/Worker 或提高写入并发时，使用 PostgreSQL、MySQL 或 MariaDB，并把 `DATABASE_URL` 指向数据库服务。

仓库提供了一个 PostgreSQL + 独立 Web/Worker 的示例：

```bash
export POSTGRES_PASSWORD='change-me'
export ADMIN_PASSWORD='change-me-too'
docker compose -f compose.external-db.yaml run --rm migrate
docker compose -f compose.external-db.yaml up -d
```

Web 与 Worker 必须共享媒体卷；对象存储模式下媒体产物可以直接写入 S3 兼容存储。详细配置见 [部署运维](docs/DEPLOYMENT.md)。

## 首次使用

1. 登录后先进入项目画廊。即使只有一个项目，也会停留在画廊，点击封面后才进入编辑器。
2. 选择“新建项目（导入 ASS）”上传稿件，确认解析出的样式，并指定中文默认样式和外文默认样式。
3. 项目创建时可上传媒体并选择转码档位，也可稍后通过“文件 → 媒体与转码档位…”添加。
4. 在“文件 → 项目字体…”上传项目专用字体，可接受单个字体或 ZIP 压缩包；服务端会递归查找并校验字体文件。
5. 在“文件 → 成员与在线状态…”邀请成员并设置 `owner/editor/viewer` 角色。
6. 进入编辑器后即可处理时间轴、翻译、样式和字幕预览。

媒体处理不会阻塞字幕编辑。上传完成后会依次执行探测、关键帧索引、PCM/频谱生成和 HLS 转码；状态和真实进度显示在媒体面板和编辑器状态栏。

## 日常编辑

- **保存**：顶部状态显示“已保存 / 未保存更改 / 保存中… / 保存出错”。`Ctrl+S` 或 `F2` 立即提交；导出前确认状态为“已保存”。
- **项目画廊**：“文件 → 退出到项目画廊”返回项目墙；退出登录只放在右侧用户菜单。
- **空轴与双语行**：右键或“字幕”菜单可复制中文/外文样式空轴，也可补全选中行或整个项目的配对空轴。配对优先使用项目默认样式，同时保留起止时间配对回退。
- **时间轴**：点击或拖动频谱/波形设定选区；拖动行首尾红蓝线调整起止；拖动到面板边缘会自动滚动。选中字幕后时间轴自动定位，`Space` 播放当前行，`Ctrl+P` 全局播放/暂停。
- **样式与字体**：字幕 → “样式管理…”可在线新增或编辑 ASS 样式；文件 → “项目字体…”管理项目字体。项目字体不会嵌入导出的 ASS，最终压制需要另外带走字体文件。
- **竖排文字**：自动化 → “竖排文字…”按图形簇和复杂排版拆分选中行，可设置九宫格位置、拖动整块中心、调整字距并用真实视频预览。
- **编辑历史**：点击顶部“已保存”或查看 → “编辑历史（单步回溯）…”查看每个操作者、每一步的字段变化并单步回溯；后续修改冲突时会拒绝覆盖。
- **项目安全**：owner 可在“文件 → 项目安全与审计…”开启可见/隐写水印和访问审计。隐写水印需要截图保留足够多的完整编码片段才能解析。
- **管理员设置**：管理员通过用户菜单进入“全局设置”，管理用户、转码硬件、转码档位和对象存储。项目成员和项目级设置仍在项目内维护。

各岗位的完整流程、交接清单和快捷键见[字幕组岗位手册](docs/role-guides/README.md)。

## 常用配置

完整参数和取值说明见 [部署运维](docs/DEPLOYMENT.md#7-配置参考)。

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `PUBLISH_PORT` | `8080` | Compose 发布到宿主机的端口 |
| `SECRET_KEY` | 无 | 生产必填；用于会话和对象存储密钥加密 |
| `ADMIN_USERNAME` | `admin` | 初始管理员用户名 |
| `ADMIN_PASSWORD` | 随机生成 | 初始管理员密码；留空时写入 `/data/initial-admin.txt` |
| `DATABASE_URL` | `sqlite:////data/app.db` | SQLite、PostgreSQL、MySQL/MariaDB 连接串 |
| `APP_ROLE` | `all` | `all`、`web`、`worker` 或 `migrate` |
| `TRANSCODER_BACKEND` | `auto` | `auto`、`nvenc`、`qsv`、`vaapi`、`cpu` |
| `WORKER_CONCURRENCY` | `1` | 同时执行的媒体任务数 |
| `MAX_UPLOAD_BYTES` | 64 GiB | 单个媒体上传上限 |
| `COOKIE_SECURE` | `false` | 使用 HTTPS 时设为 `true` |

## 备份与升级

- **SQLite**：停止实例后备份整个 `/data`，至少包含 `app.db`、`media/`、`fonts/` 和 `covers/`。
- **外部数据库**：数据库与 `/data` 媒体目录分别备份，并保证处于同一时间点。
- **对象存储**：数据库、S3 bucket 和 `/data` 中的字体/封面都需要备份。
- **升级**：先备份，再用同一镜像执行 `APP_ROLE=migrate`，确认迁移成功后再切换 Web/Worker 容器。数据库迁移不保证可逆，回滚前必须保留旧库和媒体备份。

详细步骤见 [部署运维](docs/DEPLOYMENT.md#8-备份与升级)。

## 本地开发

前端默认进入 mock 演示，不需要后端：

```bash
npm install
npm run dev
npm run lint
npm run typecheck
npm test
npm run e2e
```

连接本地 Rust 后端：

```bash
export CARGO_HOME="$PWD/.tools/cargo" RUSTUP_HOME="$PWD/.tools/rustup"
export PATH="$PWD/.tools/cargo/bin:$PATH"
cargo run --bin subweb-server
```

另开一个终端运行 remote 前端；Vite 已代理 `/api` 和 `/ws`：

```bash
VITE_API_MODE=remote npm run dev
```

生产构建由后端直接提供静态资源：

```bash
VITE_API_MODE=remote npm run build
WEB_DIR="$PWD/dist" ./target/release/subweb-server
```

`VITE_API_MODE=remote` 是构建默认值；运行时可设置 `localStorage['subweb-service']='remote'` 或 `'mock'` 强制切换。Docker 生产镜像只接受 remote 构建，Dockerfile 会拒绝 mock 前端产物。

后端完整门槛：

```bash
cargo fmt --all -- --check
cargo clippy --workspace --all-targets --all-features -- -D warnings
cargo test --workspace --all-features
cargo doc --workspace --all-features --no-deps
```

真实 GPU、数据库矩阵和 remote Playwright 需要额外环境变量，详见 [技术参考](docs/TECHNICAL.md#17-测试)。

## 文档

**使用与部署**

- [字幕组岗位手册](docs/role-guides/README.md)：片源、时轴、翻译、特效、校对、压制的工作流与快捷键。
- [部署运维](docs/DEPLOYMENT.md)：GPU、外部数据库、对象存储、反向代理、备份升级和排错。

**当前实现**

- [技术参考](docs/TECHNICAL.md)：架构、数据模型、ASS 语义、协作协议、媒体流水线、安全边界与测试。
- [对象存储](docs/OBJECT_STORAGE.md)：S3/MinIO 配置、浏览器直传和签名播放。
- [水印与审计](docs/WATERMARK_AUDIT.md)：可见/隐写水印算法、解码条件与审计记录。
- [项目字体](docs/PROJECT_FONTS.md)：字体隔离、校验、ZIP 导入和 JASSUB 加载。
- [JASSUB 渲染](docs/JASSUB_RENDERING.md)：libass 预览、PlayRes 和多分辨率几何。
- [QSV 实测记录](docs/QSV_LOW_POWER_EVIDENCE.md)：低功耗编码证据。
- [前后端交接](docs/FRONTEND_BACKEND_HANDOFF.md)：部分扩展接口的契约细节。

[实施规划](IMPLEMENTATION_PLAN.md) 保留为项目历史设计记录，不一定反映当前实现；以本文、技术参考和代码为准。

## 许可证

项目代码以 MIT 许可证发布，第三方组件与字体许可见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) 和 [LICENSE](LICENSE)。
