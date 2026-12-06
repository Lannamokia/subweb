# 水印与项目审计

本文说明访问控制增强的两个独立能力：**取证水印**与**项目访问审计**。它们用于追责和威慑，不是 DRM：不能阻止录屏、拍照、裁剪或改变画面，也不能保证任意裁剪/重编码后仍可解码。

## 1. 项目开关与权限

项目表新增两个开关（迁移 `0004_watermark_audit`）：

| 字段 | 默认 | 可修改者 | 行为 |
| --- | --- | --- | --- |
| `watermark_enabled` | 0 | owner / 全局管理员 | 前端显示可见水印并签发像素 token |
| `audit_enabled` | 0 | owner / 全局管理员 | 写入项目审计；关闭后停止新增但保留旧记录 |

创建项目时可在向导中勾选；也可通过
`PATCH /api/projects/{id}/settings` 修改。editor/viewer 调用该端点返回 403。
所有写请求仍要求 `X-CSRF-Token`（double-submit cookie）。

## 2. 可见水印

- 固定 `position: fixed; inset: 0`，`pointer-events: none`，`z-index` 高于编辑器、菜单、
  表格与对话框，因此不影响点击、选择或快捷键。
- SVG `<pattern>` 平铺三行文字：用户名 + 短用户 ID + 会话哈希前缀；项目名 + 短项目 ID；
  签发时间。`mix-blend-mode: difference` 与低透明度保证深/浅背景都可辨认。
- 仅存在于 DOM，不写入 ASS、数据库或导出文件。项目切换、退出登录、组件卸载时移除。
- `resize`、`visualViewport` 与 DPR 变化会防抖后重新签发 token 并重绘。

## 3. 隐写水印算法

### 客户端绘制

- 独立 Canvas 覆盖整个视口，位图尺寸 = `viewportWidth × dpr` / `viewportHeight × dpr`，
  CSS 尺寸保持视口 CSS 像素；`pointer-events: none`。
- 码字 = `SHA-256(token)` 前 128 bit（32 hex）+ CRC16/CCITT-FALSE（初值 `0xFFFF`，
  多项式 `0x1021`），共 144 bit。
- 每 16×16 **设备像素** 为一个单元。当前前端把 12×12 个单元组成一个 192×192 像素
  **超胞**，超胞内按下标 `(row % 12) * 12 + (column % 12)` 取 bit，然后整屏平铺：
  - bit 1：红色 `rgba(255,0,0,0.008)`；
  - bit 0：青色 `rgba(0,255,255,0.008)`。
- 因此任意 192×192 原生像素区域都含完整 144 bit；更小的连续块含码字的一段。
  旧版前端使用整窗光栅 `cellIndex % 144`，服务端同时兼容，旧截图仍可解。
- 以 `source-over` 合成后，红通道相对变化约 `255 × 0.008 ≈ 2/255`，蓝通道反向变化，
  即需求中的“每通道约 1–2/255”量级；整屏轻微色偏不可见。
- token 由服务端签发，只下发当前项目、当前会话的 token。前端不缓存其他项目 token。

### 服务端解码

`POST /api/projects/{id}/watermark/decode`（owner/管理员，multipart）：

1. 流式读取并限制 `MAX_SCREENSHOT_BYTES`；仅接受 PNG/JPEG。
2. 读取头部尺寸并限制 `MAX_SCREENSHOT_PIXELS`；解码在工作线程执行，
   整体受 `SCREENSHOT_DECODE_TIMEOUT_SECS` 限制。
3. **原生像素通道**：不缩放上传图，先做红减蓝积分图，再枚举 16×16 种像素偏移。
   每个 16×16 单元减去 5×5 邻域均值，抑制页面低频背景，同时避免窄裁剪里
   “3×3 邻域恰好同色”的单元整位丢失。
4. 按 token 的签发尺寸恢复全局网格：
   - 旧光栅布局：`globalIndex = (cropRow * fullWindowStride + cropColumn) % 144`，
     `fullWindowStride = round(viewportWidth × dpr) / 16`；裁剪只改变起点相位；
   - 12×12 超胞布局：`(cropRow % 12) * 12 + (cropColumn % 12)`，枚举 144 种
     二维旋转吸收裁剪起点。
5. 用 144-bit 位集与项目内每个 token 做部分观测 Hamming 比较：
   - 至少观测到 **44 个不同 bit** 才接受；48-bit 的 4 行超胞条通常有 44–48 个
     可观测位，最多容忍 4 个局部平坦单元；
   - 误差预算随观测量分段收紧：44–47 bit 允许 1 错、48–55 允许 2 错、
     56–59 允许 4 错、64–79 允许 6 错、112–144 允许 12 错；
   - 同时要求软投票相关度 ≥ 0.20，且最佳与次佳**不同 token** 的置信度差
     至少 0.04；否则按歧义拒绝，不猜人。
   - 144-bit 全码匹配（含 CRC16 段）仍是最高置信信号，但不是唯一入口。
6. 仅当原生通道无候选、且上传图的长宽比和面积看起来像“整窗截图”时，才把图
   缩放到 token 尺寸再试一次；小裁剪不会被无意义地放大，避免超时。
7. 返回项目、用户、会话短哈希、签发/过期时间、图片 SHA-256、置信度、相关度与诊断。
   成功/失败/超时都写入 `watermark.decode` 审计。

置信度由相关度、观测覆盖率与错误率组合而成，用于排序和诊断，不是概率保证。
诊断会给出布局、偏移、相位/旋转、观测 bit 数、错误数、相关度，以及 12 个
12-bit 分段的可靠段数与最长连续段；分段统计只用于解释和置信度，
**不接受任何单独的 12-bit 小段**，因为 token 多时随机命中率过高。

### 最小可识别条件

- 计算单位是 16×16 **设备像素**（1 CSS px × DPR 的截图需先经整窗缩放通道）。
- 超胞布局：128×128 像素（8×8 单元，64 bit）通常足够；4 行×12 列
  （192×64 像素）或 12 行×4 列（64×192 像素）是 48-bit 最小条带。
  低于 44 个可观测 bit 一律失败。
- 旧光栅布局：可识别性取决于整窗 stride。以真实 3841×1866 设备窗口
  （stride=240，行相位只有 3 种）为例，256×256 原生裁剪约有 48 个不同 bit，
  可解；更小的方形裁剪会低于阈值。
- 纯色、强噪声、大面积遮挡、低于阈值的碎片、极端重压缩仍会失败，这是
  有意为之，避免把随机画面误判为某个用户。

### 已知边界

- 裁剪必须保留足够多的**原生设备像素**；缩放后的截图（例如把 4K 截图压成
  800×600）只有在整幅画面、长宽比一致且面积不太小时才走缩放兼容通道。
- 任意裁剪但只覆盖 12–43 个 bit 时无法安全定位；此时不返回“最可能的人”。
- 每个项目解码时加载最近 200 个 token；更早的 token 不再参与匹配。
- 多用户/多项目 token 全部参与匹配，但只有与当前项目某个 token 码字匹配
  且通过上述阈值时才返回成功。

## 4. 项目审计

启用后记录：

| action | 触发 |
| --- | --- |
| `project.open` | 加载项目快照 |
| `export.ass` | 导出 ASS |
| `media.upload` / `media.retry` / `media.retranscode` / `media.cancel` | 媒体与档位使用 |
| `playback.start` / `playback.heartbeat` / `playback.stop` | 前端播放心跳（30 秒） |
| `font.upload` / `font.delete` | 项目字体管理 |
| `member.add` / `member.role` / `member.remove` | 成员管理 |
| `settings.update` | 开关变更（先记录旧值再关闭） |
| `watermark.decode` | 截图解码（含失败/超时） |
| `audit.purge` | 清理旧审计 |

字段：项目、用户、会话哈希前缀、动作、目标类型/ID、结果、IP、脱敏 User-Agent、
JSON metadata、Unix 毫秒时间。IP 仅在 `TRUSTED_PROXY_HOPS > 0` 时解析
`X-Forwarded-For`，从右往左跳过指定数量的受信代理后取值，否则使用连接地址。
不会记录 token、Cookie、密码或密钥。

前端播放心跳只在 `audit_enabled` 时启用；页面隐藏、关闭、项目切换或组件卸载时发送
`stop`。服务端 `PlaybackTracker` 要求先 `start`，心跳间隔超过 120 秒或总时长超过
12 小时即失效，断线不会让会话无限播放。审计写入失败只记日志，不阻塞编辑或播放。
不逐个 HLS segment 或频谱 tile 记录，避免高基数写入。

转码档位是管理员维护的全局配置，不属于单个项目；项目审计记录的是项目内档位**使用**
（媒体上传、重新转码及所选档位），全局档位 CRUD 不写入项目审计。

保留期由 `AUDIT_RETENTION_DAYS` 控制，后台每 6 小时清理一次；owner 也可在
“项目安全与审计”中手动清理早于保留期的记录。

## 5. API 摘要

| 方法/路径 | 权限 | 说明 |
| --- | --- | --- |
| `PATCH /api/projects/{id}/settings` | owner | `{watermarkEnabled?, auditEnabled?}` |
| `POST /api/projects/{id}/watermark-token` | viewer+ | `{viewportWidth, viewportHeight, dpr}` |
| `POST /api/projects/{id}/watermark/decode` | owner | multipart `file`，PNG/JPEG |
| `GET /api/projects/{id}/audit` | owner | `userId`, `action`, `from`, `to`, `page`, `pageSize` |
| `GET /api/projects/{id}/audit.csv` | owner | 同筛选，UTF-8 BOM CSV |
| `POST /api/projects/{id}/audit/purge` | owner | `{beforeMs?}`，默认保留期 |
| `POST /api/projects/{id}/playback` | viewer+ | `{event, positionMs, lineId?}` |

token 签发 60 次/分钟、截图解码 10 次/分钟（按项目 + 用户）。token 的
`viewport × dpr` 也受 `MAX_SCREENSHOT_PIXELS` 限制，避免解码时按超大尺寸放大。
token 只以 `SHA-256(SECRET_KEY || token)` 形式入库；日志不输出原始 token。

## 6. 测试证据

- `server/tests/security.rs`：开关权限、token 绑定、PNG/JPEG、整幅缩放、像素偏移、
  非 16 倍数偏移的原生裁剪、满高竖条/满宽横条、48-bit 与 36-bit 边界、
  DPR=2、旧光栅布局兼容、多 token 正确归属、跨项目/未知 token/纯色拒绝、
  大小/像素限制、审计筛选/分页/CSV/关闭后保留与清理、缺少 CSRF 与 editor 解码拒绝。
- `tests/unit/watermark.test.ts`：CRC 校验向量、144 bit 展开、12×12 超胞平铺、
  低色差绘制调用。
- `tests/unit/playbackAudit.test.tsx`：start/heartbeat/stop、页面隐藏、服务端失效后停跳。
- `tests/e2e-remote/watermark-audit.spec.ts`：真实 Chromium 截图（PNG/JPEG/缩放/偏移）
  经真实后端解码还原管理员与 viewer、跨项目/跨用户隔离、关闭开关后失败、审计 UI/CSV。
- 四数据库迁移矩阵与 Docker smoke 见 README。
