# JASSUB / libass 预览与 PlayRes 多分辨率验收

## 实现

- `src/media/jassubPreview.ts`：本地打包 worker/WASM/default.woff2；canvas-only 模式。
- 固定 `storage = PlayResX/PlayResY`，渲染尺寸 = 视频内容矩形 × DPR；使用 JASSUB
  renderer `_resizeCanvas(renderW, renderH, playResX, playResY)` 分离 render/storage。
- Canvas 内容矩形由视频 intrinsic 与容器 CSS 计算，扣除 letterbox/pillarbox；
  `ResizeObserver`、video `metadata/resize`、hls.js `LEVEL_SWITCHED`、DPR 变化都会重算。
- 编辑 150ms 节流 `freeTrack()` + `setTrack()`；卸载/项目切换 `destroy()` 终止 worker。
- `src/utils/previewAss.ts` 按 libass 默认规则解析/推导 PlayRes，诊断缺失/非法/比例不一致。
- `/?jassub-test=1` 使用合成时钟和固定 1920×1080 测试稿。

## 实测像素几何（Playwright，800×600 容器，内容矩形 800×450@y=75）

| 时间 | 元素 | 期望 | 实测 |
|---|---|---|---|
| 0.5s | 红绘图 \pos(0,0) 200×200 | x 0–83.3, y 0–83.3 | x 0–83, y 0–83 |
| 1.5s | 绿绘图 \pos(860,440) | x 358.3–441.7, y 183.3–266.7 | x 358–441, y 183–266 |
| 2.1s | 蓝绘图 \move 起点 | x≈35.8 | x 35 |
| 3.9s | 蓝绘图 \move 终点 | x≈680.8 | x 680–764 |
| 4.5s | 黄绘图 \clip(0,700,960,900) | x 0–400, y 291.7–375 | x 0–399, y 292–374 |
| 5.5s | 品红 \org(960,540)\frz45 | 中心 400,225；宽约117 | 中心 399.5,224.5；宽117 |
| 6.5s | 白字 \an2 + Style MarginV=40 | 中心 x≈400，底边贴近 450 | 中心 399，底边 446 |

- Comment 中相同红色绘图未被渲染（红色只出现在左上 \pos 区域）。
- 实际 render 尺寸 1920×1080 / 1280×720 / 640×360 下，同一 200×200 @(0,0) 绘图边界分别为
  ≈200×200、133×133、67×67，归一化位置一致；内容矩形和 DPR 改变后也一致。
- 1280×720 / 640×360 “ABR 档位”切换后同一红绘图仍为 x 0–83，PlayRes 保持 1920×1080。
- 600×800 容器内容矩形 600×337.5@y=231.25；红绘图归一化位置不变。
- DPR=2 时 render 1600×900，红绘图 x 0–166；归一化位置不变。
- 无 PlayRes 测试稿按 384×288 渲染，诊断提示默认值；64 单位方块在 800×450 上实测
  133×99/100 像素，160,112 锚点实测 x333/y175，符合 384×288 映射。
- 真实后端测试：上传 HLS 资产后编辑器加载 JASSUB，`\\pos(760,440)` 红色绘图在
  Canvas 中 alpha/red 像素 >1000，worker 资源已加载。

## 边界

- Playwright bundled Chromium 不含 H.264/AAC，视频帧解码需目标浏览器手工确认；
  JASSUB 几何测试使用合成时钟，不依赖视频解码。
- 仅内嵌且可解码的字体附件可传给 JASSUB；文件名引用/损坏附件在诊断中明示并回退。
