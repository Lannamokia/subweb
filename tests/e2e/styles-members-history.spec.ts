/**
 * 样式管理、成员面板与编辑历史的浏览器测试（mock 后端）。
 */
import { expect, test } from '@playwright/test';

test.describe('样式管理（mock）', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/');
    await expect(page.getByTestId('subtitle-grid')).toBeVisible({ timeout: 15000 });
    await page.getByRole('button', { name: '字幕', exact: true }).click();
    await page.getByRole('button', { name: '样式管理…' }).click();
    await expect(page.getByTestId('styles-dialog')).toBeVisible();
  });

  test('新增、编辑并保存样式，样式下拉与默认样式联动', async ({ page }) => {
    await page.getByTestId('style-add').click();
    const editor = page.getByTestId('style-editor');
    await editor.locator('input').first().fill('E2E样式');
    await page.getByTestId('style-save').click();
    await expect(page.getByTestId('styles-list')).toContainText('E2E样式');
    // 默认样式下拉包含新样式
    await expect(page.getByTestId('default-chinese').locator('option')).toContainText(['E2E样式']);
    // 属性行样式下拉同步（关闭对话框后检查）
    await page.keyboard.press('Escape');
    const styleSelect = page.locator('.prop-row select').first();
    await expect(styleSelect.locator('option')).toContainText(['E2E样式']);
  });

  test('删除被引用样式被拒绝，可重映射后删除', async ({ page }) => {
    // 演示项目的第一个样式被多行引用
    const list = page.getByTestId('styles-list');
    const firstName = (await list.locator('.style-item-name').first().textContent()) ?? '';
    await list.locator('.style-item').first().click();
    await page.getByTestId('style-delete').click();
    await expect(page.getByTestId('style-errors')).toContainText('不能直接删除');
    // 选择重映射目标
    await page.locator('.style-remap-row select').selectOption({ index: 1 });
    await page.getByRole('button', { name: /重映射 \d+ 行并删除/ }).click();
    await expect(list).not.toContainText(firstName);
  });

  test('修改颜色与字段后 ASS 导出包含新样式（往返）', async ({ page }) => {
    await page.getByTestId('style-add').click();
    const editor = page.getByTestId('style-editor');
    await editor.locator('input').first().fill('往返样式');
    await page.getByTestId('style-save').click();
    await expect(page.getByTestId('styles-list')).toContainText('往返样式');
    // 等待 mock 落库（saveState 回到已保存）再导出，避免竞态
    await expect(page.getByTestId('save-state')).toHaveText('已保存', { timeout: 5000 });
    await page.keyboard.press('Escape');
    await page.keyboard.press('Control+Shift+s');
    await expect(page.locator('.dialog textarea')).toHaveValue(/Style: 往返样式/, {
      timeout: 10000,
    });
  });
});

test.describe('成员面板（mock）', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/');
    await expect(page.getByTestId('subtitle-grid')).toBeVisible({ timeout: 15000 });
  });

  test('点击在线区域打开成员面板：在线、角色与邀请', async ({ page }) => {
    await page.getByTestId('presence-list').click();
    await expect(page.getByTestId('members-dialog')).toBeVisible();
    await expect(page.getByTestId('members-online')).toContainText('我（演示）');
    await expect(page.getByTestId('members-list')).toContainText('小林');
    // 邀请阿澈
    await page.getByTestId('member-invite-achen').click();
    await expect(page.getByTestId('members-list')).toContainText('阿澈');
    // 调整角色
    await page.getByTestId('member-role-xiaolin').selectOption('viewer');
    await expect(page.getByTestId('member-role-xiaolin')).toHaveValue('viewer');
    // 最后一名 owner 保护
    await expect(page.getByTestId('member-role-demo')).toBeDisabled();
  });
});

test.describe('编辑历史与单步回溯（mock）', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/');
    await expect(page.getByTestId('subtitle-grid')).toBeVisible({ timeout: 15000 });
  });

  test('保存状态入口打开编辑历史：操作者、字段差异与回溯', async ({ page }) => {
    // 做一次文本编辑
    const firstRow = page.locator('[data-testid^="grid-row-"]').first();
    await firstRow.click();
    const originalText = (await firstRow.locator('div').last().textContent()) ?? '';
    await page.getByTestId('edit-box').fill('历史回溯测试文本');
    await page.waitForTimeout(1200); // 防抖 + mock 落库

    // 点击“已保存”状态打开编辑历史（与项目安全审计不同的页面）
    await page.getByTestId('save-state').click();
    await expect(page.getByTestId('edit-history')).toBeVisible();
    await expect(page.getByTestId('edit-history')).toContainText('编辑历史');
    const steps = page.getByTestId('history-step');
    await expect(steps.first()).toContainText('我（演示）');

    // 展开明细：字段级 before → after
    await steps.first().getByRole('button', { name: '明细' }).click();
    const detail = page.getByTestId('history-detail');
    await expect(detail).toContainText('文本');
    await expect(detail).toContainText('历史回溯测试文本');

    // 回溯此操作：文本恢复，且生成新的历史记录
    const countBefore = await steps.count();
    await steps.first().getByRole('button', { name: '回溯此操作' }).click();
    await expect(page.getByText(/已回溯/)).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(firstRow).toContainText(originalText.slice(0, 6));
    // 重新打开：出现“回溯：”新记录，旧记录仍在
    await page.getByTestId('save-state').click();
    await expect(page.getByTestId('history-list')).toContainText('回溯：');
    expect(await page.getByTestId('history-step').count()).toBeGreaterThan(countBefore);
  });

  test('历史与审计相互独立', async ({ page }) => {
    await page.getByTestId('save-state').click();
    await expect(page.getByTestId('edit-history')).toContainText('编辑操作历史');
    await expect(page.getByTestId('edit-history')).toContainText('完全独立');
    await page.keyboard.press('Escape');
    // 审计入口在 文件 → 项目安全与审计（remote-only，mock 下禁用），两者不是同一对话框
    await page.getByRole('button', { name: '文件' }).click();
    const auditItem = page.getByRole('button', { name: '项目安全与审计…' });
    await expect(auditItem).toBeDisabled(); // mock 模式不提供审计后台
  });
});
