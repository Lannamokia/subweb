/**
 * 登录页与远程会话 E2E（路由拦截模拟后端，无需真实 Rust 服务）：
 * 深浅主题与对比度、密码可见性、错误/键盘交互、项目选择搜索、
 * 退出登录与项目切换的状态清理。
 */
import { expect, test, type Page } from '@playwright/test';
import { forceRemoteMode, loginViaUi, mockRemoteApi, MOCK_PROJECTS, TEST_PIXEL_PNG } from './remoteMock';

/** 计算 WCAG 相对亮度对比度 */
function contrastRatio(fg: string, bg: string): number {
  const parse = (color: string): [number, number, number] => {
    const match = /rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(color);
    if (!match) throw new Error(`无法解析颜色：${color}`);
    return [Number(match[1]), Number(match[2]), Number(match[3])];
  };
  const luminance = (color: string): number => {
    const [r, g, b] = parse(color).map((v) => {
      const c = v / 255;
      return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const l1 = luminance(fg);
  const l2 = luminance(bg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

async function inputContrast(page: Page): Promise<number> {
  return page.getByTestId('remote-username').evaluate((el) => {
    const style = getComputedStyle(el);
    return { color: style.color, background: style.backgroundColor };
  }).then(({ color, background }) => contrastRatio(color, background));
}

test.describe('登录页（remote 模式，模拟后端）', () => {
  test.beforeEach(async ({ page }) => {
    await forceRemoteMode(page);
  });

  test('浅色主题：布局、品牌与输入对比度', async ({ page }) => {
    await mockRemoteApi(page);
    await page.goto('/');
    await expect(page.getByTestId('remote-login')).toBeVisible();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
    await expect(page.getByText('Aegisub 风格听译协作平台')).toBeVisible();
    // 输入文字与背景对比度 ≥ 4.5（WCAG AA）
    expect(await inputContrast(page)).toBeGreaterThanOrEqual(4.5);
    // 标签与卡片背景对比
    const labelRatio = await page
      .locator('.auth-field span', { hasText: '用户名' })
      .evaluate((el) => {
        const style = getComputedStyle(el);
        const card = el.closest('.auth-card')!;
        return { color: style.color, background: getComputedStyle(card).backgroundColor };
      })
      .then(({ color, background }) => contrastRatio(color, background));
    expect(labelRatio).toBeGreaterThanOrEqual(4.5);
  });

  test('深色主题：手动切换、持久化与对比度', async ({ page }) => {
    await mockRemoteApi(page);
    await page.goto('/');
    await page.getByTestId('theme-toggle').click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    expect(await inputContrast(page)).toBeGreaterThanOrEqual(4.5);
    // 持久化：刷新后仍为深色
    await page.reload();
    await expect(page.getByTestId('remote-login')).toBeVisible();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  });

  test('跟随系统 prefers-color-scheme', async ({ browser }) => {
    const context = await browser.newContext({ colorScheme: 'dark' });
    const page = await context.newPage();
    await forceRemoteMode(page);
    await mockRemoteApi(page);
    await page.goto('/');
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await context.close();
  });

  test('密码可见性切换与键盘提交', async ({ page }) => {
    const api = await mockRemoteApi(page);
    await page.goto('/');
    const password = page.getByTestId('remote-password');
    await password.fill('secret');
    await expect(password).toHaveAttribute('type', 'password');
    await page.getByTestId('toggle-password').click();
    await expect(password).toHaveAttribute('type', 'text');
    await page.getByTestId('toggle-password').click();
    await expect(password).toHaveAttribute('type', 'password');
    // 键盘：Enter 提交表单
    await page.getByTestId('remote-username').fill('admin');
    await password.press('Enter');
    await expect(page.getByTestId('project-choose')).toBeVisible();
    expect(api.isLoggedIn()).toBe(true);
  });

  test('登录失败显示错误提示（role=alert）', async ({ page }) => {
    await mockRemoteApi(page);
    await page.goto('/');
    await page.getByTestId('remote-username').fill('admin');
    await page.getByTestId('remote-password').fill('wrong');
    await page.getByTestId('login-submit').click();
    await expect(page.getByTestId('login-error')).toBeVisible();
    await expect(page.getByTestId('login-error')).toContainText('用户名或密码错误');
    await expect(page.getByTestId('remote-login')).toBeVisible();
  });

  test('只有一个项目时也先显示海报墙，点击后才进入', async ({ page }) => {
    await mockRemoteApi(page, { projects: [MOCK_PROJECTS[0]] });
    await loginViaUi(page);
    await expect(page.getByTestId('project-gallery')).toBeVisible();
    await expect(page.getByTestId('grid-row-0')).toHaveCount(0);
    await page.locator('button.project-item', { hasText: '项目一' }).click();
    await expect(page.getByTestId('grid-row-0')).toBeVisible({ timeout: 15000 });
  });

  test('项目超出视口时海报墙可纵向滚动到最后一个项目', async ({ page }) => {
    await page.setViewportSize({ width: 900, height: 600 });
    const projects = Array.from({ length: 30 }, (_, index) => ({
      id: `scroll-${index}`,
      name: `滚动项目 ${String(index + 1).padStart(2, '0')}`,
      role: 'owner' as const,
      revision: 1,
      lineCount: 1,
      updatedAt: index,
    }));
    await mockRemoteApi(page, { projects });
    await loginViaUi(page);
    const center = page.locator('.gallery-center');
    expect(await center.evaluate((element) => element.scrollHeight > element.clientHeight)).toBe(true);
    const last = page.locator('button.project-item', { hasText: '滚动项目 30' });
    expect((await last.boundingBox())!.y).toBeGreaterThan(600);
    await last.scrollIntoViewIfNeeded();
    expect(await center.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
    const bounds = await last.boundingBox();
    expect(bounds!.y).toBeGreaterThanOrEqual(0);
    expect(bounds!.y).toBeLessThan(600);
  });

  test('本地图片经统一裁剪器保存并刷新海报', async ({ page }) => {
    await mockRemoteApi(page);
    await loginViaUi(page);
    const card = page.locator('.project-poster-card', { hasText: '项目一' });
    await card.getByRole('button', { name: '设置封面' }).click();
    await expect(page.getByTestId('cover-dialog')).toBeVisible();
    await page.getByTestId('cover-upload').locator('input[type=file]').setInputFiles({
      name: 'cover.png',
      mimeType: 'image/png',
      buffer: TEST_PIXEL_PNG,
    });
    await expect(page.getByTestId('cover-cropper')).toBeVisible();
    await expect(page.getByRole('button', { name: '保存封面' })).toBeEnabled();
    await page.getByRole('button', { name: '保存封面' }).click();
    await expect(page.getByTestId('cover-dialog')).toHaveCount(0);
    await expect(card.locator('img')).toBeVisible();
    await expect(card.locator('img')).toHaveAttribute('src', /\/cover\?v=1$/);
  });

  test('项目选择：列表、搜索与进入项目', async ({ page }) => {
    const projects = [
      ...[' Alpha', ' Beta', ' Gamma', ' Delta', ' Sigma'].map((name, i) => ({
        id: `px-${i}`,
        name: `项目${name.trim()}`,
        role: 'owner' as const,
        revision: 1,
        lineCount: i + 1,
        updatedAt: i,
      })),
    ];
    await mockRemoteApi(page, { projects });
    await loginViaUi(page);
    // 超过 4 个项目时出现搜索框
    const search = page.getByTestId('project-search');
    await expect(search).toBeVisible();
    await search.fill('gamma');
    await expect(page.locator('button.project-item', { hasText: '项目Gamma' })).toBeVisible();
    await expect(page.getByRole('button', { name: /项目Alpha/ })).toBeHidden();
  });
});

test.describe('会话：退出登录与项目切换（模拟后端）', () => {
  test.beforeEach(async ({ page }) => {
    await forceRemoteMode(page);
  });

  test('退出登录：调用真实 logout、清理状态并回到登录页', async ({ page }) => {
    const api = await mockRemoteApi(page);
    await loginViaUi(page);
    await page.locator('button.project-item', { hasText: '项目一' }).click();
    await expect(page.getByTestId('grid-row-0')).toBeVisible({ timeout: 15000 });
    await expect(page.getByTestId('grid-row-0')).toContainText('项目一的第一行');

    await page.getByTestId('user-menu-button').click();
    await page.getByRole('button', { name: '退出登录' }).click();
    await expect(page.getByTestId('remote-login')).toBeVisible();
    expect(api.isLoggedIn()).toBe(false);
    // 本地项目选择被清除
    const stored = await page.evaluate(() => localStorage.getItem('subweb-project-id'));
    expect(stored).toBeNull();
  });

  test('项目切换：不串数据，完整加载目标项目', async ({ page }) => {
    await mockRemoteApi(page);
    await loginViaUi(page);
    await page.locator('button.project-item', { hasText: '项目一' }).click();
    await expect(page.getByTestId('grid-row-0')).toContainText('项目一的第一行', {
      timeout: 15000,
    });

    await page.getByRole('button', { name: '文件' }).click();
    await page.getByRole('button', { name: '退出到项目画廊' }).click();
    await expect(page.getByTestId('project-gallery')).toBeVisible();
    await expect(page.getByTestId('project-switcher')).toHaveCount(0);
    await page.locator('button.project-item', { hasText: '项目二' }).click();
    await expect(page.getByTestId('grid-row-0')).toContainText('项目二的字幕行', {
      timeout: 15000,
    });
    await expect(page.getByText('项目一的第一行')).toHaveCount(0);
  });
});
