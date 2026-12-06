import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import {
  MOCK_PROJECTS,
  forceRemoteMode,
  loginViaUi,
  mockRemoteApi,
  snapshotFor,
} from './remoteMock';

interface Variant {
  assetId: string;
  dir: string;
  width: number;
  height: number;
}

const rootDir = () => join(tmpdir(), 'subweb-quality-fixtures');
let wide: Variant | null = null;
let fourThree: Variant | null = null;
let available = false;

function generateVariant(
  name: string,
  videoFilter: string,
  width: number,
  height: number,
): Variant {
  const dir = join(rootDir(), name);
  mkdirSync(join(dir, '0'), { recursive: true });
  mkdirSync(join(dir, '1'), { recursive: true });
  const fixture = join(process.cwd(), 'fixtures', 'test-media.mp4');
  execFileSync(
    'ffmpeg',
    [
      '-y',
      '-i',
      fixture,
      '-filter_complex',
      videoFilter,
      '-map',
      '[o1]',
      '-map',
      '[o2]',
      '-an',
      '-c:v',
      'libvpx-vp9',
      '-deadline',
      'realtime',
      '-cpu-used',
      '8',
      '-g',
      '50',
      '-b:v:0',
      '500k',
      '-b:v:1',
      '1200k',
      '-f',
      'hls',
      '-hls_time',
      '2',
      '-hls_playlist_type',
      'vod',
      '-hls_segment_type',
      'fmp4',
      '-hls_fmp4_init_filename',
      'init.mp4',
      '-hls_flags',
      'independent_segments',
      '-master_pl_name',
      'master.m3u8',
      '-var_stream_map',
      'v:0 v:1',
      '-hls_segment_filename',
      join(dir, '%v', 'seg%05d.m4s'),
      join(dir, '%v', 'stream.m3u8'),
    ],
    { stdio: 'pipe' },
  );
  return { assetId: `asset-${name}`, dir, width, height };
}

test.beforeAll(() => {
  rmSync(rootDir(), { recursive: true, force: true });
  mkdirSync(rootDir(), { recursive: true });
  try {
    wide = generateVariant(
      'wide',
      '[0:v]split=2[v1][v2];[v1]scale=-2:360[o1];[v2]scale=-2:720[o2]',
      1280,
      720,
    );
    fourThree = generateVariant(
      'four-three',
      '[0:v]split=2[v1][v2];[v1]scale=320:240,setsar=1[o1];[v2]scale=640:480,setsar=1[o2]',
      640,
      480,
    );
    available =
      existsSync(join(wide.dir, 'master.m3u8')) &&
      existsSync(join(fourThree.dir, 'master.m3u8'));
  } catch {
    available = false;
  }
});

test.afterAll(() => {
  rmSync(rootDir(), { recursive: true, force: true });
});

async function setupProject(page: Page, variant: Variant): Promise<void> {
  await forceRemoteMode(page);
  await mockRemoteApi(page);
  const snapshot = snapshotFor(MOCK_PROJECTS[0], `画质-${variant.assetId}`);
  const readyMedia = {
    ...snapshot.media,
    state: 'ready' as const,
    progress: 1,
    backend: 'cpu',
    durationMs: 4000,
    width: variant.width,
    height: variant.height,
    fps: 25,
    assetId: variant.assetId,
    profileName: '测试档位',
    renditions: ['高', '低'],
    storageBackend: 'local',
    cacheKey: '1',
  };
  await page.route('**/api/projects/p1', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ...snapshot, media: readyMedia }),
    }),
  );
  await page.route('**/api/projects/p1/media', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(readyMedia),
    }),
  );
  await page.route('**/api/projects/p1/fonts', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: '[]' }),
  );
  await page.route('**/api/projects/p1/attachments', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: '[]' }),
  );
  await page.route(`**/api/media/${variant.assetId}/spectrum/manifest.json**`, (route) =>
    route.fulfill({ status: 404, body: 'missing' }),
  );
  await page.route(`**/api/media/${variant.assetId}/keyframes.json**`, (route) =>
    route.fulfill({ status: 404, body: 'missing' }),
  );
  await page.route('**/api/media/asset-*/hls/**', async (route) => {
    const pathname = new URL(route.request().url()).pathname;
    const match = /\/api\/media\/([^/]+)\/hls\/(.*)$/.exec(pathname);
    const assetId = match?.[1];
    const relative = decodeURIComponent(match?.[2] ?? '');
    const target = assetId === wide?.assetId ? wide : assetId === fourThree?.assetId ? fourThree : null;
    if (!target || !relative) return route.fulfill({ status: 404, body: 'unknown asset' });
    const file = join(target.dir, relative);
    if (!existsSync(file)) return route.fulfill({ status: 404, body: 'missing segment' });
    const contentType = relative.endsWith('.m3u8')
      ? 'application/vnd.apple.mpegurl'
      : relative.endsWith('.m4s')
        ? 'video/iso.segment'
        : 'video/mp4';
    return route.fulfill({ status: 200, contentType, body: readFileSync(file) });
  });

  await loginViaUi(page);
  await page.goto('/?jassub-debug=1');
  await expect(page.getByTestId('project-gallery')).toBeVisible({ timeout: 30_000 });
  await page.locator('button.project-item', { hasText: '项目一' }).click();
  await expect(page.getByTestId('grid-row-0')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('video-stage')).toBeVisible({ timeout: 30_000 });
}

async function stageBox(page: Page) {
  const box = await page.getByTestId('video-stage').boundingBox();
  expect(box).not.toBeNull();
  return box!;
}

async function expectStrictLayout(page: Page, aspect: number): Promise<void> {
  await expect
    .poll(async () => {
      const box = await stageBox(page);
      return Math.abs(box.width / box.height - aspect) < 0.02;
    }, { timeout: 10_000 })
    .toBe(true);
  const stage = await stageBox(page);
  const workspace = (await page.locator('.workspace').boundingBox())!;
  const right = (await page
    .locator('.workspace > .workspace-col:not(.video-workspace-col)')
    .first()
    .boundingBox())!;
  expect(right.width).toBeGreaterThan(300);
  expect(stage.width + right.width).toBeLessThanOrEqual(workspace.width + 2);

  const backgrounds = await page.evaluate(() =>
    ['.video-panel', '.video-canvas-wrap', '.video-stage', '.video-el'].map((selector) => {
      const element = document.querySelector<HTMLElement>(selector);
      return element ? getComputedStyle(element).backgroundColor : 'missing';
    }),
  );
  expect(backgrounds, JSON.stringify(backgrounds)).not.toContain('rgb(0, 0, 0)');

  await page.waitForFunction(
    () =>
      (window as unknown as { __subwebJassubApp?: { ready: boolean } }).__subwebJassubApp
        ?.ready === true,
    { timeout: 30_000 },
  );
  await expect
    .poll(async () => {
      const layout = await page.evaluate(() => {
        const stage = document.querySelector('[data-testid="video-stage"]')!;
        const rect = stage.getBoundingClientRect();
        const app = (
          window as unknown as {
            __subwebJassubApp: {
              info(): {
                layout: {
                  contentX: number;
                  contentY: number;
                  contentWidth: number;
                  contentHeight: number;
                };
              };
            };
          }
        ).__subwebJassubApp;
        const info = app.info().layout;
        return {
          dx: Math.abs(info.contentX),
          dy: Math.abs(info.contentY),
          dw: Math.abs(info.contentWidth - rect.width),
          dh: Math.abs(info.contentHeight - rect.height),
        };
      });
      return layout.dx <= 1.5 && layout.dy <= 1.5 && layout.dw <= 1.5 && layout.dh <= 1.5;
    }, { timeout: 10_000 })
    .toBe(true);
}

test('真实 Chromium HLS：手动档位、严格 16:9、无黑边、JASSUB 贴合与 resize', async ({
  page,
}) => {
  test.skip(!available || !wide, 'ffmpeg is unavailable; generated HLS fixtures were not created');
  test.setTimeout(120_000);
  await setupProject(page, wide!);
  await expectStrictLayout(page, 16 / 9);

  const select = page.getByTestId('quality-select');
  await expect(select).toBeEnabled({ timeout: 30_000 });
  const labels = await select.locator('option').allTextContents();
  expect(labels.some((label) => label.includes('720p'))).toBe(true);
  expect(labels.some((label) => label.includes('360p'))).toBe(true);
  const video = page.getByTestId('video-el');
  await video.evaluate(async (element) => {
    const media = element as HTMLVideoElement;
    media.muted = true;
    await media.play();
  });
  await expect
    .poll(async () => video.evaluate((element) => (element as HTMLVideoElement).videoHeight), {
      timeout: 20_000,
    })
    .toBeGreaterThan(0);

  const value360 = await select.locator('option', { hasText: '360p' }).getAttribute('value');
  await select.selectOption(value360 ?? '');
  await expect
    .poll(async () => video.evaluate((element) => (element as HTMLVideoElement).videoHeight), {
      timeout: 20_000,
    })
    .toBe(360);
  await video.evaluate(async (element) => {
    const media = element as HTMLVideoElement;
    media.currentTime = 0.5;
    if (media.ended) await media.play();
  });
  const before = await video.evaluate((element) => (element as HTMLVideoElement).currentTime);
  const value720 = await select.locator('option', { hasText: '720p' }).getAttribute('value');
  await select.selectOption(value720 ?? '');
  await expect
    .poll(async () => video.evaluate((element) => (element as HTMLVideoElement).videoHeight), {
      timeout: 20_000,
    })
    .toBe(720);
  const after = await video.evaluate((element) => (element as HTMLVideoElement).currentTime);
  expect(after).toBeGreaterThanOrEqual(Math.max(0, before - 0.5));
  await select.selectOption('auto');
  await expect(page.getByTestId('quality-current')).toBeVisible();

  const beforeResize = await stageBox(page);
  await page.setViewportSize({ width: 1280, height: 800 });
  await expect
    .poll(async () => (await stageBox(page)).width, { timeout: 10_000 })
    .not.toBe(beforeResize.width);
  await expectStrictLayout(page, 16 / 9);
});

test('严格比例：4:3 版本同样无黑边、JASSUB 贴合且左右宽度随窗口变化', async ({ page }) => {
  test.skip(
    !available || !fourThree,
    'ffmpeg is unavailable; generated HLS fixtures were not created',
  );
  test.setTimeout(120_000);
  await setupProject(page, fourThree!);
  await expectStrictLayout(page, 4 / 3);
  const fourThreeBox = await stageBox(page);
  const beforeResize = fourThreeBox.width;

  await page.setViewportSize({ width: 1280, height: 800 });
  await expect
    .poll(async () => (await stageBox(page)).width, { timeout: 10_000 })
    .not.toBe(beforeResize);
  await expectStrictLayout(page, 4 / 3);
});
