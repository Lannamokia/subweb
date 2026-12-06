import { expect, type Page } from '@playwright/test';
import { test } from './test';

interface Bounds {
  count: number;
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

interface Measurement {
  width: number;
  height: number;
  alphaPixels: number;
  red: Bounds;
  green: Bounds;
  yellow: Bounds;
  blue: Bounds;
  magenta: Bounds;
  white: Bounds;
}

interface Info {
  layout: {
    containerWidth: number;
    containerHeight: number;
    contentX: number;
    contentY: number;
    contentWidth: number;
    contentHeight: number;
    renderWidth: number;
    renderHeight: number;
    playResX: number;
    playResY: number;
    devicePixelRatio: number;
    intrinsicWidth: number;
    intrinsicHeight: number;
  };
  diagnostics: string[];
  playRes: { x: number; y: number };
  resources: string[];
  canvasCount: number;
}

async function ready(page: Page): Promise<void> {
  await page.waitForFunction(
    () => (window as unknown as { __subwebJassub?: { ready: boolean } }).__subwebJassub?.ready === true,
    { timeout: 30_000 },
  );
}

async function info(page: Page): Promise<Info> {
  return page.evaluate(
    () => (window as unknown as { __subwebJassub: { info(): Info } }).__subwebJassub.info(),
  ) as Promise<Info>;
}

async function measure(page: Page, timeMs: number): Promise<Measurement> {
  return page.evaluate(
    (ms) =>
      (window as unknown as { __subwebJassub: { measure(t: number): Promise<Measurement> } })
        .__subwebJassub.measure(ms),
    timeMs,
  ) as Promise<Measurement>;
}

async function setViewport(page: Page, width: number, height: number, dpr?: number): Promise<void> {
  await page.evaluate(
    ([w, h, d]) =>
      (
        window as unknown as {
          __subwebJassub: { setViewport(w: number, h: number, d?: number): Promise<void> };
        }
      ).__subwebJassub.setViewport(w as number, h as number, d as number | undefined),
    [width, height, dpr] as const,
  );
}

async function setRendition(page: Page, width: number, height: number): Promise<void> {
  await page.evaluate(
    ([w, h]) =>
      (
        window as unknown as {
          __subwebJassub: { setRendition(w: number, h: number): Promise<void> };
        }
      ).__subwebJassub.setRendition(w as number, h as number),
    [width, height] as const,
  );
}

function expectClose(actual: number, expected: number, tolerance = 3): void {
  expect(Math.abs(actual - expected)).toBeLessThanOrEqual(tolerance);
}

test('JASSUB loads local worker/WASM and renders style/override tags with real pixels', async ({
  page,
}) => {
  await page.goto('/?jassub-test=1', { waitUntil: 'networkidle' });
  await ready(page);
  const meta = await info(page);
  expect(meta.resources.some((url) => url.includes('worker'))).toBe(true);
  expect(meta.canvasCount).toBe(1);
  expect(meta.playRes).toEqual({ x: 1920, y: 1080 });
  expect(meta.layout.contentWidth).toBeCloseTo(800, 0);
  expect(meta.layout.contentHeight).toBeCloseTo(450, 0);
  expect(meta.layout.contentY).toBeCloseTo(75, 0);

  const red = await measure(page, 500);
  expect(red.alphaPixels).toBeGreaterThan(3000);
  expectClose(red.red.x0, 0);
  expectClose(red.red.y0, 0);
  expectClose(red.red.x1, (200 / 1920) * 800);
  expectClose(red.red.y1, (200 / 1080) * 450);
  // Comment event uses the same red drawing in the center and must not render.
  expect(red.red.x1).toBeLessThan(200);

  const green = await measure(page, 1500);
  expectClose((green.green.x0 + green.green.x1) / 2, 400);
  expectClose((green.green.y0 + green.green.y1) / 2, 225);

  const moveStart = await measure(page, 2100);
  const moveEnd = await measure(page, 3900);
  expect(moveStart.blue.x0).toBeLessThan(50);
  expect(moveEnd.blue.x1).toBeGreaterThan(750);

  const clipped = await measure(page, 4500);
  expect(clipped.yellow.x0).toBeLessThanOrEqual(2);
  expect(clipped.yellow.x1).toBeLessThanOrEqual(405);
  expect(clipped.yellow.x1).toBeGreaterThan(390);
  expectClose(clipped.yellow.y0, (700 / 1080) * 450);

  const rotated = await measure(page, 5500);
  expectClose((rotated.magenta.x0 + rotated.magenta.x1) / 2, 400);
  expectClose((rotated.magenta.y0 + rotated.magenta.y1) / 2, 225);
  expect(rotated.magenta.x1 - rotated.magenta.x0).toBeGreaterThan(110);

  const aligned = await measure(page, 6500);
  expectClose((aligned.white.x0 + aligned.white.x1) / 2, 400, 8);
  expect(aligned.white.y1).toBeGreaterThan(425);
  expect(aligned.white.y1).toBeLessThanOrEqual(450);
});

test('PlayRes stays fixed across ABR renditions, CSS letterbox and DPR', async ({ page }) => {
  await page.goto('/?jassub-test=1', { waitUntil: 'networkidle' });
  await ready(page);
  const baseline = await measure(page, 500);
  expectClose(baseline.red.x1, 83);

  for (const [width, height] of [
    [1920, 1080],
    [1280, 720],
    [640, 360],
  ] as const) {
    await setViewport(page, width, height, 1);
    const layout = (await info(page)).layout;
    expect(layout.renderWidth).toBe(width);
    expect(layout.renderHeight).toBe(height);
    const pixels = await measure(page, 500);
    expectClose(pixels.red.x1, (200 / 1920) * width);
    expectClose(pixels.red.y1, (200 / 1080) * height);
  }
  await setViewport(page, 800, 600, 1);

  await setRendition(page, 1280, 720);
  const hd = await measure(page, 500);
  await setRendition(page, 640, 360);
  const low = await measure(page, 500);
  expect(low.red.x1).toBeCloseTo(baseline.red.x1, 0);
  expect(hd.red.x1).toBeCloseTo(baseline.red.x1, 0);
  expect((await info(page)).playRes).toEqual({ x: 1920, y: 1080 });

  await setViewport(page, 600, 800);
  const pillar = await info(page);
  expect(pillar.layout.contentWidth).toBeCloseTo(600, 0);
  expect(pillar.layout.contentHeight).toBeCloseTo(337.5, 0);
  expect(pillar.layout.contentY).toBeGreaterThan(200);
  const pillarPixels = await measure(page, 500);
  expectClose(pillarPixels.red.x1, (200 / 1920) * 600);

  await setViewport(page, 800, 600);
  await page.evaluate(() =>
    (
      window as unknown as {
        __subwebJassub: { setViewport(w: number, h: number, d?: number): Promise<void> };
      }
    ).__subwebJassub.setViewport(800, 600, 2),
  );
  const dpr2 = await info(page);
  expect(dpr2.layout.devicePixelRatio).toBe(2);
  expect(dpr2.layout.renderWidth).toBe(1600);
  expect(dpr2.layout.renderHeight).toBe(900);
  const dpr2Pixels = await measure(page, 500);
  expect(dpr2Pixels.width).toBe(1600);
  expectClose(dpr2Pixels.red.x1, (200 / 1920) * 1600);
});

test('track replacement and missing PlayRes diagnostics', async ({ page }) => {
  await page.goto('/?jassub-test=1', { waitUntil: 'networkidle' });
  await ready(page);
  const before = await measure(page, 1500);
  expectClose((before.green.x0 + before.green.x1) / 2, 400);

  // Full track replacement without recreating the worker.
  await page.evaluate(() =>
    (
      window as unknown as { __subwebJassub: { setAssVariant(name: string): Promise<void> } }
    ).__subwebJassub.setAssVariant('updated'),
  );
  const updated = await measure(page, 1500);
  expectClose(updated.green.x0, 0);
  expectClose(updated.green.y0, 0);
  expect((await info(page)).canvasCount).toBe(1);
  await page.evaluate(() =>
    (
      window as unknown as { __subwebJassub: { setAssVariant(name: string): Promise<void> } }
    ).__subwebJassub.setAssVariant('geometry'),
  );

  await page.evaluate(() =>
    (
      window as unknown as { __subwebJassub: { setVariant(name: string): Promise<void> } }
    ).__subwebJassub.setVariant('no-playres'),
  );
  await ready(page);
  const missing = await info(page);
  expect(missing.playRes).toEqual({ x: 384, y: 288 });
  expect(missing.diagnostics.join('\n')).toContain('默认 384×288');
  const small = await measure(page, 500);
  expectClose(small.green.x1, (64 / 384) * 800);
  expectClose(small.green.y1, (64 / 288) * 450);
  const offset = await measure(page, 1500);
  expectClose(offset.yellow.x0, (160 / 384) * 800);
  expectClose(offset.yellow.y0, (112 / 288) * 450);

  await page.evaluate(() =>
    (window as unknown as { __subwebJassub: { destroy(): Promise<void> } }).__subwebJassub.destroy(),
  );
  await expect(page.locator('.jassub-canvas')).toHaveCount(0);
});
