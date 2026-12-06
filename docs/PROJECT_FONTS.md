# 项目级自定义字体

## 存储与隔离

- 表 `project_fonts`（四库迁移 0003）保存 project id、字体 id、原文件名、随机存储名、
  family/subfamily、格式、大小、SHA-256、上传者和时间。
- 文件路径：`DATA_DIR/fonts/<project_id>/<uuid>.<ttf|otf|woff|woff2>`；不写入全局字体目录，
  不使用原文件名拼路径。删除项目会删除该目录；数据库行随项目级联删除。
- 唯一约束 `(project_id, sha256)`：同项目重复内容返回 409；同名不同内容允许；不同项目
  完全隔离。
- 限制：`MAX_FONT_BYTES`、`MAX_PROJECT_FONTS`、`MAX_PROJECT_FONT_BYTES`。

## 格式与校验

- TTF/OTF：SFNT 解析 + `ttf-parser` face/glyph/name 表校验。
- WOFF/WOFF2：先解码为 SFNT（oxifont-webfont / woff2-patched），再执行同样校验。
- TTC/OTC：当前 JASSUB/libass 预览链不能可靠选择集合字形，明确拒绝并返回诊断。
- family/subfamily 取 name 表 ID 16/1、17/2；ASS Style/`\fn` 使用 family。
- 下载原文件；`/sfnt` 端点对 WOFF/WOFF2 返回解码后 SFNT 供 JASSUB。

## 权限

- viewer：列表、原文件下载、SFNT 下载。
- editor/owner：上传、删除；上传/删除需要 CSRF。
- 所有读取/删除 SQL 都同时约束 `project_id` 与 `font_id`；跨项目返回 404。

## JASSUB 加载

- `RemoteBackend.loadProjectFonts()` 只请求当前项目 `/fonts` 与 `/attachments`。
- 项目字体通过 `?/sfnt` 加载，ASS 内嵌字体附件通过 `decode_attachment + parse_font` 校验后加载。
- 上传/删除后 `fontRevision++`，VideoPanel 销毁旧 JASSUB worker 并重新加载当前项目字体；
  `selectProject` 清空字体缓存。
- PlayRes、多分辨率、ABR/DPR 坐标策略不变。

## 实测

- Rust `project_fonts_are_isolated_validated_and_cleaned_up`：
  - 两项目上传同名 `same.ttf` 但不同内容，列表/下载/SFNT 各自隔离；
  - 跨项目 GET/DELETE 404；
  - viewer 列表/下载 200，上传/删除 403；editor 上传/删除 200；
  - 重复内容 409；同名不同内容允许；
  - 非法字体 400，TTC 400 且包含 TTC/OTC 诊断；
  - 单文件/数量/总容量超限分别被拒绝；
  - 删除字体只移除对应文件；删除项目只移除该项目字体目录，另一项目不受影响。
- `tests/e2e-remote/project-fonts.spec.ts`：
  - 上传 `SubwebGlyph`（PUA 方块条）前 JASSUB 无正确字形；
  - 上传后 Canvas 像素 bbox 长宽比 >3，证明自定义字体实际被 libass 使用；
  - 切到另一项目（只装有不同 family 字体）bbox 比例 <2，证明无字体串项目；
  - 切回后恢复；删除后预览回退，另一项目字体仍存在；
  - worker/canvas 数量始终为 1。

## ZIP 递归导入

`POST /api/projects/{id}/fonts/import-zip`（editor+，CSRF，multipart `file`）递归遍历任意
子目录，对每个条目独立执行单字体上传的 magic/TTC/去重/限额校验。响应：

```json
{ "totalEntries": 0, "fontEntries": 0, "imported": [], "skipped": [], "errors": [] }
```

- 只处理 `.ttf/.otf/.woff/.woff2`（大小写不敏感）；目录、`__MACOSX/`、其他文件进入
  `skipped`；同内容重复进入 `skipped`（原因“内容重复”）；损坏/加密/非法路径进入
  `errors` 或 `skipped`，单项失败不影响其余条目。
- ZIP 条目名只用于响应明细，落盘仍用 UUID；祖先目录不会被创建或覆盖。
- 限额：`MAX_FONT_ZIP_BYTES`（上传字节）、`MAX_FONT_ZIP_ENTRIES`、`MAX_FONT_ZIP_UNCOMPRESSED_BYTES`
  （按中央目录声明与实际读取双重限制），单字体仍受 `MAX_FONT_BYTES` 与项目数量/容量限制。
- 测试：`server/tests/font_zip.rs` 覆盖嵌套目录、混合文件、重复、损坏、AES 加密、
  路径穿越、条目数/字节/解压总量限制、viewer 403 与缺少 CSRF。
