import { expect } from '@playwright/test';
import { test } from './test';

const username = process.env.SUBWEB_ADMIN_USER ?? 'admin';
const password = process.env.SUBWEB_ADMIN_PASSWORD ?? 'test-pass-123';

test('admin can open profile settings and media/profile selector UI', async ({ context, page }) => {
  const name = `profiles-${Date.now()}`;
  const login = await context.request.post('/api/auth/login', { data: { username, password } });
  expect(login.ok()).toBeTruthy();
  const loginBody = (await login.json()) as { user: { csrfToken: string } };
  const headers = { 'X-CSRF-Token': loginBody.user.csrfToken };
  const ass = `[Script Info]
ScriptType: v4.00+
PlayResX: 1920
PlayResY: 1080

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,Arial,48,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,0,0,2,10,10,10,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:01.00,0:00:03.00,Default,,0,0,0,,UI profile test
`;
  const preview = await context.request.post('/api/projects/import-preview', {
    headers,
    data: { name, ass },
  });
  const uploadId = ((await preview.json()) as { uploadId: string }).uploadId;
  const created = await context.request.post('/api/projects', {
    headers,
    data: { name, uploadId, chineseStyle: 'Default', foreignStyle: 'Default' },
  });
  expect(created.ok()).toBeTruthy();

  await page.goto('/', { waitUntil: 'networkidle' });
  const grid = page.getByTestId('grid-row-0');
  const projectButton = page.locator('.project-item').filter({ hasText: name });
  await projectButton.waitFor({ state: 'visible', timeout: 30_000 });
  await projectButton.click();
  await expect(grid).toBeVisible({ timeout: 30_000 });

  await page.getByRole('button', { name: '文件' }).click();
  await page.getByRole('button', { name: '转码档位设置…' }).click();
  await expect(page.locator('.profile-card')).toHaveCount(4);
  const names = await page.locator('.profile-card input').evaluateAll((inputs) =>
    inputs.map((input) => (input as HTMLInputElement).value),
  );
  expect(names).toContain('1–4 人高清');
  expect(names).toContain('5–8 人均衡');
  expect(names).toContain('9–12 人省流');
  expect(names).toContain('13–20 人多人');
  await expect(page.getByText(/最高单路/).first()).toBeVisible();
  const before = await page.getByRole('button', { name: '保存' }).count();
  await page.getByRole('button', { name: '新增自定义档位' }).click();
  await expect(page.getByRole('button', { name: '保存' })).toHaveCount(before + 1);
  await page.getByRole('button', { name: '关闭', exact: true }).click();

  await page.getByRole('button', { name: '文件' }).click();
  await page.getByRole('button', { name: '媒体与转码档位…' }).click();
  await expect(page.getByText(/ABR 每个观众/)).toBeVisible();
  await expect(page.locator('.dialog select').nth(1)).toContainText('1–4 人高清');
  await page.getByRole('button', { name: '关闭', exact: true }).click();
});

test('non-admin sees read-only profile settings', async ({ context, page }) => {
  const suffix = Date.now();
  const adminLogin = await context.request.post('/api/auth/login', {
    data: { username, password },
  });
  const adminBody = (await adminLogin.json()) as { user: { csrfToken: string } };
  const headers = { 'X-CSRF-Token': adminBody.user.csrfToken };
  const viewerName = `profile-viewer-${suffix}`;
  const viewer = await context.request.post('/api/users', {
    headers,
    data: {
      username: viewerName,
      displayName: 'Read Only',
      password: 'viewer-pass',
    },
  });
  expect(viewer.ok()).toBeTruthy();
  const projectName = `readonly-${suffix}`;
  const ass = `[Script Info]
ScriptType: v4.00+
PlayResX: 1920
PlayResY: 1080

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,Arial,48,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,0,0,2,10,10,10,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:01.00,0:00:03.00,Default,,0,0,0,,read only
`;
  const preview = await context.request.post('/api/projects/import-preview', {
    headers,
    data: { name: projectName, ass },
  });
  const uploadId = ((await preview.json()) as { uploadId: string }).uploadId;
  const project = await context.request.post('/api/projects', {
    headers,
    data: {
      name: projectName,
      uploadId,
      chineseStyle: 'Default',
      foreignStyle: 'Default',
    },
  });
  const projectId = ((await project.json()) as { id: string }).id;
  const member = await context.request.post(`/api/projects/${projectId}/members`, {
    headers,
    data: { username: viewerName, role: 'viewer' },
  });
  expect(member.ok()).toBeTruthy();

  const viewerContext = await page.context().browser()!.newContext();
  await viewerContext.request.post('/api/auth/login', {
    data: { username: viewerName, password: 'viewer-pass' },
  });
  const viewerPage = await viewerContext.newPage();
  await viewerPage.goto('/', { waitUntil: 'networkidle' });
  await expect(viewerPage.getByTestId('project-gallery')).toBeVisible({ timeout: 30_000 });
  await viewerPage.locator('.project-item[data-project-id]').filter({ hasText: projectName }).click();
  await expect(viewerPage.getByTestId('grid-row-0')).toBeVisible({ timeout: 30_000 });
  await viewerPage.getByRole('button', { name: '文件' }).click();
  await viewerPage.getByRole('button', { name: '转码档位设置…' }).click();
  await expect(viewerPage.getByText(/当前账号为只读/)).toBeVisible();
  await expect(viewerPage.locator('.profile-card input').first()).toBeDisabled();
  await expect(viewerPage.getByRole('button', { name: '新增自定义档位' })).toHaveCount(0);
  await viewerContext.close();
});
