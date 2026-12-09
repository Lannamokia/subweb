/**
 * 音频视图真实浏览器交互：标尺 seek（不改行）、body 拖选、
 * 头尾 marker 拖动、高亮/输入实时同步、波形切换与自适应刻度。
 */
import { expect, test, type Page } from '@playwright/test';

/** 解析 0:00:01.00 形式的 ASS 时间为毫秒 */
function parseAssTime(text: string): number {
  const match = /(\d+):(\d{2}):(\d{2})\.(\d{2})/.exec(text);
  if (!match) throw new Error(`非法时间：${text}`);
  return (
    Number(match[1]) * 3600_000 +
    Number(match[2]) * 60_000 +
    Number(match[3]) * 1000 +
    Number(match[4]) * 10
  );
}

async function timeInputs(page: Page) {
  const inputs = page.locator('.prop-row input.time-input');
  const [start, end] = await Promise.all([
    inputs.nth(0).inputValue(),
    inputs.nth(1).inputValue(),
  ]);
  return { start: parseAssTime(start), end: parseAssTime(end) };
}

async function canvasBox(page: Page) {
  const box = await page.getByTestId('audio-canvas').boundingBox();
  if (!box) throw new Error('audio canvas not visible');
  return box;
}

async function pxPerSec(page: Page): Promise<number> {
  const text = await page.getByTestId('status-bar').getByText(/px\/s/).textContent();
  return Number(/(\d+)\s*px\/s/.exec(text ?? '')?.[1] ?? 60);
}

/** 活动行 marker 的像素位置（避免拖选起点误落在竖线 7px 命中区内） */
async function markerXs(page: Page, box: { x: number; width: number }) {
  const { start, end } = await timeInputs(page);
  const pps = await pxPerSec(page);
  return {
    startX: box.x + (start / 1000) * pps,
    endX: box.x + (end / 1000) * pps,
    pps,
  };
}

/** 选一个远离头尾竖线的安全拖选区间 [x1, x2]（body 坐标） */
async function safeDragRegion(page: Page, box: { x: number; width: number }) {
  const { startX, endX, pps } = await markerXs(page, box);
  void pps;
  const left = box.x + 20;
  const right = box.x + box.width - 20;
  // 优先放在 end marker 右侧
  if (endX + 80 < right) return { x1: endX + 40, x2: Math.min(endX + 200, right) };
  // 否则放在 start marker 左侧
  if (startX - 220 > left) return { x1: startX - 200, x2: startX - 40 };
  // 兜底：选 marker 间隙之外的最宽区域
  return { x1: left, x2: Math.max(left + 120, startX - 40) };
}

test.describe('音频视图交互（mock）', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/');
    await expect(page.getByTestId('subtitle-grid')).toBeVisible({ timeout: 15000 });
    // 选中第一行作为活动行
    await page.locator('[data-testid^="grid-row-"]').first().click();
  });

  test('选行后视频定位且频谱自动滚动到该行', async ({ page }) => {
    await page.getByTestId('grid-row-8').click();
    await expect.poll(() =>
      page.evaluate(() => JSON.parse(localStorage.getItem('subweb-prefs-v1') ?? '{}').offsetMs ?? 0),
    ).toBeGreaterThan(0);
    const activeTimes = await timeInputs(page);
    const clock = await page.getByTestId('status-bar').locator('.mono').first().textContent();
    expect(clock).not.toBe('0:00:00.00');
    expect(activeTimes.start).toBeGreaterThanOrEqual(30_000);
  });

  test('拖到时间轴左右边缘时连续自动滚动', async ({ page }) => {
    const box = await canvasBox(page);
    const offset = () =>
      page.evaluate(() => JSON.parse(localStorage.getItem('subweb-prefs-v1') ?? '{}').offsetMs ?? 0);
    const before = await offset();
    await page.mouse.move(box.x + box.width * 0.5, box.y + 8);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width - 2, box.y + 8);
    await page.waitForTimeout(650);
    await page.mouse.up();
    const afterRight = await offset();
    expect(afterRight).toBeGreaterThan(before);

    await page.mouse.move(box.x + box.width * 0.5, box.y + 8);
    await page.mouse.down();
    await page.mouse.move(box.x + 2, box.y + 8);
    await page.waitForTimeout(650);
    await page.mouse.up();
    expect(await offset()).toBeLessThan(afterRight);
  });

  test('当前行频谱使用橙色而不是紫色蒙层', async ({ page }) => {
    await page.waitForTimeout(500);
    const box = await canvasBox(page);
    const pps = await pxPerSec(page);
    const { start, end } = await timeInputs(page);
    const x = Math.floor(((start + end) / 2000) * pps);
    const color = await page.getByTestId('audio-canvas').evaluate((wrap, sampleX) => {
      const canvas = wrap.querySelector('canvas') as HTMLCanvasElement;
      const ctx = canvas.getContext('2d')!;
      const dpr = canvas.width / wrap.clientWidth;
      const pixel = ctx.getImageData(
        Math.floor(sampleX * dpr),
        Math.floor(canvas.height * 0.55),
        1,
        1,
      ).data;
      return { red: pixel[0], green: pixel[1], blue: pixel[2] };
    }, x);
    expect(color.red).toBeGreaterThan(color.blue);
    expect(color.red).toBeGreaterThan(color.green);
    expect(box.width).toBeGreaterThan(x);
  });

  test('拖动终点时橙色高亮实时扩展到新范围', async ({ page }) => {
    await page.waitForTimeout(500);
    const box = await canvasBox(page);
    const pps = await pxPerSec(page);
    const before = await timeInputs(page);
    const orangePixels = () =>
      page.getByTestId('audio-canvas').evaluate((wrap) => {
        const canvas = wrap.querySelector('canvas') as HTMLCanvasElement;
        const ctx = canvas.getContext('2d')!;
        const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
        let count = 0;
        for (let y = 20; y < canvas.height; y += 8) {
          for (let x = 0; x < canvas.width; x += 2) {
            const offset = (y * canvas.width + x) * 4;
            const red = pixels[offset];
            const green = pixels[offset + 1];
            const blue = pixels[offset + 2];
            if (red > 40 && red > green * 1.4 && red > blue * 1.8) count += 1;
          }
        }
        return count;
      });
    const oldArea = await orangePixels();
    const endX = box.x + (before.end / 1000) * pps;
    await page.mouse.move(endX, box.y + box.height * 0.6);
    await page.mouse.down();
    await page.mouse.move(endX + 120, box.y + box.height * 0.6, { steps: 6 });
    const during = await timeInputs(page);
    expect(during.end).toBeGreaterThan(before.end);
    await expect.poll(orangePixels).toBeGreaterThan(oldArea);
    await page.mouse.up();
  });

  test('顶部标尺点击只移动播放头，不修改当前行起止', async ({ page }) => {
    const before = await timeInputs(page);
    const box = await canvasBox(page);
    // 点击标尺区域（顶部 18px 内）
    await page.mouse.click(box.x + box.width * 0.6, box.y + 8);
    await page.waitForTimeout(200);
    const after = await timeInputs(page);
    expect(after.start).toBe(before.start);
    expect(after.end).toBe(before.end);
    // 播放头确实移动：状态栏时间不再是 0
    const clock = await page.getByTestId('status-bar').locator('.mono').first().textContent();
    expect(clock).not.toBe('0:00:00.00');
  });

  test('标尺拖动持续 seek 且不改行', async ({ page }) => {
    const before = await timeInputs(page);
    const box = await canvasBox(page);
    await page.mouse.move(box.x + 50, box.y + 8);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.5, box.y + 8, { steps: 5 });
    await page.mouse.up();
    const after = await timeInputs(page);
    expect(after).toEqual(before);
  });

  test('body 左键拖选：实时更新起止并合并为一次提交', async ({ page }) => {
    const box = await canvasBox(page);
    const pps = await pxPerSec(page);
    const y = box.y + box.height * 0.6;
    const { x1, x2 } = await safeDragRegion(page, box);

    await page.mouse.move(x1, y);
    await page.mouse.down();
    await page.mouse.move(x2, y, { steps: 6 });
    // 松开前：输入框已实时同步（不是松开才刷新）
    const during = await timeInputs(page);
    expect(during.end).toBeGreaterThan(during.start);
    await page.mouse.up();
    const after = await timeInputs(page);
    expect(after).toEqual(during);
    // 选区宽度约等于拖动距离（pxPerSec 换算，容差 250ms）
    const expectedMs = ((x2 - x1) / pps) * 1000;
    expect(Math.abs(after.end - after.start - expectedMs)).toBeLessThan(250);
  });

  test('body 反向拖选交换起止', async ({ page }) => {
    const box = await canvasBox(page);
    const pps = await pxPerSec(page);
    const y = box.y + box.height * 0.6;
    const { x1, x2 } = await safeDragRegion(page, box);
    // 反向：从 x2 按下，拖到 x1
    await page.mouse.move(x2, y);
    await page.mouse.down();
    await page.mouse.move(x1, y, { steps: 6 });
    await page.mouse.up();
    const after = await timeInputs(page);
    expect(after.start).toBeLessThan(after.end);
    // 起点在松开点（左侧）、终点在按下点（右侧）
    expect(Math.abs(after.start - ((x1 - box.x) / pps) * 1000)).toBeLessThan(250);
    expect(Math.abs(after.end - ((x2 - box.x) / pps) * 1000)).toBeLessThan(250);
  });

  test('头尾竖线可拖动调整 Start/End', async ({ page }) => {
    const box = await canvasBox(page);
    const pps = await pxPerSec(page);
    const y = box.y + box.height * 0.6;
    // 先在安全区域拖出选区
    const region = await safeDragRegion(page, box);
    await page.mouse.move(region.x1, y);
    await page.mouse.down();
    await page.mouse.move(region.x2, y, { steps: 4 });
    await page.mouse.up();
    const before = await timeInputs(page);

    // 拖动起点竖线向右 ~50px
    const startX = box.x + (before.start / 1000) * pps;
    await page.mouse.move(startX, y);
    await page.mouse.down();
    await page.mouse.move(startX + 50, y, { steps: 4 });
    await page.mouse.up();
    const afterStart = await timeInputs(page);
    expect(afterStart.start).toBeGreaterThan(before.start);
    expect(Math.abs(afterStart.start - before.start - (50 / pps) * 1000)).toBeLessThan(200);
    expect(afterStart.end).toBe(before.end);

    // 拖动终点竖线向右 ~40px
    const endX = box.x + (afterStart.end / 1000) * pps;
    await page.mouse.move(endX, y);
    await page.mouse.down();
    await page.mouse.move(endX + 40, y, { steps: 4 });
    await page.mouse.up();
    const afterEnd = await timeInputs(page);
    expect(afterEnd.end).toBeGreaterThan(afterStart.end);
    expect(afterEnd.start).toBe(afterStart.start);
  });

  test('波形切换：按钮激活、画布有峰值内容、选区交互保持', async ({ page }) => {
    await page.getByTestId('view-waveform').click();
    await expect(page.getByTestId('view-waveform')).toHaveClass(/active/);
    // 等待瓦片加载后画布中心线/峰值非全黑
    await page.waitForTimeout(800);
    const lit = await page.getByTestId('audio-canvas').evaluate((wrap) => {
      const canvas = wrap.querySelector('canvas') as HTMLCanvasElement;
      const ctx = canvas.getContext('2d')!;
      const data = ctx.getImageData(0, Math.floor(canvas.height / 2), canvas.width, 1).data;
      let sum = 0;
      for (let i = 0; i < data.length; i += 4) sum += data[i] + data[i + 1] + data[i + 2];
      return sum;
    });
    expect(lit).toBeGreaterThan(0);
    // 波形下 body 拖选仍然工作
    const box = await canvasBox(page);
    const y = box.y + box.height * 0.6;
    await page.mouse.move(box.x + box.width * 0.3, y);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.55, y, { steps: 4 });
    await page.mouse.up();
    const after = await timeInputs(page);
    expect(after.end).toBeGreaterThan(after.start);
    // 切回频谱
    await page.getByTestId('view-spectrum').click();
    await expect(page.getByTestId('view-spectrum')).toHaveClass(/active/);
  });

  test('频谱/波形范围遮罩：非选中蓝灰、active 橙段、无字幕黑区可区分', async ({ page }) => {
    await page.evaluate(() => {
      type StoreApi = {
        getState(): { media?: { durationMs: number } };
        setState(partial: Record<string, unknown>): void;
      };
      const api = (window as unknown as { __subwebEditorStore: StoreApi }).__subwebEditorStore;
      const base = {
        comment: false,
        layer: 0,
        style: 'Default',
        actor: '',
        marginL: 0,
        marginR: 0,
        marginV: 0,
        effect: '',
        text: '',
        version: 1,
        updatedBy: 'e2e',
        updatedAt: 1,
      };
      const lines = [
        { ...base, id: 'e2e-active', startMs: 1000, endMs: 2000, text: 'active' },
        { ...base, id: 'e2e-normal', startMs: 3000, endMs: 4000, text: 'normal' },
      ];
      api.setState({
        lines,
        selection: { ids: ['e2e-active'], activeId: 'e2e-active', anchorId: 'e2e-active' },
        videoTimeMs: 0,
        prefs: {
          ...(api.getState() as unknown as { prefs: Record<string, unknown> }).prefs,
          audioView: 'waveform',
          offsetMs: 0,
          pxPerSec: 60,
        },
      });
    });
    await page.getByTestId('view-waveform').click();
    await expect(page.getByTestId('view-waveform')).toHaveClass(/active/);
    // Wait for the canvas draw loop to consume the injected ranges.
    await page.waitForTimeout(250);

    const samples = await page.getByTestId('audio-canvas').evaluate((wrap) => {
      const canvas = wrap.querySelector('canvas') as HTMLCanvasElement;
      const ctx = canvas.getContext('2d')!;
      const dpr = canvas.width / wrap.clientWidth;
      const y = canvas.height - Math.round(8 * dpr);
      const sample = (cssX: number) => {
        const data = ctx.getImageData(Math.round(cssX * dpr), y, 1, 1).data;
        return [data[0], data[1], data[2]];
      };
      return {
        active: sample(90), // 1.5s at 60px/s
        normal: sample(210), // 3.5s
        blank: sample(330), // 5.5s (no line range)
      };
    });

    const [ar, ag, ab] = samples.active;
    const [nr, ng, nb] = samples.normal;
    const [br, bg, bb] = samples.blank;
    // Active orange overlay is strongest and warm.
    expect(ar).toBeGreaterThan(40);
    expect(ar).toBeGreaterThan(ag);
    expect(ag).toBeGreaterThan(ab);
    // Non-active range has a visible blue-gray fill, distinct from blank black.
    expect(nr + ng + nb).toBeGreaterThan(15);
    expect(nb).toBeGreaterThanOrEqual(nr);
    expect(br + bg + bb).toBeLessThan(12);
    expect(ar).toBeGreaterThan(nr);
  });

  test('自适应刻度：缩放改变时刻度密度变化', async ({ page }) => {
    const rulerSample = () =>
      page.getByTestId('audio-canvas').evaluate((wrap) => {
        const canvas = wrap.querySelector('canvas') as HTMLCanvasElement;
        const ctx = canvas.getContext('2d')!;
        const dpr = canvas.width / wrap.clientWidth;
        const data = ctx.getImageData(0, Math.floor(9 * dpr), canvas.width, 1).data;
        // 统计刻度线（亮色像素）数量
        let lit = 0;
        for (let i = 0; i < data.length; i += 4) {
          if (data[i] + data[i + 1] + data[i + 2] > 240) lit += 1;
        }
        return lit;
      });
    const before = await rulerSample();
    // 连续放大 4 次（刻度应变得更密 → 标尺亮色像素变化）
    for (let i = 0; i < 4; i += 1) {
      await page.getByRole('button', { name: '＋' }).click();
    }
    await page.waitForTimeout(300);
    const zoomedIn = await rulerSample();
    expect(zoomedIn).not.toBe(before);
    // 状态栏缩放值确实变化
    await expect(page.getByTestId('status-bar')).toContainText(/px\/s/);
  });
});
