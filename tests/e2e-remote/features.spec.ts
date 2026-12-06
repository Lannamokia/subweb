/**
 * remote 功能集成（真实 Rust 后端）：样式管理真实持久化、成员管理真实 API、
 * 编辑历史明细与真实单步回滚/冲突。
 */
import { expect, type Page } from '@playwright/test';
import { test } from './test';
import { createDedicatedProject, createFromGallery, enterCurrentAfterReload } from './gallery';

const username = process.env.SUBWEB_ADMIN_USER ?? 'admin';
const password = process.env.SUBWEB_ADMIN_PASSWORD ?? 'test-pass-123';

async function loginAndEnter(page: Page) {
  await page.goto('/');
  await expect(page.getByTestId('remote-login')).toBeVisible();
  await page.getByTestId('remote-username').fill(username);
  await page.getByTestId('remote-password').fill(password);
  await page.getByRole('button', { name: '登录' }).click();
  await createDedicatedProject(page);
}

test('remote：样式管理经 operations 管道真实持久化并出现在服务端导出', async ({ page }) => {
  await loginAndEnter(page);
  await page.getByRole('button', { name: '字幕', exact: true }).click();
  await page.getByRole('button', { name: '样式管理…' }).click();
  await expect(page.getByTestId('styles-dialog')).toBeVisible();
  await page.getByTestId('style-add').click();
  const styleName = `远程样式${Date.now() % 100000}`;
  await page.getByTestId('style-editor').locator('input').first().fill(styleName);
  await page.getByTestId('style-save').click();
  await expect(page.getByTestId('styles-list')).toContainText(styleName);
  await page.keyboard.press('Escape');
  // 服务端导出包含新样式 → 证明真实持久化而非本地假象
  await page.keyboard.press('Control+Shift+S');
  await expect(page.locator('.dialog textarea')).toHaveValue(new RegExp(`Style: ${styleName}`), {
    timeout: 15_000,
  });
});

test('remote：成员面板真实 API（邀请/角色/移除/最后 owner 保护）', async ({ page, playwright }) => {
  const suffix = Date.now() % 1000000;
  const invitee = `member-${suffix}`;
  // 管理员先创建用户（独立 request context，避免与页面共享会话 cookie）
  const api = await playwright.request.newContext({
    baseURL: process.env.SUBWEB_REMOTE_BASE ?? 'http://127.0.0.1:8080',
  });
  const login = await api.post('/api/auth/login', {
    data: { username, password },
  });
  const csrf = ((await login.json()) as { user: { csrfToken: string } }).user.csrfToken;
  const created = await api.post('/api/users', {
    headers: { 'X-CSRF-Token': csrf },
    data: { username: invitee, displayName: `成员${suffix}`, password: 'member-pass-1' },
  });
  expect(created.ok()).toBeTruthy();
  await api.dispose();

  await page.goto('/');
  await page.getByTestId('remote-username').fill(username);
  await page.getByTestId('remote-password').fill(password);
  await page.getByRole('button', { name: '登录' }).click();
  await createFromGallery(page);
  await expect(page.getByTestId('grid-row-0')).toBeVisible({ timeout: 30_000 });
  await page.getByTestId('presence-list').click();
  await expect(page.getByTestId('members-dialog')).toBeVisible();
  // 当前管理员在成员列表中，且是最后一名 owner → 角色不可改
  const adminRole = page.getByTestId(`member-role-${username}`);
  await expect(adminRole).toBeDisabled();
  // 搜索并邀请
  await page.getByTestId('member-search').fill(invitee);
  await page.getByTestId(`member-invite-${invitee}`).click();
  await expect(page.getByTestId('members-list')).toContainText(`成员${suffix}`);
  // 调整角色 → viewer
  await page.getByTestId(`member-role-${invitee}`).selectOption('viewer');
  await expect(page.getByTestId(`member-role-${invitee}`)).toHaveValue('viewer');
  // 移除（接受确认框）
  page.on('dialog', (dialog) => void dialog.accept());
  await page
    .getByTestId('members-list')
    .locator('.member-row', { hasText: `成员${suffix}` })
    .getByRole('button', { name: '移除' })
    .click();
  await expect(page.getByTestId('members-list')).not.toContainText(`成员${suffix}`);
});

test('remote：编辑历史明细含 before，单步回溯成功且后续修改时冲突', async ({ page, context }) => {
  const suffix = Date.now();
  const targetSummary = `E2E回滚目标-${suffix}`;
  const newerSummary = `E2E后续修改-${suffix}`;
  const login = await context.request.post('/api/auth/login', {
    data: { username, password },
  });
  expect(login.ok()).toBeTruthy();
  const csrf = ((await login.json()) as { user: { csrfToken: string } }).user.csrfToken;
  const headers = { 'X-CSRF-Token': csrf };
  const ass = `[Script Info]
ScriptType: v4.00+
PlayResX: 1920
PlayResY: 1080

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,Arial,48,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,0,0,5,0,0,0,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:01.00,0:00:05.00,Default,,0,0,0,,history-original
`;
  const preview = await context.request.post('/api/projects/import-preview', {
    headers,
    data: { name: `history-${suffix}`, ass },
  });
  const uploadId = ((await preview.json()) as { uploadId: string }).uploadId;
  const created = await context.request.post('/api/projects', {
    headers,
    data: { name: `history-${suffix}`, uploadId, chineseStyle: 'Default', foreignStyle: 'Default' },
  });
  const projectId = ((await created.json()) as { id: string }).id;
  const snapshot = await (
    await context.request.get(`/api/projects/${projectId}`, { headers })
  ).json() as { lines: { id: string }[]; revision: number };
  const lineId = snapshot.lines[0].id;
  const apply = async (revision: number, text: string, summary: string) => {
    const response = await context.request.post(`/api/projects/${projectId}/operations`, {
      headers,
      data: {
        operationId: crypto.randomUUID(),
        baseRevision: revision,
        mutations: [
          { kind: 'update-lines', updates: [{ id: lineId, baseVersion: revision, patch: { text } }] },
        ],
        meta: { isUndo: false, summary },
      },
    });
    expect(response.ok()).toBeTruthy();
  };
  await apply(1, `history-a-${suffix}`, targetSummary);
  await apply(2, `history-b-${suffix}`, newerSummary);

  await page.goto('/', { waitUntil: 'networkidle' });
  await page.evaluate((id) => localStorage.setItem('subweb-project-id', id), projectId);
  await page.reload({ waitUntil: 'networkidle' });
  const firstRow = page.getByTestId('grid-row-0');
  await enterCurrentAfterReload(page);
  await expect(firstRow).toContainText(`history-b-${suffix}`);
  await page.getByTestId('save-state').click();
  await expect(page.getByTestId('edit-history')).toBeVisible();

  const targetStep = page.getByTestId('history-step').filter({ hasText: targetSummary }).first();
  await targetStep.getByRole('button', { name: '明细' }).click();
  await expect(page.getByTestId('history-detail')).toBeVisible();
  await expect(page.getByTestId('history-detail')).toContainText('修改前');
  await expect(page.getByTestId('history-detail')).toContainText(`history-original`);
  await targetStep.getByRole('button', { name: '回溯此操作' }).click();
  await expect(page.locator('.toast.error')).toContainText(/无法安全回滚|冲突|后续修改/, {
    timeout: 15_000,
  });
  await expect(firstRow).toContainText(`history-b-${suffix}`);

  const newerStep = page.getByTestId('history-step').filter({ hasText: newerSummary }).first();
  await newerStep.getByRole('button', { name: '回溯此操作' }).click();
  await expect(page.locator('.toast.success')).toContainText('已回溯', { timeout: 15_000 });
  await expect(firstRow).toContainText(`history-a-${suffix}`);
});

test('remote：本地上传显示真实进度且弹窗不会点击后立即关闭', async ({ page }) => {
  await loginAndEnter(page);
  await page.getByRole('button', { name: '文件' }).click();
  await page.getByRole('button', { name: '媒体与转码档位…' }).click();
  const dialog = page.getByTestId('media-dialog');
  await expect(dialog).toBeVisible();
  await dialog.getByTestId('media-file-input').setInputFiles('fixtures/test-media.mp4');
  await dialog.getByRole('button', { name: '上传并转码' }).click();
  const progress = dialog.getByRole('progressbar');
  await expect(progress).toBeVisible();
  await expect(dialog).toBeVisible();
  await expect(progress).toHaveAttribute('aria-valuenow', '100', { timeout: 15_000 });
  await expect(dialog.getByTestId('upload-status')).toContainText('上传完成，后台转码中');
  await expect(page.locator('.toast.success')).toContainText('媒体就绪', { timeout: 30_000 });
});
