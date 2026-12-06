import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect } from '@playwright/test';
import { test } from './test';

const username = process.env.SUBWEB_ADMIN_USER ?? 'admin';
const password = process.env.SUBWEB_ADMIN_PASSWORD ?? 'test-pass-123';

const ASS = `[Script Info]
ScriptType: v4.00+
PlayResX: 1920
PlayResY: 1080
WrapStyle: 2

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,Arial,48,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,0,0,7,0,0,0,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:01.00,0:00:05.00,Default,,0,0,0,,{\\an7\\pos(760,440)\\p1\\bord0\\shad0\\c&H0000FF&}m 0 0 l 400 0 400 200 0 200
`;

test('real backend + HLS asset + JASSUB renders pixels in the editor', async ({ context, page }) => {
  test.setTimeout(180_000);
  const name = `jassub-${Date.now()}`;
  const login = await context.request.post('/api/auth/login', {
    data: { username, password },
  });
  expect(login.ok()).toBeTruthy();
  const loginBody = (await login.json()) as { user: { csrfToken: string } };
  const csrf = loginBody.user.csrfToken;
  const csrfHeaders = { 'X-CSRF-Token': csrf };
  const preview = await context.request.post('/api/projects/import-preview', {
    headers: csrfHeaders,
    data: { name, ass: ASS },
  });
  expect(preview.ok()).toBeTruthy();
  const previewBody = (await preview.json()) as { uploadId: string };
  const created = await context.request.post('/api/projects', {
    headers: csrfHeaders,
    data: {
      name,
      uploadId: previewBody.uploadId,
      chineseStyle: 'Default',
      foreignStyle: 'Default',
    },
  });
  expect(created.ok()).toBeTruthy();
  const project = (await created.json()) as { id: string };
  const mediaBytes = readFileSync(resolve('fixtures/test-media.mp4'));
  const uploaded = await context.request.post(`/api/projects/${project.id}/media`, {
    headers: csrfHeaders,
    multipart: {
      file: { name: 'test-media.mp4', mimeType: 'video/mp4', buffer: mediaBytes },
    },
  });
  expect(uploaded.ok()).toBeTruthy();
  let ready = false;
  let assetId = '';
  for (let attempt = 0; attempt < 120; attempt += 1) {
    const response = await context.request.get(`/api/projects/${project.id}/media`);
    const status = (await response.json()) as { state: string; backend?: string; assetId?: string };
    if (status.state === 'ready') {
      expect(status.backend).toBeTruthy();
      assetId = status.assetId ?? '';
      ready = true;
      break;
    }
    if (status.state === 'failed' || status.state === 'cancelled') {
      throw new Error(`media failed: ${JSON.stringify(status)}`);
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 1000));
  }
  expect(ready).toBe(true);
  expect(assetId).not.toBe('');
  const manifestResponse = await context.request.get(`/api/media/${assetId}/spectrum/manifest.json`);
  expect(manifestResponse.ok()).toBeTruthy();
  const manifest = (await manifestResponse.json()) as {
    sampleRate: number;
    fftSize: number;
    hopSize: number;
    binCount: number;
    version: number;
  };
  expect(manifest).toMatchObject({
    sampleRate: 48000,
    fftSize: 1024,
    hopSize: 64,
    binCount: 512,
    version: 3,
  });
  const tile = await context.request.get(`/api/media/${assetId}/spectrum/0/0.bin?v=3`);
  expect(tile.ok()).toBeTruthy();
  expect((await tile.body()).byteLength).toBe(512 * 512);

  await page.goto('/?jassub-debug=1', { waitUntil: 'networkidle' });
  const grid = page.getByTestId('grid-row-0');
  const projectButton = page.locator('.project-item').filter({ hasText: name });
  await projectButton.waitFor({ state: 'visible', timeout: 30_000 });
  await projectButton.click();
  await expect(grid).toBeVisible({ timeout: 30_000 });
  await page.waitForFunction(
    () =>
      (window as unknown as { __subwebJassubApp?: { ready: boolean } }).__subwebJassubApp
        ?.ready === true,
    { timeout: 30_000 },
  );
  const info = await page.evaluate(
    () =>
      (
        window as unknown as {
          __subwebJassubApp: {
            info(): { layout: { playResX: number; playResY: number; contentWidth: number }; diagnostics: string[] };
          };
        }
      ).__subwebJassubApp.info(),
  );
  expect(info.layout.playResX).toBe(1920);
  expect(info.layout.playResY).toBe(1080);
  await expect(page.getByTestId('jassub-error')).toHaveCount(0);
  await grid.click();
  await page.keyboard.press('Control+1');
  await page.waitForTimeout(500);
  const measured = await page.evaluate(
    async () =>
      (
        window as unknown as {
          __subwebJassubApp: {
            measure(ms: number): Promise<{ alpha: number; red: number; width: number; height: number }>;
          };
        }
      ).__subwebJassubApp.measure(1200),
  );
  expect(measured.alpha).toBeGreaterThan(1000);
  expect(measured.red).toBeGreaterThan(1000);
  const resources = await page.evaluate(() =>
    performance
      .getEntriesByType('resource')
      .map((entry) => entry.name)
      .filter((entry) => entry.includes('worker') || entry.includes('.wasm')),
  );
  expect(resources.some((entry) => entry.includes('worker'))).toBe(true);

  await page.reload({ waitUntil: 'networkidle' });
  await expect(page.getByTestId('project-gallery')).toBeVisible({ timeout: 30_000 });
  const coverCard = page.locator('.project-poster-card').filter({ hasText: name });
  await coverCard.getByRole('button', { name: '设置封面' }).click();
  await page.getByRole('tab', { name: '从视频中选帧' }).click();
  await expect(page.getByTestId('frame-picker')).toBeVisible();
  const useFrame = page.getByRole('button', { name: '截取此帧并进入裁剪' });
  await expect(useFrame).toBeEnabled({ timeout: 60_000 });
  await useFrame.click();
  await expect(page.getByTestId('cover-cropper')).toBeVisible();
  await expect(page.getByRole('button', { name: '保存封面' })).toBeEnabled();
  await page.getByRole('button', { name: '保存封面' }).click();
  await expect(page.getByTestId('cover-dialog')).toHaveCount(0);
  await expect(coverCard.locator('img')).toBeVisible({ timeout: 15_000 });
  await expect(coverCard.locator('img')).toHaveAttribute('src', /\/cover\?v=\d+$/);
});
