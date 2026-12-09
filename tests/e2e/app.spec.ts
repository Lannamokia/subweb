import { expect, test } from '@playwright/test';

test.describe('subweb 前端 E2E（mock 后端）', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/');
    // 等待演示项目加载完成
    await expect(page.getByTestId('subtitle-grid')).toBeVisible({ timeout: 15000 });
  });

  test('主界面布局：菜单、工具栏、说话人条、表格、状态栏', async ({ page }) => {
    await expect(page.getByRole('menubar')).toBeVisible();
    await expect(page.getByRole('toolbar')).toBeVisible();
    await expect(page.getByTestId('speaker-strip')).toBeVisible();
    await expect(page.getByTestId('video-panel')).toBeVisible();
    await expect(page.getByTestId('spectrum-panel')).toBeVisible();
    await expect(page.getByTestId('edit-box')).toBeVisible();
    await expect(page.getByTestId('status-bar')).toBeVisible();
    await expect(page.getByText('开始时间')).toBeVisible();
  });

  test('说话人标签条紧邻播放器 transport，且仅渲染一个实例', async ({ page }) => {
    const relation = await page.evaluate(() => {
      const video = document.querySelector('[data-testid="video-panel"]') as HTMLElement | null;
      const strip = document.querySelector('[data-testid="speaker-strip"]') as HTMLElement | null;
      const transport = video?.querySelector('.transport') as HTMLElement | null;
      if (!video || !strip || !transport) return null;
      return {
        count: document.querySelectorAll('[data-testid="speaker-strip"]').length,
        followsVideo: Boolean(
          video.compareDocumentPosition(strip) & Node.DOCUMENT_POSITION_FOLLOWING,
        ),
        belowTransport:
          strip.getBoundingClientRect().top >= transport.getBoundingClientRect().bottom - 1,
        sameColumn: strip.parentElement?.parentElement === video.parentElement,
      };
    });
    expect(relation).toEqual({
      count: 1,
      followsVideo: true,
      belowTransport: true,
      sameColumn: true,
    });
  });

  test('说话人标签可拖拽到字幕行，新布局不破坏拖拽', async ({ page }) => {
    const tag = page.getByTestId('speaker-strip').locator('.speaker-tag').first();
    const name = ((await tag.textContent()) ?? '').replace(/\d+$/, '').trim();
    const row = page.locator('[data-testid^="grid-row-"]').nth(1);
    const dataTransfer = await page.evaluateHandle(() => new DataTransfer());
    await tag.dispatchEvent('dragstart', { dataTransfer });
    await row.dispatchEvent('dragover', { dataTransfer });
    await row.dispatchEvent('drop', { dataTransfer });
    await expect(row).toContainText(name.slice(0, 2));
  });

  test('表格选择：单击/Ctrl/Shift', async ({ page }) => {
    const rows = page.locator('[data-testid^="grid-row-"]');
    await rows.nth(0).click();
    await rows.nth(2).click({ modifiers: ['Control'] });
    await rows.nth(4).click({ modifiers: ['Shift'] });
    await expect(page.getByText(/选中 3 行/)).toBeVisible();
  });

  test('多选后右键已选行保留选择，菜单命令作用于完整选择集', async ({ page }) => {
    const rows = page.locator('[data-testid^="grid-row-"]');
    await rows.nth(0).click();
    await rows.nth(2).click({ modifiers: ['Control'] });
    await rows.nth(4).click({ modifiers: ['Shift'] });
    await expect(page.getByText(/选中 3 行/)).toBeVisible();

    await rows.nth(2).click({ button: 'right' });
    await expect(page.getByText(/选中 3 行/)).toBeVisible();
    const menu = page.getByTestId('context-menu');
    await expect(menu).toBeVisible();
    await menu.getByText('复制行', { exact: true }).click();
    await expect(page.getByText('已复制 3 行')).toBeVisible();
  });

  test('底部行右键菜单在视口内展开，末尾操作可滚动到达', async ({ page }) => {
    await page.setViewportSize({ width: 900, height: 600 });
    const rows = page.locator('[data-testid^="grid-row-"]');
    await rows.last().click({ button: 'right' });
    const menu = page.getByTestId('context-menu');
    await expect(menu).toBeVisible();
    const box = await menu.boundingBox();
    expect(box).not.toBeNull();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.y).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(900);
    expect(box!.y + box!.height).toBeLessThanOrEqual(600);
    const deleteItem = menu.locator('.dd-item').filter({ hasText: '删除行' });
    await deleteItem.scrollIntoViewIfNeeded();
    const deleteBox = await deleteItem.boundingBox();
    expect(deleteBox!.y).toBeGreaterThanOrEqual(box!.y);
    expect(deleteBox!.y + deleteBox!.height).toBeLessThanOrEqual(box!.y + box!.height);
  });

  test('Ctrl+Alt+C / Ctrl+Alt+F 复制空轴', async ({ page }) => {
    const rows = page.locator('[data-testid^="grid-row-"]');
    await rows.nth(1).click();
    const countText = () => page.getByText(/共 \d+ 行/);
    const before = await countText().textContent();
    const beforeN = Number(/共 (\d+) 行/.exec(before ?? '')?.[1]);
    await page.keyboard.press('Control+Alt+c');
    await expect(countText()).toHaveText(`共 ${beforeN + 1} 行，选中 1 行`);
    await page.keyboard.press('Control+Alt+f');
    await expect(countText()).toHaveText(`共 ${beforeN + 2} 行，选中 1 行`);
    // 一次撤销删除一行
    await page.keyboard.press('Control+z');
    await expect(countText()).toHaveText(`共 ${beforeN + 1} 行，选中 1 行`);
  });

  test('说话人标签点击应用与 Actor 列同步', async ({ page }) => {
    const rows = page.locator('[data-testid^="grid-row-"]');
    await rows.nth(0).click();
    const strip = page.getByTestId('speaker-strip');
    const tag = strip.locator('.speaker-tag').first();
    const name = (await tag.textContent()) ?? '';
    await tag.click();
    // 第一行说话人列应显示该名字
    await expect(rows.nth(0)).toContainText(name.replace(/\d+$/, '').trim().slice(0, 2));
  });

  test('编辑框输入并防抖保存', async ({ page }) => {
    const rows = page.locator('[data-testid^="grid-row-"]');
    await rows.nth(0).click();
    const box = page.getByTestId('edit-box');
    await box.fill('E2E 修改的文本');
    await expect(page.getByText('未保存更改')).toBeVisible();
    await page.waitForTimeout(900);
    await expect(rows.nth(0)).toContainText('E2E 修改的文本');
  });

  test('四种视图切换', async ({ page }) => {
    const status = page.getByTestId('status-bar');
    await status.getByRole('button', { name: '仅字幕' }).click();
    await expect(page.getByTestId('video-panel')).toBeHidden();
    await status.getByRole('button', { name: '视频+字幕' }).click();
    await expect(page.getByTestId('video-panel')).toBeVisible();
    await expect(page.getByTestId('spectrum-panel')).toBeHidden();
    await status.getByRole('button', { name: '音频+字幕' }).click();
    await expect(page.getByTestId('spectrum-panel')).toBeVisible();
    await status.getByRole('button', { name: '完整', exact: true }).click();
    await expect(page.getByTestId('video-panel')).toBeVisible();
    await expect(page.getByTestId('spectrum-panel')).toBeVisible();
  });

  test('无视频视图把说话人条放在字幕表格之前', async ({ page }) => {
    await page.getByTestId('status-bar').getByRole('button', { name: '仅字幕' }).click();
    const relation = await page.evaluate(() => {
      const strip = document.querySelector('[data-testid="speaker-strip"]') as HTMLElement | null;
      const grid = document.querySelector('[data-testid="subtitle-grid"]') as HTMLElement | null;
      return {
        count: document.querySelectorAll('[data-testid="speaker-strip"]').length,
        beforeGrid: Boolean(
          strip && grid && (strip.compareDocumentPosition(grid) & Node.DOCUMENT_POSITION_FOLLOWING),
        ),
      };
    });
    expect(relation).toEqual({ count: 1, beforeGrid: true });
  });

  test('查找替换', async ({ page }) => {
    await page.keyboard.press('Control+f');
    await expect(page.getByText('查找 / 替换')).toBeVisible();
    await page.getByLabel('查找', { exact: true }).fill('少女');
    await expect(page.getByText(/匹配 \d+ 行/)).toBeVisible();
  });

  test('冲突 UI：模拟协作者修改后重试', async ({ page }) => {
    const rows = page.locator('[data-testid^="grid-row-"]');
    await rows.nth(0).click();
    // 本地开始编辑（产生 pending 草稿）
    const box = page.getByTestId('edit-box');
    await box.fill('本地草稿内容');
    // 模拟协作者改同一行
    await page.getByRole('button', { name: '模拟协作者修改' }).click();
    await expect(page.getByTestId('conflict-banner')).toBeVisible({ timeout: 5000 });
    await page.getByRole('button', { name: '基于新版本重试' }).click();
    await expect(page.getByTestId('conflict-banner')).toBeHidden();
  });

  test('导出 ASS 对话框', async ({ page }) => {
    await page.keyboard.press('Control+Shift+s');
    await expect(page.getByText('导出 ASS')).toBeVisible();
    await expect(page.locator('textarea[readonly]')).toHaveValue(/\[Script Info\]/);
  });

  test('菜单栏包含自动化（禁用项）', async ({ page }) => {
    await page.getByRole('button', { name: '自动化' }).click();
    const item = page.getByRole('button', { name: /自动化管理器/ });
    await expect(item).toBeVisible();
    await expect(item).toBeDisabled();
  });
});
