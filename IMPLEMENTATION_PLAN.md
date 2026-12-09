# Aegisub 风格听译协作 Web 应用：实施规划

> **历史文档。** 本文保留立项时的设计、阶段计划和验收假设，部分内容已被后续实现取代。当前功能与行为以 [README](README.md)、[技术参考](docs/TECHNICAL.md) 和代码为准。

## 1. 目标与交付边界

实现一个桌面浏览器优先的听译协作应用。用户上传已打轴的 ASS 和视频后，可以在接近 Aegisub 3.4 的界面中编辑字幕、标注说话人、查看预生成频谱、播放视频及选区音频，与同组成员实时协作，并导出可继续用于原工作流的 ASS。最终提供一个默认使用 SQLite、可切换 MySQL/MariaDB/PostgreSQL 的 Docker 镜像。

首个版本必须完成：

- 项目、成员、登录和权限；ASS 导入、编辑、自动保存、历史记录和导出。
- 完整解析 ASS Style、Dialogue、Comment、Actor、Script Info、附件及未知区段的保留。
- 创建项目时指定“中文默认样式”和“外文默认样式”；快速复制当前单条时间轴为空白文本行，并套用其中一种样式。
- Aegisub 风格视频区、频谱区、编辑框、字幕表格、菜单、工具栏、选择模型和上下文快捷键。
- 原版 Actor 字段及说话人列；额外提供横向说话人标签条，支持点击和拖拽标注。
- 上传后后台生成多码率 HLS、定位音频、关键帧索引和多级频谱数据；支持 NVENC、QSV、VAAPI，探测失败时回退 CPU。
- 多人 presence（在线状态）、行级编辑提示、乐观并发控制、断线恢复和操作审计。
- 单镜像 CPU 快速部署；外部数据库和 GPU 通过环境变量、设备及容器运行时接入。

首版不做完整 Aegisub 功能移植。通用 Lua 自动化、卡拉 OK 逐字计时、可视化旋转/矢量裁剪、完整排版工具箱、时间码后处理、拼写检查等列为后续功能。自动化菜单已提供“竖排文字…”（grapheme/shaping 拆分、项目字体回退、行内标签保留、复杂 shaping 可转矢量并给出 warnings）；菜单中未实现的项目应隐藏或明确禁用，不允许出现无响应按钮。

## 2. 默认假设（执行时按此实现，产品负责人可后续调整）

1. 视频是上传后的点播文件，不是直播。采用“上传后一次性后台转码”，不在每个用户播放时重复转码。
2. 协作粒度为字幕行，不做多人同一文本框内逐字符 CRDT。相同行的并发修改通过版本号检测并提示冲突，不能静默覆盖。
3. 中文/外文样式不根据名称或文字自动猜测。导入后展示解析出的样式，由项目创建者明确选择两个默认样式；可提供建议但不能替用户决定。
4. “复制空轴”表示：从单个源行复制开始/结束时间、Layer、Margin、Effect、Comment 和 Actor，插入源行之后，Text 置空，仅 Style 改为所选中文或外文默认样式。多选时该命令禁用，避免歧义。
5. 说话人沿用 ASS Actor 单值语义，一行最多一个说话人。标签颜色仅为 Web 项目元数据，导出时写回 Actor 文本。
6. 首个版本面向桌面 Chrome/Edge/Firefox，Safari 使用原生 HLS 作为兼容路径；手机仅保证只读查看，不作为听译编辑目标。
7. 默认部署是单个 Web 实例、一个 Worker、共享 `/data` 存储。SQLite 不用于多容器分布式写入；外部数据库和共享存储才允许拆分 Web/Worker。
8. GPU 驱动和 NVIDIA Container Toolkit 等宿主组件不由镜像提供。镜像包含 FFmpeg 和应用程序，宿主机负责驱动及设备透传。
9. 以语义一致导出为目标，不要求导出文件与原 ASS 字节完全相同；未知区段、附件和原始上传文件必须保留，导出后可再次解析且字段值一致。

## 3. 技术选型

### 前端

- React + TypeScript + Vite，pnpm workspace。
- Zustand 管理编辑器本地状态；服务端数据使用明确的 API client 和版本化 store，不把 WebSocket 消息直接散落在组件内。
- hls.js 播放 HLS，Safari 使用原生 HLS。
- JASSUB（libass WebAssembly）在视频 Canvas 上渲染 ASS 预览，字体及 WASM 资源随应用本地打包，不依赖公共 CDN。
- Canvas/WebGL 绘制频谱瓦片和标记；不在浏览器计算 FFT。
- 虚拟化字幕表格，避免长稿全部行同时挂载 DOM。
- Vitest + React Testing Library，Playwright 做跨浏览器及双用户 E2E。

### 服务端与 Worker

- Rust stable、Axum、Tokio、Tower/Tower HTTP、Serde；通过 `APP_ROLE=all|web|worker|migrate` 决定进程角色。
- SQLx 异步访问数据库；SQLite 使用 SQLx 的 bundled SQLite 构建并在发布二进制中静态链接，PostgreSQL 和 MySQL/MariaDB 使用对应驱动及 Rustls。迁移按数据库分别维护并做真实集成测试，避免依赖必须连接开发数据库才能编译的查询宏。
- FFmpeg/ffprobe 通过 `tokio::process::Command` 处理媒体；RustFFT 计算离线 STFT。所有外部命令使用参数数组，不经过 shell，媒体任务设置并发上限、取消和超时。
- 数据库表驱动任务队列，首版不引入 Redis。任务具有状态、进度、尝试次数、错误信息、租约和幂等键。
- SQLite 默认启用 WAL、外键和 busy timeout；写事务使用 `BEGIN IMMEDIATE`，并对 `SQLITE_BUSY`/`SQLITE_BUSY_SNAPSHOT` 做短退避重试；PostgreSQL/MySQL/MariaDB 共用领域模型和服务接口，并使用各自验证过的迁移。
- Argon2id 处理密码，媒体响应和上传使用流式 I/O；限制数据库连接池、WebSocket 写缓冲和 Worker 并发，优先压低常驻内存与峰值内存。
- 部署文件：纯打包 Dockerfile、compose.yaml、`.env.example`、健康检查和部署说明。`scripts/build-image.sh` 在宿主机完成严格检查、Rust release 与前端构建并复用本地缓存，再复制产物到镜像；容器构建阶段不编译源码。发布提交 `Cargo.lock`，运行时镜像只包含编译产物、前端静态资源和必要媒体依赖。

#### Rust 严格编译与零警告门槛

- 使用 `rust-toolchain.toml` 固定工具链，Cargo workspace 开启严格 lint：`rust.warnings = "deny"`、`unsafe_code = "forbid"`，Clippy `all` 和 `pedantic` 均按错误处理。确需例外时只能在最小作用域使用 `#[expect(...)]` 并说明理由，禁止用 crate 级 `allow`、关闭整组 lint 或忽略警告来换取通过。
- 每次提交后端代码前必须通过：`cargo fmt --all -- --check`、`RUSTFLAGS="-D warnings" cargo check --workspace --all-targets --all-features`、`RUSTFLAGS="-D warnings" cargo test --workspace --all-features`、`cargo clippy --workspace --all-targets --all-features -- -D warnings`。
- 文档也必须通过 `RUSTDOCFLAGS="-D warnings" cargo doc --workspace --all-features --no-deps`；Docker 构建和 CI 使用同样的严格检查，不得仅关闭 CI 中的警告。
- 编译器、Clippy、rustdoc、测试及构建日志中的错误和警告都必须在交付前修复；第三方依赖自身无法控制的警告需单独记录，不能伪称项目零警告。

建议目录：

```text
apps/web/                 React 页面、编辑器、音频与视频组件（现有 src/ 可保持）
server/Cargo.toml         Rust 服务依赖与 workspace lint 配置
server/src/api/           REST 与 WebSocket
server/src/models/        数据库模型与领域类型
server/src/ass/           ASS 解析、规范化、导出
server/src/media/         探测、转码、PCM、频谱、关键帧
server/src/realtime/      操作协议、presence、冲突处理
server/src/worker/        数据库任务队列
server/migrations/        各数据库迁移
server/tests/             后端、媒体、数据库和契约测试
tests/                    前端与端到端测试
fixtures/                 ASS 与极短测试媒体
Cargo.lock
rust-toolchain.toml
Dockerfile
compose.yaml
```

## 4. 核心数据模型

所有业务 ID 使用 UUID 字符串；时间轴统一存整数毫秒；数据库时间戳统一 UTC。MySQL 使用 utf8mb4。避免依赖某一种数据库的 Enum、JSON 操作符或锁语法。

主要表：

- `users`：用户名、显示名、Argon2id 密码摘要、状态、全局管理员标记。
- `sessions`：不透明令牌摘要、用户、过期时间、最近活动时间。浏览器只持有 HttpOnly Cookie。
- `projects`：名称、原始 ASS 资产、Script Info/未知区段元数据、中文默认样式、外文默认样式、项目版本、创建者。
- `project_members`：项目、用户、`owner|editor|viewer` 角色，唯一约束。
- `styles`：项目、名称、完整 ASS 样式字段、原始 Style 行及顺序。
- `speakers`：项目、规范名称、显示颜色、排序、创建/更新时间；项目内规范名称唯一。
- `subtitle_lines`：项目、稳定 UUID、顺序位置、Comment、Layer、StartMs、EndMs、Style、Speaker、三个 Margin、Effect、Text、Extradata、行版本、更新时间。
- `operations`：项目版本、操作 ID、客户端 ID、用户、实体类型/ID、动作、前后值、时间；用于审计、增量同步和可冲突撤销。
- `project_snapshots`：定期项目快照，保留策略可配置；恢复操作本身也生成新操作。
- `media_assets`：原视频、时长、宽高、帧率、音轨信息、处理状态、实际转码后端、HLS 路径、错误。
- `processing_jobs`：任务类型、状态、进度、租约、重试次数、幂等键、日志摘要。
- `attachments`：原 ASS 内嵌字体/图片及内容路径。

导入 Actor 时，将每个非空且 trim 后的值映射到项目 Speaker；空 Actor 映射为空。导出从 Speaker 名称重建 Actor，确保重命名和合并能反映到所有行。说话人名称禁止换行；逗号按 Aegisub 行为拒绝或规范为分号，并在 UI 明示，不能导出损坏行。

## 5. 项目创建与 ASS 处理

### 创建向导

1. 输入项目名并上传 ASS。服务端流式保存原始文件，检测 BOM/编码，解析后返回 Script Info、样式、行数、Actor 列表和可理解的错误位置。
2. 在样式列表中选择中文默认样式和外文默认样式。允许两者相同，但必须显式确认。
3. 可立即上传视频，也可稍后添加；有多个音轨时展示音轨编号、语言、编码和声道，默认选择第一条音轨。
4. 项目创建成功后立即可编辑字幕。媒体任务独立显示“排队/探测/转码/频谱/就绪/失败”，媒体未完成不能阻塞字幕编辑。

### ASS 解析与导出

- 按各区段 `Format:` 动态映射字段；Dialogue 的前九个字段之后全部属于 Text，因此 Text 中逗号不能被再次拆分。
- 支持 Dialogue、Comment、SSA/ASS 时间格式、样式布尔值 `-1/0`、颜色、边距、Layer、Actor、Effect、`\N`、`\n`、override block 和 Extradata。
- 保留 Script Info、未知键/区段、注释、附件及样式顺序；导入与导出均清理无用的 `[Aegisub Project Garbage]` 区段，原始上传文件单独保存。
- 时间导出为 ASS 的 `H:MM:SS.cc`（10ms 精度），内部计算仍为整数毫秒；导入时记录并处理舍入规则。
- 预览由当前文档生成完整 ASS 并传给 JASSUB，文本输入时节流刷新，避免每个键都重建整个 WASM 文档。
- 导出时以数据库当前状态重新生成 ASS，同时带回未知区段和附件；原始文件永不覆盖。
- 导入、导出和预览共用同一时间/样式语义，禁止前端另写一套不兼容的序列化逻辑。

必须准备包含 UTF-8 BOM、CRLF、中文/日文、Text 逗号、空 Actor、注释行、复杂标签、附件、未知区段的 fixtures，做“导入→导出→再导入”的语义等价测试。

## 6. 页面与 Aegisub 行为复刻

以用户提供的截图为主要视觉基准，以 Aegisub 默认菜单、工具栏和快捷键配置为行为基准。

### 布局

1. 顶部中文菜单：文件、编辑、字幕、时间轴、视频、音频、自动化、查看、帮助。
2. 下方主工具栏，图标和顺序参照原版；右侧显示保存状态、当前用户和在线成员。
3. 工具栏下增加约 32px 高的横向说话人标签条，不挤占字幕编辑框。
4. 主工作区左侧视频、右侧频谱，比例可调；分隔条和面板高度可拖拽并保存在用户偏好中。
5. 视频下方为播放/定位控制、时间/帧号和缩放。
6. 右下方依次是音频按钮行、字幕属性行、时间/边距/格式按钮行和大文本编辑框。
7. 底部字幕表格默认可视列为 `# / 开始时间 / 结束时间 / 字秒 / 样式 / 说话人 / 文本`，Layer、Effect、Margin 等可按原版规则显示。
8. 提供完整、仅字幕、视频+字幕、音频+字幕四种视图。桌面优先，窄窗口允许调整布局但不能让按钮完全不可达。

### 选择与编辑

- 单击选择并激活；Ctrl 单击增选；Shift 单击范围选择；Alt 单击只改变活动行。
- Alt+↑/↓ 移动选中行；右键菜单提供插入、复制、分割、连接、连续时间、复制/粘贴、删除。
- 编辑框修改所有选中行时必须有明确提示；活动行和选中集合不能混为一谈。
- 时间输入支持 Aegisub 时间格式，修改 Duration 时同步 End；Start/End 非法或 End 小于 Start 时拒绝提交并标红。
- 文本编辑支持显示原文、还原、清空、仅清文本、插入原文；B/I/U/S 和颜色按钮操作 override tags。
- Ctrl+S/F2 在 Web 中强制执行一次待保存更改 flush 并显示“已保存”，阻止浏览器另存网页；Ctrl+Shift+S 打开 ASS 导出。

### 频谱与音频

- 背景由后端高分辨率瓦片绘制；当前行频谱转换为橙色并保留纹理，每行起点红色、终点蓝色，活动行边界加粗。
- 选行后视频跳到该行起点且频谱自动滚动到选区；中文/外文同轴行优先浅红配对，无对应样式时回退到相同起止时间；连续播放时当前时间覆盖的行浅蓝高亮。
- 标尺、快速选区和边界拖动到左右边缘时连续自动滚动。
- 粉色关键帧线、白色虚线视频位置线、秒刻度与原版一致。
- 左键设置起点，右键设置终点，边界可拖拽；Shift 切换吸附，Ctrl 同时拖动重叠边界，Alt 拖动所有选中行；中键让视频跳到点击时间。
- 支持横向缩放、频谱强度、音量、自动提交、提交后下一行、自动滚动、频谱/波形切换。波形若首版未完成，按钮明确禁用。
- G/Enter 提交；启用自动提交时，拖动产生的保存操作要合并，不能每次 pointermove 写数据库。
- 定位音频使用 Web Audio API 精确播放选区、当前行、前后 500ms、首尾 500ms 和到结尾；普通视频播放使用 HLS 自带 AAC 音轨，两种播放路径不能同时发声。

### 快捷键

建立“命令注册表 + 焦点上下文 + 可配置映射”，不要把快捷键写死在各组件。至少实现：

| 上下文 | 键位 | 行为 |
|---|---|---|
| 音频 | S | 播放选区 |
| 全局（文本输入除外） | Space | 播放当前选中行 |
| 全局（含文本输入） | Ctrl+P | 从当前播放头连续播放/暂停，不受选行范围限制 |
| 音频 | Q / W | 选区前 / 后 500ms |
| 音频 | E / D | 选区首 / 尾 500ms |
| 音频 | T / H | 播放到结尾 / 停止 |
| 音频 | G / Enter | 提交并前进 |
| 音频 | Shift+G | 提交并按默认时长重置下一行 |
| 音频 | A / F | 向左 / 右滚动 |
| 音频 | Z / X | 上一行 / 下一行 |
| 音频 | C / V | 添加 Lead-in / Lead-out |
| 字幕表格/视频 | ← / → | 前一帧 / 后一帧 |
| 字幕表格/视频 | Ctrl+← / → | 前 / 后一个字幕边界 |
| 字幕表格/视频 | Shift+← / → | 前 / 后一个关键帧 |
| 字幕表格/视频 | Alt+← / → | 大步跳转 |
| 全局 | Ctrl+Z / Ctrl+Y | 撤销 / 重做 |
| 全局 | Ctrl+F / Ctrl+H | 查找 / 查找替换 |
| 全局 | Ctrl+1 / Ctrl+2 | 视频跳到当前行起点 / 终点 |
| 全局 | Ctrl+3 / Ctrl+4 | 起点 / 终点吸附当前视频帧 |
| 编辑框 | Enter | 下一行，必要时创建 |
| 自定义 | Ctrl+Alt+C | 复制当前单条为中文样式空轴 |
| 自定义 | Ctrl+Alt+F | 复制当前单条为外文样式空轴 |

macOS 的全局 Ctrl 映射为 Cmd，音频单键不变。文本输入中的复制、剪切、粘贴必须操作文本；字幕行复制仅在表格上下文生效。设置页提供快捷键表和冲突检测。

## 7. 说话人横向标签条

位置在主工具栏下，行为如下：

- 从导入 ASS 的 Actor 自动汇总标签，按使用次数或自定义顺序横向排列，显示名称和行数；超出宽度横向滚动。
- 单击标签应用到活动行；有选中行时应用到全部选中行，并显示批量数量。
- 拖动标签到某一行，将该行 Actor 设置为对应 Speaker；拖到已有多选中的任意一行则应用到整个选择，否则只应用目标行。
- 拖拽期间目标行高亮；非法区域取消，不修改数据。支持 pointer/鼠标，并提供“选择标签后按 Enter”作为非拖拽替代。
- 标签条支持新建、重命名、改色、排序、合并和筛选。重命名/合并在单个事务中更新引用并广播；删除前要求选择“清空相关行”或“合并到其他说话人”。
- 行内 Actor 列和编辑框中的 Actor 输入仍可使用；输入新名字时创建 Speaker，输入已有名字时复用。
- 所有变更生成可撤销操作，导出 ASS 后 Actor 与界面一致；标签颜色不写入 ASS。

## 8. 空轴复制

提供表格右键菜单、字幕菜单和 `Ctrl+Alt+C/F` 三种入口：

1. 校验仅有一个源行且用户有编辑权限。
2. 服务端事务读取源行，创建新 UUID，位置紧随源行，StartMs/EndMs 与源行完全一致。
3. 复制 Layer、Margin、Effect、Comment、Speaker；Text 为 `""`；Style 使用项目配置的中文或外文默认样式。
4. 增加项目版本并写入一条操作记录，WebSocket 广播后其他客户端插入对应行。
5. 本地选中新行并聚焦文本框，可立即输入；一次 Ctrl+Z 删除该新行。

默认样式被删除或不存在时禁止操作并提示重新配置，不能静默回退到 Default。

## 9. 媒体处理与串流

### 处理流水线

每个阶段可重试、可恢复，输出先写临时目录，完成后原子 rename，并写 manifest/ready 标记：

1. `ffprobe` 获取容器、流、时长、分辨率、帧率、旋转信息；选择视频和音轨。
2. 从源视频生成关键帧时间索引，供频谱粉色线和吸附使用。
3. 生成 48kHz、双声道、s16 PCM 定位音频，试听与波形共用；`audio.json` 记录采样率/声道，旧资产回退 16kHz 单声道。普通观看仍使用 HLS AAC。
4. 使用同一定位音频离线计算 STFT，生成量化后的多级频谱数据。
5. 生成恒定时间切片、关键帧对齐的 H.264 + AAC 多码率 HLS fMP4；所有 rendition 共用相同时长起点。

### 频谱格式

- manifest 包含时长、采样率、FFT 大小、hop、频率 bin 数、量化方式、各级毫秒/列、瓦片时长和 URL 模板。
- 对齐 Aegisub FFTW 默认质量 3：源采样率、1024 点无窗 FFT、64 采样 hop、512 个线性 bin；三级时间层级为 1/4/16 倍 hop，降采样不平均抹除语音细节。瓦片为 uint8 对数能量数据，可按 Range 请求和缓存。
- 前端按面板高度执行原版纵向插值/频段峰值映射，水平按像素取对应 FFT 块；波形按当前像素覆盖的 PCM 样本计算 min/max，不拉伸固定列位图。
- manifest 使用 no-cache；频谱瓦片、关键帧和 HLS 分片使用带资产版本号的私有浏览器缓存，HLS playlist 实时校验，重新转码后版本失效。
- 不加窗函数；参数与归一化公式对齐上游，变更必须生成新版本，不能混用瓦片。
- 前端按缩放级别和可视范围请求瓦片，LRU 缓存并取消过期请求；长视频不能一次加载整个频谱。

### HLS 与 GPU

- 默认档位为 360p/540p/720p，建议视频码率约 0.8/1.8/3.5 Mbps，可配置；不超过源分辨率、不放大，低分辨率源只生成合适档位。
- 音频 AAC 192kbps；切片 2–4 秒，所有档位 GOP 和切片边界一致，以便无缝切换。
- `TRANSCODER_BACKEND=auto|nvenc|qsv|vaapi|cpu`。auto 不只检查 encoder 名称，还要用极短片真实编码测试，成功后记录后端。
- NVIDIA 使用 `h264_nvenc`；Intel QSV 使用 `h264_qsv`；Intel/AMD VAAPI 使用 `h264_vaapi`；CPU 使用 `libx264`。硬件缩放/上传滤镜按后端隔离实现。
- 显式指定 GPU 但探测失败时任务失败并给出原因；auto 模式才自动回退 CPU。UI 展示实际使用的后端。
- 播放鉴权后提供 master/variant playlist、segment 和 init segment；支持 Range、缓存头和内容长度，未授权不能通过猜测路径读取媒体。
- 首版不做逐用户 on-the-fly 转码。若以后增加，应复用媒体抽象并限制会话数，而不改变字幕编辑器。

## 10. 协作、保存与冲突

### 协议

- 项目快照通过 REST 获取，实时通道为 `/ws/projects/{projectId}`，Cookie 鉴权并再次检查项目角色。
- 消息类型至少包括：`hello/snapshot`、`presence`、`editing_start/stop`、`operation`、`operation_ack`、`operation_rejected`、`project_revision`、`resync_required`。
- 每个修改包含 `operationId`、`clientId`、`entityId`、`baseRevision` 和字段 patch；服务端保证 operationId 幂等。
- 写操作在一个事务内校验权限和行版本、更新、增加行/项目版本、追加 operation，再提交；提交后广播。
- 行版本不匹配返回冲突和当前服务端值，客户端保留本地草稿并让用户选择“基于新版本重试”或“放弃本地修改”，禁止最后写入者静默覆盖。
- 正在编辑某行的用户显示在该行和编辑框上，作为软锁提示；管理员可查看但不能无提示抢走他人草稿。
- 文本输入本地即时更新，约 500ms 防抖保存；切换活动行、G 提交、页面隐藏前 flush。关闭浏览器不能作为唯一保存机制。
- 断线后按最后项目版本拉取增量；版本缺口或服务端无法补齐时重新获取完整快照，再恢复未确认草稿。
- 撤销发送逆向操作，也必须通过版本检查；不能回滚其他用户后来的修改。历史页可按行查看操作者和前后值，管理员恢复快照会创建新版本。

这提供可预测的行级协作，而不是声称支持同一文本的逐字符无冲突合并。

## 11. API 清单

REST 统一错误格式、请求 ID 和权限校验，至少包括：

- `POST /api/auth/login`、`POST /api/auth/logout`、`GET /api/me`。
- `GET/POST /api/projects`、`GET /api/projects/{id}`、成员邀请/移除和角色修改。
- `POST /api/projects/import-preview`、`POST /api/projects`：ASS 解析预览及样式映射确认。
- `GET /api/projects/{id}/lines`、`POST/PATCH/DELETE` 行及批量操作。
- `POST /api/projects/{id}/lines/{lineId}/duplicate-empty`，参数 `styleRole=chinese|foreign`。
- `GET/POST/PATCH/DELETE /api/projects/{id}/speakers` 及 `POST /speakers/merge`。
- `GET/PUT /api/projects/{id}/styles` 和默认样式配置。
- `POST /api/projects/{id}/media`、`GET /media/status`、失败重试。
- 鉴权的 `/media/{assetId}/hls/...`、`/audio/...`、`/spectrum/...`。
- `GET /api/projects/{id}/operations?after=...`、快照和 `GET /api/projects/{id}/export.ass`。
- `GET /health/live`、`GET /health/ready`；ready 检查数据库和必要存储，不把可选 GPU 当作存活条件。

查看者只有只读和播放权限；编辑者不能管理成员；owner/管理员才能修改成员、删除项目或恢复快照。

## 12. 安全与可靠性

- Argon2id 密码哈希；服务端会话表；HttpOnly、SameSite=Lax/Strict、HTTPS 下 Secure Cookie；登录限速。
- 同源部署避免宽松 CORS；状态修改做 CSRF 防护；WebSocket 校验 Origin 和会话。
- 上传大小、ASS 行数、媒体时长、说话人名称长度均可配置并有限制；文件以 UUID 落盘，不使用用户文件名拼路径。
- FFmpeg 参数固定由后端构造；清理过期任务租约，限制并发和日志长度；任务异常不泄露服务器绝对路径。
- 导出和错误信息避免 XSS；字幕文本始终作为文本处理，JASSUB 使用独立渲染资源。
- SQLite 备份需包含数据库及 `/data` 媒体；外部数据库备份与媒体备份在部署文档说明。
- 依赖许可证和 FFmpeg 构建许可列入 `THIRD_PARTY_NOTICES`；若复制 Aegisub 源码，保留 BSD-3-Clause 声明。行为复刻不等于直接复制其实现。

## 13. 分阶段执行

每个阶段完成后必须通过对应测试再进入下一阶段，不在最后一次性补测试。

### M0：工程骨架与基准

- 建立 monorepo、格式化、静态检查、测试命令和 CI。
- 固定 Rust 工具链并提交 Cargo.lock，在第 3 节规定的严格模式下配置 fmt、check、test、Clippy、rustdoc 和 Docker/CI；任何项目代码警告都视为验收失败。
- 将截图布局、官方默认快捷键表和 ASS 字段语义整理为可测试的命令清单。
- 准备 ASS fixtures 和数秒测试视频，不提交大型版权媒体。
- 验收：空项目可构建，后端/前端测试和 Docker 构建入口可运行，Rust 严格检查无错误或警告。

### M1：ASS、项目与基础编辑器

- 完成数据库、登录、项目创建、ASS 导入、样式映射、行 CRUD、导出。
- 完成静态 Aegisub 布局、表格选择、编辑框、时间字段、右键菜单和本地撤销。
- 完成中文/外文空轴复制，暂时通过 REST 保存。
- 验收：无视频也能完成“导入→编辑→复制两种空轴→导出→再导入”，语义测试通过。

### M2：媒体流水线和频谱

- 实现任务队列、ffprobe、CPU HLS、PCM、关键帧、频谱瓦片和状态 API。
- 实现 HLS 播放、JASSUB 预览、频谱 Canvas、边界拖动和选区音频。
- 验收：上传短视频后无需前端 FFT 即可显示频谱；视频可拖动、切换码率；Q/W/E/D/S/G 等完成真实听译操作。

### M3：GPU 与部署

- 增加 NVENC/QSV/VAAPI 后端、真实探测、auto 回退、后端状态展示。
- 完成单镜像、数据卷、SQLite 默认启动及外部数据库迁移。
- 验收：CPU 机器用一条 `docker run` 可启动；有对应硬件时实际 FFmpeg 测试使用 GPU，无 GPU 时 auto 明确回退而非失败。

### M4：实时协作与说话人

- 增加 WebSocket、presence、操作幂等、行版本冲突、重连、审计和快照。
- 增加 Actor 映射、横向标签条、点击/拖拽/批量标注、重命名/合并。
- 验收：两个真实浏览器可同时编辑不同行；同行冲突不丢草稿；拖拽说话人后另一端即时更新且导出一致。

### M5：Aegisub 对齐、安全与发布

- 补齐快捷键上下文、四种视图、面板拖拽、查找替换、显示原文和保存状态。
- 完成权限、上传限制、CSRF、会话过期、健康检查、日志和备份说明。
- 进行截图对照、长稿性能、浏览器矩阵、四数据库矩阵和故障恢复测试。
- 验收：第 14 节全部必须项通过，再构建带版本号的发布镜像。

## 14. 测试与最终验收

### 自动化

- 自动化菜单提供“竖排文字…”：按 Unicode grapheme 与 rustybuzz shaping 拆分横排为竖排列，读取项目字体及 bold/italic 变体并做覆盖回退，保留行内样式/移动/淡入淡出/clip 标签；复杂 shaping 可自动转 per-cluster 矢量并在结果中给出 warnings。两遍块布局先计算列/块尺寸，再按源行 alignment/margin 或 `\pos/\move` 锚点整体放入 PlayRes；底部对齐不越出 `marginV`，多列不越出左右边距，极端长块只 warning 不裁切。弹窗通过只读 preview 端点 + 独立 JASSUB 画布实时预览，支持九宫格、可拖拽整块中心和 `centerX/centerY` 精确覆盖；remote 模式使用与主播放器相同 asset/cacheKey 的独立 HLS `<video>` 作为真实背景，按实际视频尺寸刷新 JASSUB 布局，并可拖动时间检查源行真实画面。源行仍保留在历史/撤销中，转换作为一次原子操作提交。卡拉 OK、`\org`、几何 `\t`、源矢量绘图和 color-only emoji 明确拒绝并整体失败，不做部分写入。
- Rust 严格质量门槛：`cargo fmt --all -- --check`、全 workspace/target/feature 的 `cargo check` 和 `cargo test`（`RUSTFLAGS="-D warnings"`）、Clippy `-D warnings`、rustdoc `-D warnings` 全部通过；测试输出和发布构建也不得保留项目代码警告。
- ASS 单元测试：动态 Format、Text 逗号、时间舍入、样式、Actor、Comment、未知区段、附件和语义往返。
- API 测试：角色权限、样式配置、空轴复制字段、Speaker 合并、操作幂等和版本冲突。
- 媒体测试：用极短视频真实运行 FFmpeg；检查 HLS 时长/切片、PCM 长度、频谱 manifest 和瓦片边界。GPU 命令构造可单测，实际 GPU 测试必须在对应宿主运行并明确标记。
- 前端测试：快捷键焦点、表格多选、时间校验、说话人拖拽、频谱鼠标操作和冲突 UI。
- 数据库矩阵：SQLite、PostgreSQL、MySQL、MariaDB 分别执行迁移和核心集成测试。
- Playwright：完整项目创建、编辑、播放、导出；两个独立浏览器上下文协作和断线恢复。
- Docker smoke：构建镜像，CPU 容器启动，健康检查通过，登录后完成一次最小工作流。

### 手工验收场景

1. 导入用户已有的真实 ASS，检查中文字体、外文样式、Actor、注释和复杂标签；导出后用 Aegisub 打开确认可用。
2. 用 Ctrl+Alt+C/F 各复制一条空轴，确认时间完全一致、文本为空、样式正确且能一次撤销。
3. 从横向标签条拖一个说话人到单行和多选行，检查 Actor 列、另一端界面和导出文件。
4. 用频谱完成一段听译：选行、左右键/拖动边界、S/Q/W/E/D、G 前进、A/F 滚动、Z/X 切换。
5. 两人同时改不同行应即时合并；同时改同一行应出现冲突，双方内容都可恢复。
6. 在慢速网络播放，验证 ABR 降码率和 seek；断网重连后字幕不丢。
7. 分别在 NVENC、QSV、VAAPI 可用机器执行媒体自测，确认日志和 UI 显示真实后端；不可用的硬件不能伪造通过结果。
8. 对照截图检查菜单、工具栏、左右工作区、编辑框和底部表格，记录视觉差异，不以“功能相似”替代布局验收。

### 性能门槛（可用 25 分钟视频、约 1000 行稿件验证）

- 字幕表格滚动和选中不因总行数明显卡顿，使用虚拟化。
- 频谱缩放/滚动只请求可视瓦片；网络面板中无浏览器 FFT 或整段频谱下载。
- 文本编辑不会因每次击键等待全量 ASS 网络请求；保存有防抖和状态提示。
- HLS 只在媒体就绪后开放，播放失败和处理失败给出不同错误。

## 15. Docker 交付形态

默认环境：

```text
PORT=8080
DATA_DIR=/data
DATABASE_URL=sqlite:////data/app.db
APP_ROLE=all
TRANSCODER_BACKEND=auto
SECRET_KEY=<部署者设置>
```

交付命令示例应覆盖：

- CPU：`docker run -p 8080:8080 -v app-data:/data ...`。
- NVIDIA：额外 `--gpus all`，宿主预装驱动和 NVIDIA Container Toolkit。
- Intel/AMD：额外 `--device=/dev/dri:/dev/dri`，必要时说明设备组权限。
- 外部 PostgreSQL/MySQL/MariaDB：只替换 `DATABASE_URL` 并先执行 migrate。
- 单机拆分：同一镜像分别以 web、worker 角色运行，共享数据卷；不引入第二套构建产物。

镜像使用非 root 用户、固定依赖版本、健康检查和持久化 `/data`；前端静态资源和 JASSUB WASM 全部内置。发布时提供镜像标签、升级迁移说明和回滚注意事项。

## 16. 参考依据

- Aegisub 编辑框和表格行为：https://aegisub.org/docs/latest/editing_subtitles/
- 音频边界、选区播放和频谱行为：https://aegisub.org/docs/latest/timing/
- 官方命令全集：https://aegisub.org/docs/latest/commands/
- 默认快捷键：https://github.com/Aegisub/Aegisub/blob/master/src/libresrc/default_hotkey.json
- 默认菜单和工具栏：https://github.com/Aegisub/Aegisub/tree/master/src/libresrc
- Dialogue 与 Style 解析：https://github.com/Aegisub/Aegisub/blob/master/src/ass_dialogue.cpp 、https://github.com/Aegisub/Aegisub/blob/master/src/ass_style.cpp
- 原版频谱计算参考（核对提交 `6f546951b4f004da16ce19ba638bf3eedefb9f31`）：`src/audio_renderer_spectrum.cpp`、`src/audio_display.cpp`、`src/audio_colorscheme.cpp`、`src/libresrc/default_config.json`
- 原版波形逐像素 min/max：https://github.com/Aegisub/Aegisub/blob/master/src/audio_renderer_waveform.cpp
- JASSUB：https://github.com/ThaUnknown/jassub
- FFmpeg 编码器文档：https://ffmpeg.org/ffmpeg-codecs.html


## 17. 实施状态补充（2026-12）

- 后端已实现 Rust/Axum/SQLx、WebSocket、任务队列、真实 FFmpeg 媒体、QSV normal/low_power、
  RustFFT 频谱和 SQLite/PostgreSQL/MySQL/MariaDB 迁移。
- 新增管理员转码档位（内置四档 + 自定义/启用禁用）与项目媒体档位快照；重新转码必须显式触发。
- 前端 remote 模式已集成 JASSUB/libass WASM（本地资源）、完整 ASS 预览、字体附件读取；
  PlayRes 固定、内容矩形/DPR/ABR 自适应，`?jassub-test=1` 提供合成时钟像素几何验收。
- 实测边界：本机 QSV normal/low_power 完整 HLS 通过，未测功耗瓦数；NVENC 无硬件；
  Playwright Chromium 无 H.264 解码，实际视频帧播放需目标浏览器手工确认。


## 18. 项目字体补充（2026-12）

- 新增 `project_fonts` 表与四库迁移 0003；文件隔离在 `DATA_DIR/fonts/<projectId>/`，
  支持 TTF/OTF/WOFF/WOFF2，TTC/OTC 明确拒绝。
- viewer 可列表/下载，editor 可上传/删除；projectId+fontId 双约束；大小/数量/容量限制。
- JASSUB 加载当前项目字体 + 合法 ASS 内嵌字体，项目切换/删除刷新时销毁旧 worker；
  PlayRes/内容矩形/DPR/ABR 缩放策略保持。
- 导出 ASS 不嵌入项目字体；字体文件随 `/data` 备份迁移。

## 19. 水印与项目审计补充（2026-12）

- 新增 `projects.watermark_enabled`、`projects.audit_enabled` 与 `watermark_tokens`、
  `project_audit` 表，四库迁移 `0004_watermark_audit`；创建项目可勾选，之后仅 owner/管理员
  可通过 `PATCH /projects/{id}/settings` 修改，editor/viewer 403。
- 水印：全视口 `pointer-events:none` 的 SVG 文字层 + 独立低色差 Canvas（16×16 设备像素、
  红/青 alpha 0.008、144 bit = SHA-256 前 128 bit + CRC16）。服务端签发随机 token 并持久化
  项目/用户/会话/签发/过期索引；解码搜索像素偏移与码字相位，返回身份、时间、图片
  SHA-256、置信度与诊断。支持整幅缩放/像素偏移/JPEG，不支持任意裁剪恢复。
- 审计：记录打开、导出、媒体上传/重试/重转码/取消、播放 start/heartbeat/stop、字体/成员/
  档位使用、设置变更、截图解码与清理；owner 可筛选/分页/详情/CSV/按保留期清理。关闭后
  停止新增并保留旧记录。播放心跳 30 秒，页面隐藏/关闭/切换项目停止；服务端 120 秒无心跳
  或 12 小时总时长使会话失效。
- 安全：新端点均要求项目角色与 CSRF；token 签发 60 次/分钟、截图解码 10 次/分钟；原始
  token 不入库/日志；截图仅内存解码并限制大小、像素与解码时间。审计失败不阻塞编辑。
- 测试：`server/tests/security.rs`（含合成 PNG/JPEG/缩放/偏移/隔离/限制/审计）、
  Vitest 水印 CRC 与播放心跳、真实 Chromium 截图 remote Playwright、四库迁移矩阵。
- 边界：仅追责威慑，不阻止录屏/拍照/裁剪，不是 DRM；算法/API/隐私说明见
  `docs/WATERMARK_AUDIT.md`。

## 20. 后端能力补充（2026-12）

- 硬件：`app_settings` + `hardware_probes` + 四后端真实单帧探测；QSV normal/low_power；
  管理员持久化设置，`media_assets.transcoder_backend` 记录任务快照。
- 字体 ZIP：`POST /projects/{id}/fonts/import-zip` 递归导入，限制 ZIP 字节/条目/解压总量，
  逐项复用字体 magic/去重/限额，拒绝加密与路径穿越；明细 imported/skipped/errors。
- 历史：持久化客户端 summary 与服务端 inverse，payload 返回 `{forward,inverse}`；
  `operations/{id}/revert` 事务校验 baseRevision/行版本/存在性/说话人与样式状态，冲突 409，
  追加新历史并广播，幂等 operationId。
- 用户目录：管理员全量；项目 owner 非管理员可查询最多 50 个 active 用户的最小字段，30 次/分钟。
- 对象存储：`app_settings` 全局 S3 设置（secret AES-256-GCM）、项目 `storage_backend`、
  `media_uploads` 直传状态；浏览器 multipart 直传、Worker 源/产物 S3 offload、私有 bucket
  预签名 302/CDN、`audio-url` Range、动态 CSP。四库迁移 `0005_storage_hardware`。
- FFmpeg：固定 Jellyfin FFmpeg 8.1.3-2 bookworm deb + SHA256，构建期校验
  nvenc/qsv/low_power/vaapi/libx264；运行时库随包。
