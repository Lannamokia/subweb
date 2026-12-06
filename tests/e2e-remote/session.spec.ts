/**
 * remote 会话集成：真实 Rust 后端上的退出登录、硬件后端对话框与项目切换器。
 * 运行方式见 README（SUBWEB_REMOTE_BASE / SUBWEB_ADMIN_PASSWORD）。
 */
import { expect, type Page } from '@playwright/test';
import { test } from './test';
import { createDedicatedProject, enterProjectById } from './gallery';

const username = process.env.SUBWEB_ADMIN_USER ?? 'admin';
const password = process.env.SUBWEB_ADMIN_PASSWORD ?? 'test-pass-123';

async function loginAndEnter(page: Page): Promise<string> {
  await page.goto('/');
  await expect(page.getByTestId('remote-login')).toBeVisible();
  await page.getByTestId('remote-username').fill(username);
  await page.getByTestId('remote-password').fill(password);
  await page.getByRole('button', { name: '登录' }).click();
  return createDedicatedProject(page);
}

test('退出登录：调用真实 logout、回到登录页且会话失效', async ({ page }) => {
  const projectId = await loginAndEnter(page);
  await page.getByTestId('user-menu-button').click();
  await page.getByRole('button', { name: '退出登录' }).click();
  await expect(page.getByTestId('remote-login')).toBeVisible({ timeout: 15_000 });
  // 服务端会话已销毁（等待浏览器应用 Set-Cookie 清理）
  await expect
    .poll(async () => (await page.request.get('/api/me')).status(), { timeout: 5_000 })
    .toBe(401);
  // 重新登录后始终先回海报墙，再由用户进入项目。
  await page.getByTestId('remote-username').fill(username);
  await page.getByTestId('remote-password').fill(password);
  await page.getByRole('button', { name: '登录' }).click();
  await expect(page.getByTestId('project-gallery')).toBeVisible({ timeout: 30_000 });
  await enterProjectById(page, projectId);
});

test('硬件后端对话框：状态/提示与三家 Docker 指导', async ({ page }) => {
  await loginAndEnter(page);
  await page.getByRole('button', { name: '文件' }).click();
  await page.getByRole('button', { name: '转码硬件后端…' }).click();
  await expect(page.getByTestId('hardware-dialog')).toBeVisible();
  // 后端未实现探测接口时明确提示；实现后展示状态卡。两者取其一，绝不伪造。
  const unsupported = page.getByTestId('hardware-unsupported');
  const qsvCard = page.getByTestId('hw-card-qsv');
  await Promise.race([
    unsupported.waitFor({ state: 'visible', timeout: 10_000 }),
    qsvCard.waitFor({ state: 'visible', timeout: 10_000 }),
  ]);
  if (await unsupported.isVisible()) {
    await expect(unsupported).toContainText('后端尚未提供探测数据');
  }
  await expect(page.getByTestId('gpu-guide')).toBeVisible();
  await page.getByTestId('gpu-tab-intel').click();
  await expect(page.getByTestId('gpu-guide-intel')).toContainText('/dev/dri');
  await page.getByTestId('gpu-tab-amd').click();
  await expect(page.getByTestId('gpu-guide-amd')).toContainText('VAAPI');
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('hardware-dialog')).toBeHidden();
});

test('文件菜单返回海报墙，旧切换器与文件内退出登录均不存在', async ({ page }) => {
  await loginAndEnter(page);
  await page.getByRole('button', { name: '文件' }).click();
  await expect(page.getByRole('button', { name: '切换项目 / 项目列表…' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '退出登录', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: '退出到项目画廊' }).click();
  await expect(page.getByTestId('project-gallery')).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId('project-switcher')).toHaveCount(0);
});

test('项目删除：owner 可从海报墙永久删除项目', async ({ page }) => {
  const projectId = await loginAndEnter(page);
  await page.getByRole('button', { name: '文件' }).click();
  await page.getByRole('button', { name: '退出到项目画廊' }).click();
  await expect(page.getByTestId('project-gallery')).toBeVisible({ timeout: 30_000 });
  page.once('dialog', (dialog) => void dialog.accept());
  await page.getByTestId(`delete-project-${projectId}`).click();
  const deleted = await page.request.get(`/api/projects/${projectId}`);
  expect(deleted.status()).toBe(404);
});
