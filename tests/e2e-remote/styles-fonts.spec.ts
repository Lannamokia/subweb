import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect } from '@playwright/test';
import { test } from './test';
import { enterAuthenticatedGallery, enterCurrentAfterReload } from './gallery';

const username = process.env.SUBWEB_ADMIN_USER ?? 'admin';
const password = process.env.SUBWEB_ADMIN_PASSWORD ?? 'test-pass-123';

const ASS = `[Script Info]
ScriptType: v4.00+
PlayResX: 1920
PlayResY: 1080

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,Arial,48,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,0,0,2,10,10,10,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:01.00,0:00:03.00,Default,,0,0,0,,font combobox test
`;

test('样式字体 combobox：上传两个字体后可搜索、键盘选择并持久化', async ({
  context,
  page,
}) => {
  test.setTimeout(120_000);
  const suffix = Date.now();
  const name = `style-fonts-${suffix}`;
  const login = await context.request.post('/api/auth/login', { data: { username, password } });
  expect(login.ok()).toBeTruthy();
  const csrf = ((await login.json()) as { user: { csrfToken: string } }).user.csrfToken;
  const headers = { 'X-CSRF-Token': csrf };

  const preview = await context.request.post('/api/projects/import-preview', {
    headers,
    data: { name, ass: ASS },
  });
  expect(preview.ok()).toBeTruthy();
  const uploadId = ((await preview.json()) as { uploadId: string }).uploadId;
  const created = await context.request.post('/api/projects', {
    headers,
    data: { name, uploadId, chineseStyle: 'Default', foreignStyle: 'Default' },
  });
  expect(created.ok()).toBeTruthy();
  const projectId = ((await created.json()) as { id: string }).id;

  for (const file of ['SubwebOtherSans-Regular.ttf', 'SubwebTestSans-Regular.ttf']) {
    const response = await context.request.post(`/api/projects/${projectId}/fonts`, {
      headers,
      multipart: {
        file: {
          name: file,
          mimeType: 'font/ttf',
          buffer: readFileSync(resolve('fixtures/fonts', file)),
        },
      },
    });
    expect(response.ok()).toBeTruthy();
  }
  const fontsResponse = await context.request.get(`/api/projects/${projectId}/fonts`);
  const fonts = (await fontsResponse.json()) as { family: string | null }[];
  const families = [...new Set(fonts.map((font) => font.family).filter(Boolean))] as string[];
  expect(families.length).toBeGreaterThanOrEqual(2);
  const targetFamily = families[0];

  await enterAuthenticatedGallery(page);
  await page.evaluate((id) => localStorage.setItem('subweb-project-id', id), projectId);
  await page.reload({ waitUntil: 'networkidle' });
  await enterCurrentAfterReload(page);

  await page.getByRole('button', { name: '字幕', exact: true }).click();
  await page.getByRole('button', { name: '样式管理…' }).click();
  const dialog = page.getByTestId('styles-dialog');
  await expect(dialog).toBeVisible();
  await page.getByTestId('style-add').click();
  const styleName = `字体选择-${suffix}`;
  await page.getByTestId('style-editor').locator('input').first().fill(styleName);

  const toggle = page.getByTestId('font-combobox-toggle');
  await toggle.click();
  await expect(page.getByTestId('font-options')).toBeVisible();
  expect(await page.getByTestId('font-option').count()).toBeGreaterThanOrEqual(2);
  for (const family of families) {
    await expect(page.getByRole('option', { name: family })).toBeVisible();
  }

  const input = page.getByTestId('font-family-input');
  await input.fill(targetFamily);
  await expect(page.getByTestId('font-option')).toHaveCount(1);
  await input.press('ArrowDown');
  await input.press('Enter');
  await expect(input).toHaveValue(targetFamily);
  await expect(page.getByTestId('font-options')).toHaveCount(0);
  await page.getByTestId('style-save').click();

  await expect
    .poll(
      async () => {
        const response = await context.request.get(
          `/api/projects/${projectId}/export.ass`,
          { headers },
        );
        const text = await response.text();
        return text.includes(`Style: ${styleName}, ${targetFamily}`);
      },
      { timeout: 20_000 },
    )
    .toBe(true);

  const overflow = await dialog.evaluate(
    (element) => element.scrollWidth <= element.clientWidth + 1,
  );
  expect(overflow).toBe(true);

  await dialog.getByRole('button', { name: '关闭', exact: true }).click();
  await page.getByRole('button', { name: '字幕', exact: true }).click();
  await page.getByRole('button', { name: '样式管理…' }).click();
  await page.getByTestId('styles-list').getByText(styleName, { exact: true }).click();
  await expect(page.getByTestId('font-family-input')).toHaveValue(targetFamily);
});
