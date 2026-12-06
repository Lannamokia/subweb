/**
 * remote：全局设置真实后端集成 —— 用户管理 CRUD、非管理员权限拒绝、
 * 对象存储设置表单与项目存储选择。
 */
import { expect, type Page } from '@playwright/test';
import { test } from './test';
import { createDedicatedProject, enterCurrentAfterReload } from './gallery';

const username = process.env.SUBWEB_ADMIN_USER ?? 'admin';
const password = process.env.SUBWEB_ADMIN_PASSWORD ?? 'test-pass-123';

async function loginAndEnter(page: Page, user = username, pass = password) {
  await page.goto('/');
  await expect(page.getByTestId('remote-login')).toBeVisible();
  await page.getByTestId('remote-username').fill(user);
  await page.getByTestId('remote-password').fill(pass);
  await page.getByRole('button', { name: '登录' }).click();
  await createDedicatedProject(page);
}

test('remote：全局用户管理（创建/禁用/重置密码/授予管理员/最后管理员保护）', async ({
  page,
  playwright,
}) => {
  page.on('dialog', (dialog) => void dialog.accept());
  const suffix = Date.now() % 1000000;
  const newUser = `gs-${suffix}`;
  await loginAndEnter(page);
  await page.getByTestId('user-menu-button').click();
  await page.getByTestId('user-menu-global-settings').click();
  await expect(page.getByTestId('global-settings')).toBeVisible();

  // 创建用户（真实 POST /api/users）
  await page.getByTestId('user-create-toggle').click();
  await page.getByTestId('user-create-username').fill(newUser);
  await page.getByTestId('user-create-password').fill('initial-pass-1');
  await page.getByTestId('user-create-submit').click();
  await expect(page.getByTestId(`user-row-${newUser}`)).toBeVisible({ timeout: 10_000 });

  // 禁用 → 状态徽标变化；被禁用的用户无法登录
  await page.getByTestId(`user-row-${newUser}`).getByRole('button', { name: '禁用' }).click();
  await expect(page.getByTestId(`user-row-${newUser}`)).toContainText('已禁用', {
    timeout: 10_000,
  });
  const api = await playwright.request.newContext({
    baseURL: process.env.SUBWEB_REMOTE_BASE ?? 'http://127.0.0.1:8080',
  });
  const deniedLogin = await api.post('/api/auth/login', {
    data: { username: newUser, password: 'initial-pass-1' },
  });
  expect(deniedLogin.ok()).toBeFalsy();

  // 启用 + 重置密码 → 新密码可登录
  await page.getByTestId(`user-row-${newUser}`).getByRole('button', { name: '启用' }).click();
  await expect(page.getByTestId(`user-row-${newUser}`)).toContainText('正常', { timeout: 10_000 });
  await page.getByTestId(`user-row-${newUser}`).getByRole('button', { name: '重置密码' }).click();
  await page.getByTestId(`user-reset-input-${newUser}`).fill('reset-pass-123');
  await page.getByTestId(`user-reset-submit-${newUser}`).click();
  await expect(page.getByText(/已重置/)).toBeVisible({ timeout: 10_000 });
  const newLogin = await api.post('/api/auth/login', {
    data: { username: newUser, password: 'reset-pass-123' },
  });
  expect(newLogin.ok()).toBeTruthy();

  // 授予管理员 → 徽标出现；随后撤销恢复
  await page.getByTestId(`user-row-${newUser}`).getByRole('button', { name: '授予管理员' }).click();
  await expect(
    page.getByTestId(`user-row-${newUser}`).locator('.hw-badge', { hasText: '管理员' }),
  ).toBeVisible({ timeout: 10_000 });
  await page.getByTestId(`user-row-${newUser}`).getByRole('button', { name: '撤销管理员' }).click();
  await expect(
    page.getByTestId(`user-row-${newUser}`).locator('.hw-badge', { hasText: '管理员' }),
  ).toHaveCount(0, { timeout: 10_000 });

  // 最后一名可用管理员保护（此刻仅剩初始 admin）
  await page.getByTestId(`user-row-${username}`).getByRole('button', { name: '撤销管理员' }).click();
  await expect(page.getByTestId('users-error')).toContainText('最后一名');
  await api.dispose();
});

test('remote：非管理员无全局设置入口，#/settings 直接访问被拒绝', async ({
  page,
  playwright,
}) => {
  const suffix = Date.now() % 1000000;
  const viewer = `plain-${suffix}`;
  const api = await playwright.request.newContext({
    baseURL: process.env.SUBWEB_REMOTE_BASE ?? 'http://127.0.0.1:8080',
  });
  const login = await api.post('/api/auth/login', { data: { username, password } });
  const csrf = ((await login.json()) as { user: { csrfToken: string } }).user.csrfToken;
  const created = await api.post('/api/users', {
    headers: { 'X-CSRF-Token': csrf },
    data: { username: viewer, displayName: '普通用户', password: 'plain-pass-123' },
  });
  expect(created.ok()).toBeTruthy();
  await api.dispose();

  // 普通用户没有项目：登录后到空项目页，创建项目进入编辑器
  await page.goto('/');
  await page.getByTestId('remote-username').fill(viewer);
  await page.getByTestId('remote-password').fill('plain-pass-123');
  await page.getByRole('button', { name: '登录' }).click();
  await createDedicatedProject(page);

  // 无入口
  await page.getByTestId('user-menu-button').click();
  await expect(page.getByTestId('user-menu-global-settings')).toHaveCount(0);
  await page.keyboard.press('Escape');
  // 直接访问被拒绝（服务端 /users 也返回 403，双保险）
  await page.evaluate(() => {
    window.location.hash = '#/settings';
  });
  await page.reload();
  await enterCurrentAfterReload(page);
  await expect(page.getByTestId('global-settings-denied')).toBeVisible({ timeout: 10_000 });
  await expect(page.getByTestId('global-settings-denied')).toContainText('无权访问');
});

test('remote：对象存储设置表单与项目存储选择真实可用', async ({ page }) => {
  await loginAndEnter(page);
  await page.getByTestId('user-menu-button').click();
  await page.getByTestId('user-menu-global-settings').click();
  await page.getByTestId('settings-tab-storage').click();
  await expect(page.getByTestId('storage-panel')).toBeVisible({ timeout: 10_000 });
  await expect(page.getByTestId('storage-unsupported')).toHaveCount(0);
  await expect(page.getByTestId('storage-endpoint')).toBeVisible();
  await expect(page.getByTestId('storage-bucket')).toBeVisible();
  await expect(page.getByTestId('storage-secret')).toHaveAttribute('type', 'password');
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: '文件' }).click();
  await page.getByRole('button', { name: '媒体与转码档位…' }).click();
  await expect(page.getByTestId('media-dialog')).toBeVisible();
  await expect(page.getByTestId('project-storage-select')).toBeVisible({ timeout: 10_000 });
  await expect(page.getByTestId('storage-unsupported-hint')).toHaveCount(0);
});
