import { expect } from '@playwright/test';
import { test } from './test';
import type { APIRequestContext, BrowserContext, Page } from '@playwright/test';
import { enterCurrentAfterReload } from './gallery';

const username = process.env.SUBWEB_ADMIN_USER ?? 'admin';
const password = process.env.SUBWEB_ADMIN_PASSWORD ?? 'test-pass-123';
const VIEW = { width: 1600, height: 950 };

function assProject(text: string): string {
  return `[Script Info]
ScriptType: v4.00+
PlayResX: 1920
PlayResY: 1080

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,Arial,48,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,0,0,5,0,0,0,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:01.00,0:00:05.00,Default,,0,0,0,,${text}
`;
}

interface Decoded {
  success: boolean;
  confidence: number;
  projectId: string;
  userId: string | null;
  userName: string | null;
  sessionShort: string | null;
  issuedAt: number | null;
  expiresAt: number | null;
  imageSha256: string;
}

async function login(request: APIRequestContext): Promise<{ csrf: string; userId: string }> {
  const response = await request.post('/api/auth/login', {
    data: { username, password },
  });
  expect(response.ok()).toBeTruthy();
  const body = (await response.json()) as { user: { csrfToken: string; id: string } };
  return { csrf: body.user.csrfToken, userId: body.user.id };
}

async function createProject(
  request: APIRequestContext,
  headers: Record<string, string>,
  name: string,
  flags: { watermarkEnabled: boolean; auditEnabled: boolean },
): Promise<string> {
  const preview = await request.post('/api/projects/import-preview', {
    headers,
    data: { name, ass: assProject(`watermark ${name}`) },
  });
  expect(preview.ok()).toBeTruthy();
  const uploadId = ((await preview.json()) as { uploadId: string }).uploadId;
  const created = await request.post('/api/projects', {
    headers,
    data: {
      name,
      uploadId,
      chineseStyle: 'Default',
      foreignStyle: 'Default',
      ...flags,
    },
  });
  expect(created.ok()).toBeTruthy();
  return ((await created.json()) as { id: string }).id;
}

async function decodeScreenshot(
  request: APIRequestContext,
  headers: Record<string, string>,
  projectId: string,
  buffer: Buffer,
  mimeType: string,
  filename: string,
): Promise<Decoded> {
  const response = await request.post(`/api/projects/${projectId}/watermark/decode`, {
    headers,
    multipart: { file: { name: filename, mimeType, buffer } },
  });
  expect(response.ok()).toBeTruthy();
  return (await response.json()) as Decoded;
}

async function openProject(page: Page, projectId: string): Promise<void> {
  await page.goto('/', { waitUntil: 'networkidle' });
  await page.evaluate((id) => localStorage.setItem('subweb-project-id', id), projectId);
  await page.reload({ waitUntil: 'networkidle' });
  await enterCurrentAfterReload(page);
}

async function waitForWatermark(page: Page): Promise<void> {
  await page.waitForFunction(
    () => {
      const canvas = document.querySelector<HTMLCanvasElement>('canvas.watermark-stego');
      return !!canvas && canvas.width > 100 && canvas.height > 100;
    },
    { timeout: 30_000 },
  );
}

async function scaledBase64(page: Page, png: Buffer, scale: number): Promise<string> {
  return page.evaluate(
    async ({ source, ratio }) => {
      const binary = atob(source);
      const bytes = new Uint8Array(binary.length);
      for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
      const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(bitmap.width * ratio);
      canvas.height = Math.round(bitmap.height * ratio);
      const context = canvas.getContext('2d');
      if (!context) throw new Error('no 2d context');
      context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      return canvas.toDataURL('image/png').split(',')[1] ?? '';
    },
    { source: png.toString('base64'), ratio: scale },
  );
}

async function offsetBase64(page: Page, png: Buffer, offset: number): Promise<string> {
  return page.evaluate(
    async ({ source, shift }) => {
      const binary = atob(source);
      const bytes = new Uint8Array(binary.length);
      for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
      const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
      const canvas = document.createElement('canvas');
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      const context = canvas.getContext('2d');
      if (!context) throw new Error('no 2d context');
      context.fillStyle = 'rgb(120, 120, 120)';
      context.fillRect(0, 0, canvas.width, canvas.height);
      context.drawImage(bitmap, shift, shift);
      return canvas.toDataURL('image/png').split(',')[1] ?? '';
    },
    { source: png.toString('base64'), shift: offset },
  );
}

test('watermark and audit: real browser screenshots decode, cross-user/project isolation, toggles', async ({
  context,
  page,
  browser,
}) => {
  test.setTimeout(240_000);
  const suffix = Date.now();
  const projectName = `wm-${suffix}`;
  const otherName = `wm-other-${suffix}`;
  const viewerName = `wm-viewer-${suffix}`;

  const session = await login(context.request);
  const headers = { 'X-CSRF-Token': session.csrf };
  const projectId = await createProject(context.request, headers, projectName, {
    watermarkEnabled: true,
    auditEnabled: true,
  });
  const otherId = await createProject(context.request, headers, otherName, {
    watermarkEnabled: true,
    auditEnabled: false,
  });

  const createdUser = await context.request.post('/api/users', {
    headers,
    data: {
      username: viewerName,
      displayName: '水印测试用户',
      password: 'viewer-pass-123',
    },
  });
  expect(createdUser.ok()).toBeTruthy();
  const viewerId = ((await createdUser.json()) as { id: string }).id;
  const member = await context.request.post(`/api/projects/${projectId}/members`, {
    headers,
    data: { username: viewerName, role: 'viewer' },
  });
  expect(member.ok()).toBeTruthy();

  await page.setViewportSize(VIEW);
  await openProject(page, projectId);
  await waitForWatermark(page);

  const visibleText = await page.locator('.watermark-visible text').first().textContent();
  expect(visibleText ?? '').toContain(projectName);
  const pointerEvents = await page
    .locator('canvas.watermark-stego')
    .evaluate((element) => getComputedStyle(element).pointerEvents);
  expect(pointerEvents).toBe('none');

  const png = await page.screenshot({ type: 'png' });
  const decodedPng = await decodeScreenshot(
    context.request,
    headers,
    projectId,
    Buffer.from(png),
    'image/png',
    'browser.png',
  );
  expect(decodedPng.success).toBeTruthy();
  expect(decodedPng.projectId).toBe(projectId);
  expect(decodedPng.userId).toBe(session.userId);
  expect(decodedPng.userName).toBe('管理员');
  expect(decodedPng.sessionShort).toHaveLength(12);
  expect(decodedPng.confidence).toBeGreaterThan(0.1);
  expect(decodedPng.issuedAt).toBeTruthy();
  expect(decodedPng.expiresAt).toBeTruthy();

  const jpeg = await page.screenshot({ type: 'jpeg', quality: 90 });
  const decodedJpeg = await decodeScreenshot(
    context.request,
    headers,
    projectId,
    Buffer.from(jpeg),
    'image/jpeg',
    'browser.jpg',
  );
  expect(decodedJpeg.success).toBeTruthy();

  const scaled = Buffer.from(await scaledBase64(page, Buffer.from(png), 0.82), 'base64');
  const decodedScaled = await decodeScreenshot(
    context.request,
    headers,
    projectId,
    scaled,
    'image/png',
    'scaled.png',
  );
  expect(decodedScaled.success).toBeTruthy();

  const offset = Buffer.from(await offsetBase64(page, Buffer.from(png), 7), 'base64');
  const decodedOffset = await decodeScreenshot(
    context.request,
    headers,
    projectId,
    offset,
    'image/png',
    'offset.png',
  );
  expect(decodedOffset.success).toBeTruthy();

  // Cross-project: same browser pattern must not resolve against another project token.
  const decodedOther = await decodeScreenshot(
    context.request,
    headers,
    otherId,
    Buffer.from(png),
    'image/png',
    'cross-project.png',
  );
  expect(decodedOther.success).toBeFalsy();

  // Dialog-driven decode shows the restored identity.
  const securityItem = page.getByRole('button', { name: '项目安全与审计…' });
  await page.getByRole('button', { name: '文件' }).click();
  if (!(await securityItem.isVisible().catch(() => false))) {
    await page.getByRole('button', { name: '文件' }).click();
  }
  await expect(securityItem).toBeVisible({ timeout: 5_000 });
  await securityItem.click();
  await expect(page.locator('.dialog')).toBeVisible();
  const dialog = page.locator('.dialog');
  const watermarkToggle = dialog.locator('.check-row input').first();
  await expect(watermarkToggle).toBeChecked();
  await expect(dialog.getByTestId('project-audit')).toBeVisible({ timeout: 15_000 });
  await expect(dialog.getByTestId('project-audit').getByText('project.open').first()).toBeVisible();
  await dialog.locator('input[type=file]').setInputFiles({
    name: 'dialog.png',
    mimeType: 'image/png',
    buffer: Buffer.from(png),
  });
  await dialog.getByRole('button', { name: '解码水印' }).click();
  const result = dialog.getByTestId('watermark-decode-result');
  await expect(result).toBeVisible({ timeout: 30_000 });
  await expect(result).toContainText('检测成功');
  await expect(result).toContainText('管理员');
  await expect(result).toContainText(projectId);
  await dialog.getByRole('button', { name: '关闭', exact: true }).click();

  // Cross-user: a viewer's screenshot resolves to that viewer, not the owner.
  const viewerContext: BrowserContext = await browser.newContext({
    baseURL: new URL(page.url()).origin,
    viewport: VIEW,
  });
  try {
    const viewerLogin = await viewerContext.request.post('/api/auth/login', {
      data: { username: viewerName, password: 'viewer-pass-123' },
    });
    expect(viewerLogin.ok()).toBeTruthy();
    const viewerPage = await viewerContext.newPage();
    await openProject(viewerPage, projectId);
    await waitForWatermark(viewerPage);
    const viewerPng = await viewerPage.screenshot({ type: 'png' });
    const decodedViewer = await decodeScreenshot(
      context.request,
      headers,
      projectId,
      Buffer.from(viewerPng),
      'image/png',
      'viewer.png',
    );
    expect(decodedViewer.success).toBeTruthy();
    expect(decodedViewer.userId).toBe(viewerId);
    expect(decodedViewer.userName).toBe('水印测试用户');
    expect(decodedViewer.sessionShort).not.toBe(decodedPng.sessionShort);
  } finally {
    await viewerContext.close();
  }

  // Turning the switch off removes the overlay and makes new screenshots undetectable.
  const disabled = await context.request.patch(`/api/projects/${projectId}/settings`, {
    headers,
    data: { watermarkEnabled: false },
  });
  expect(disabled.ok()).toBeTruthy();
  await page.reload({ waitUntil: 'networkidle' });
  await enterCurrentAfterReload(page);
  await expect(page.locator('canvas.watermark-stego')).toHaveCount(0);
  const plain = await page.screenshot({ type: 'png' });
  const decodedPlain = await decodeScreenshot(
    context.request,
    headers,
    projectId,
    Buffer.from(plain),
    'image/png',
    'plain.png',
  );
  expect(decodedPlain.success).toBeFalsy();
  expect(decodedPlain.confidence).toBe(0);

  // Audit records are visible to the owner and filterable.
  const audit = await context.request.get(
    `/api/projects/${projectId}/audit?action=project.open&page=1&pageSize=20`,
    { headers },
  );
  expect(audit.ok()).toBeTruthy();
  const auditBody = (await audit.json()) as { total: number };
  expect(auditBody.total).toBeGreaterThanOrEqual(1);
  const csv = await context.request.get(`/api/projects/${projectId}/audit.csv`, { headers });
  expect(csv.ok()).toBeTruthy();
  expect(await csv.text()).toContain('project.open');
});
