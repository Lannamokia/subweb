import { expect } from '@playwright/test';
import { test } from './test';
import { createDedicatedProject, enterCurrentAfterReload } from './gallery';

const username = process.env.SUBWEB_ADMIN_USER ?? 'admin';
const password = process.env.SUBWEB_ADMIN_PASSWORD ?? 'test-pass-123';

test('remote: 登录、创建/加载项目、编辑保存、刷新持久化、导出', async ({ page }) => {
  page.on('pageerror', (error) => {
    throw new Error(`page error: ${error.message}`);
  });
  await page.goto('/');
  await expect(page.getByTestId('remote-login')).toBeVisible();
  await page.getByTestId('remote-username').fill(username);
  await page.getByTestId('remote-password').fill(password);
  await page.getByRole('button', { name: '登录' }).click();

  const firstRow = page.getByTestId('grid-row-0');
  await createDedicatedProject(page);
  await expect(firstRow).toBeVisible({ timeout: 30_000 });
  const before = await firstRow.innerText();
  await firstRow.click();
  const marker = `remote-e2e-${Date.now()}`;
  await page.getByTestId('edit-box').fill(marker);
  await page.waitForTimeout(1200);
  await page.keyboard.press('Control+s');
  await expect(page.locator('.save-state')).toContainText('已保存', { timeout: 10_000 });

  await page.reload({ waitUntil: 'networkidle' });
  await enterCurrentAfterReload(page);
  await expect(page.getByTestId('grid-row-0')).toContainText(marker);

  await page.keyboard.press('Control+Shift+S');
  await expect(page.locator('.dialog')).toBeVisible();
  await expect
    .poll(async () => page.locator('.dialog textarea').inputValue(), { timeout: 15_000 })
    .toContain(marker);
  const exported = await page.locator('.dialog textarea').inputValue();
  expect(exported).toContain('[Events]');
  expect(exported).not.toBe(before);
});
