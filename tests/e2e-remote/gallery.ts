import { expect, type Page } from '@playwright/test';

/** Create a brand-new project and enter it. Never clicks an existing project. */
export async function createFromGallery(page: Page): Promise<string> {
  await page.getByRole('button', { name: '新建项目' }).click();
  await expect(page.getByTestId('project-wizard')).toBeVisible();
  await page.getByRole('button', { name: '下一步' }).click();
  await page.getByRole('button', { name: '下一步' }).click();
  await page.getByRole('button', { name: '创建项目' }).click();
  await expect(page.getByTestId('grid-row-0')).toBeVisible({ timeout: 30_000 });
  const id = await page.evaluate(() => localStorage.getItem('subweb-project-id'));
  if (!id) throw new Error('新建项目后未记录 subweb-project-id');
  return id;
}

/** Semantic alias used by tests that need a dedicated project. */
export const createDedicatedProject = createFromGallery;


/** Open the gallery with the session established via context.request. */
export async function enterAuthenticatedGallery(page: Page): Promise<void> {
  await page.goto('/');
  const login = page.getByTestId('remote-login');
  const gallery = page.getByTestId('project-gallery');
  await expect(gallery.or(login)).toBeVisible({ timeout: 30_000 });
  if (await login.isVisible().catch(() => false)) {
    throw new Error(
      '页面显示登录页：context.request 的管理员会话未与浏览器 context 共享，拒绝在未认证状态下继续',
    );
  }
  await expect(gallery).toBeVisible({ timeout: 30_000 });
}

/** Enter a project by its recorded id; no fallback to "first" project. */
export async function enterProjectById(page: Page, projectId: string): Promise<void> {
  await expect(page.getByTestId('project-gallery')).toBeVisible({ timeout: 30_000 });
  const target = page.locator(`.project-item[data-project-id="${projectId}"]`);
  await expect(target).toHaveCount(1, { timeout: 30_000 });
  await target.click();
  await expect(page.getByTestId('grid-row-0')).toBeVisible({ timeout: 30_000 });
}

/** Reload helper that only uses the project id this test recorded. */
export async function enterCurrentAfterReload(page: Page): Promise<void> {
  await expect(page.getByTestId('project-gallery')).toBeVisible({ timeout: 30_000 });
  const id = await page.evaluate(() => localStorage.getItem('subweb-project-id'));
  if (!id) {
    throw new Error(
      '无法恢复测试项目：localStorage 中没有 subweb-project-id；禁止回退到已有项目',
    );
  }
  await enterProjectById(page, id);
}
