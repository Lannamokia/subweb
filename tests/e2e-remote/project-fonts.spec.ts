import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect } from '@playwright/test';
import { test } from './test';
import { enterCurrentAfterReload } from './gallery';

const username = process.env.SUBWEB_ADMIN_USER ?? 'admin';
const password = process.env.SUBWEB_ADMIN_PASSWORD ?? 'test-pass-123';
const OTHER_FONT = readFileSync(resolve('fixtures/fonts/SubwebOtherSans-Regular.ttf'));
const MEDIA = readFileSync(resolve('fixtures/test-media.mp4'));

interface Measure {
  alpha: number;
  red: number;
  width: number;
  height: number;
  ax0: number;
  ay0: number;
  ax1: number;
  ay1: number;
}

function assProject(text: string): string {
  return `[Script Info]
ScriptType: v4.00+
PlayResX: 1920
PlayResY: 1080

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,SubwebGlyph,320,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,0,0,5,0,0,0,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:01.00,0:00:05.00,Default,,0,0,0,,{\\pos(960,540)}${text}
`;
}

test('project font upload refreshes JASSUB pixels and delete falls back; other project isolated', async ({
  context,
  page,
}) => {
  test.setTimeout(180_000);
  const suffix = Date.now();
  const projectName = `fonts-${suffix}`;
  const otherName = `fonts-other-${suffix}`;
  const login = await context.request.post('/api/auth/login', { data: { username, password } });
  expect(login.ok()).toBeTruthy();
  const csrf = ((await login.json()) as { user: { csrfToken: string } }).user.csrfToken;
  const headers = { 'X-CSRF-Token': csrf };

  async function create(name: string, text: string): Promise<string> {
    const preview = await context.request.post('/api/projects/import-preview', {
      headers,
      data: { name, ass: assProject(text) },
    });
    expect(preview.ok()).toBeTruthy();
    const uploadId = ((await preview.json()) as { uploadId: string }).uploadId;
    const created = await context.request.post('/api/projects', {
      headers,
      data: { name, uploadId, chineseStyle: 'Default', foreignStyle: 'Default' },
    });
    expect(created.ok()).toBeTruthy();
    return ((await created.json()) as { id: string }).id;
  }

  const projectId = await create(projectName, '\uE000');
  const otherId = await create(otherName, '\uE000');
  async function uploadMedia(project: string): Promise<void> {
    const media = await context.request.post(`/api/projects/${project}/media`, {
      headers,
      multipart: { file: { name: 'test.mp4', mimeType: 'video/mp4', buffer: MEDIA } },
    });
    expect(media.ok()).toBeTruthy();
    for (let attempt = 0; attempt < 120; attempt += 1) {
      const status = await context.request.get(`/api/projects/${project}/media`);
      const body = (await status.json()) as { state: string };
      if (body.state === 'ready') return;
      if (body.state === 'failed') throw new Error('media failed');
      await new Promise((r) => setTimeout(r, 1000));
    }
    throw new Error('media timeout');
  }
  await uploadMedia(projectId);
  await uploadMedia(otherId);
  const otherFont = await context.request.post(`/api/projects/${otherId}/fonts`, {
    headers,
    multipart: {
      file: { name: 'SubwebOtherSans-Regular.ttf', mimeType: 'font/ttf', buffer: OTHER_FONT },
    },
  });
  expect(otherFont.ok()).toBeTruthy();

  await page.goto('/?jassub-debug=1', { waitUntil: 'networkidle' });
  const grid = page.getByTestId('grid-row-0');
  const projectButton = page.locator('.project-item').filter({ hasText: projectName });
  await projectButton.waitFor({ state: 'visible', timeout: 30_000 });
  await projectButton.click();
  await expect(grid).toBeVisible({ timeout: 30_000 });
  await page.waitForFunction(
    () =>
      (window as unknown as { __subwebJassubApp?: { ready: boolean } }).__subwebJassubApp
        ?.ready === true,
    { timeout: 30_000 },
  );
  await grid.click();
  await page.keyboard.press('Control+1');
  await page.waitForTimeout(400);
  const before = await page.evaluate(async () =>
    (
      window as unknown as {
        __subwebJassubApp: {
          measure(ms: number): Promise<Measure>;
        };
      }
    ).__subwebJassubApp.measure(1200),
  );

  await page.getByRole('button', { name: '文件' }).click();
  await page.getByRole('button', { name: '项目字体…' }).click();
  await expect(page.getByTestId('project-fonts')).toBeVisible();
  await page.locator('.dialog input[type=file]').setInputFiles(resolve('fixtures/fonts/SubwebGlyph-Regular.ttf'));
  await page.getByRole('button', { name: '上传并刷新预览' }).click();
  await expect(
    page.getByTestId('project-fonts').getByText('SubwebGlyph-Regular.ttf'),
  ).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('project-fonts').getByText(/SubwebGlyph/).first()).toBeVisible();
  await page.getByRole('button', { name: '关闭', exact: true }).click();

  await page.waitForFunction(
    () =>
      (window as unknown as { __subwebJassubApp?: { ready: boolean } }).__subwebJassubApp
        ?.ready === true,
    { timeout: 30_000 },
  );
  await page.waitForTimeout(300);
  const after = await page.evaluate(async () =>
    (
      window as unknown as {
        __subwebJassubApp: {
          measure(ms: number): Promise<Measure>;
        };
      }
    ).__subwebJassubApp.measure(1200),
  );
  expect(after.alpha).toBeGreaterThan(1000);
  expect(after.alpha).toBeGreaterThan(before.alpha + 500);
  expect(await page.locator('.jassub-canvas').count()).toBe(1);

  async function switchProject(id: string): Promise<Measure> {
    await page.evaluate((projectIdToUse) => {
      localStorage.setItem('subweb-project-id', projectIdToUse);
    }, id);
    await page.reload({ waitUntil: 'networkidle' });
    await enterCurrentAfterReload(page);
    await page.waitForFunction(
      () =>
        (window as unknown as { __subwebJassubApp?: { ready: boolean } }).__subwebJassubApp
          ?.ready === true,
      { timeout: 30_000 },
    );
    await page.getByTestId('grid-row-0').click();
    await page.keyboard.press('Control+1');
    await page.waitForTimeout(400);
    return page.evaluate(async () =>
      (
        window as unknown as {
          __subwebJassubApp: {
            measure(ms: number): Promise<Measure>;
          };
        }
      ).__subwebJassubApp.measure(1200),
    );
  }

  const afterRatio = (after.ax1 - after.ax0 + 1) / (after.ay1 - after.ay0 + 1);
  expect(afterRatio).toBeGreaterThan(3);
  const otherMeasure = await switchProject(otherId);
  const otherRatio =
    (otherMeasure.ax1 - otherMeasure.ax0 + 1) / (otherMeasure.ay1 - otherMeasure.ay0 + 1);
  expect(otherRatio).toBeLessThan(2);
  const backMeasure = await switchProject(projectId);
  const backRatio =
    (backMeasure.ax1 - backMeasure.ax0 + 1) / (backMeasure.ay1 - backMeasure.ay0 + 1);
  expect(backRatio).toBeGreaterThan(3);

  // Delete via UI, accept confirm, preview must reload and fall back.
  page.once('dialog', (dialog) => void dialog.accept());
  await page.getByRole('button', { name: '文件' }).click();
  await page.getByRole('button', { name: '项目字体…' }).click();
  await page.locator('.dialog').getByRole('button', { name: '删除' }).first().click();
  await expect(page.locator('.dialog').getByText('尚未上传项目字体')).toBeVisible({ timeout: 15_000 });
  await page.getByRole('button', { name: '关闭', exact: true }).click();
  await page.waitForFunction(
    () =>
      (window as unknown as { __subwebJassubApp?: { ready: boolean } }).__subwebJassubApp
        ?.ready === true,
    { timeout: 30_000 },
  );
  await page.waitForTimeout(300);
  const afterDelete = await page.evaluate(async () =>
    (
      window as unknown as {
        __subwebJassubApp: {
          measure(ms: number): Promise<Measure>;
        };
      }
    ).__subwebJassubApp.measure(1200),
  );
  const deleteRatio =
    (afterDelete.ax1 - afterDelete.ax0 + 1) / (afterDelete.ay1 - afterDelete.ay0 + 1);
  expect(deleteRatio).toBeLessThan(2);

  const otherFonts = await context.request.get(`/api/projects/${otherId}/fonts`);
  const otherList = (await otherFonts.json()) as { id: string }[];
  expect(otherList).toHaveLength(1);
});
