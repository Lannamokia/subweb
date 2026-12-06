/**
 * 全局设置页面与对象存储直传（mock 演示 + 路由拦截的 remote 模拟）。
 */
import { expect, test } from '@playwright/test';
import {
  MOCK_PROJECTS,
  forceRemoteMode,
  loginViaUi,
  mockRemoteApi,
  snapshotFor,
} from './remoteMock';

test.describe('全局设置（mock 演示）', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/');
    await expect(page.getByTestId('subtitle-grid')).toBeVisible({ timeout: 15000 });
  });

  test('管理员入口打开全屏页面，四个标签可切换', async ({ page }) => {
    await page.getByTestId('user-menu-button').click();
    await page.getByTestId('user-menu-global-settings').click();
    await expect(page.getByTestId('global-settings')).toBeVisible();
    // 用户管理（默认标签）
    await expect(page.getByTestId('users-panel')).toBeVisible();
    // 硬件：复用同一 Panel（mock 演示状态卡）
    await page.getByTestId('settings-tab-hardware').click();
    await expect(page.getByTestId('hw-card-qsv')).toBeVisible();
    await expect(page.getByTestId('gpu-guide')).toBeVisible();
    // 档位
    await page.getByTestId('settings-tab-profiles').click();
    await expect(page.locator('.profiles-panel')).toBeVisible();
    // 对象存储
    await page.getByTestId('settings-tab-storage').click();
    await expect(page.getByTestId('storage-panel')).toBeVisible();
    // 返回编辑器
    await page.getByTestId('global-settings-close').click();
    await expect(page.getByTestId('global-settings')).toBeHidden();
    await expect(page.getByTestId('subtitle-grid')).toBeVisible();
  });

  test('用户管理：创建、禁用、最后管理员保护', async ({ page }) => {
    page.on('dialog', (dialog) => void dialog.accept());
    await page.getByTestId('user-menu-button').click();
    await page.getByTestId('user-menu-global-settings').click();
    await expect(page.getByTestId('users-table')).toContainText('demo');
    // 创建用户
    await page.getByTestId('user-create-toggle').click();
    await page.getByTestId('user-create-username').fill('newbie');
    await page.getByTestId('user-create-password').fill('password-123');
    await page.getByTestId('user-create-submit').click();
    await expect(page.getByTestId('user-row-newbie')).toBeVisible();
    // 禁用 → 状态变化
    await page.getByTestId('user-row-newbie').getByRole('button', { name: '禁用' }).click();
    await expect(page.getByTestId('user-row-newbie')).toContainText('已禁用');
    // 启用恢复
    await page.getByTestId('user-row-newbie').getByRole('button', { name: '启用' }).click();
    await expect(page.getByTestId('user-row-newbie')).toContainText('正常');
    // 最后一名管理员保护（demo 是唯一管理员）
    await page.getByTestId('user-row-demo').getByRole('button', { name: '撤销管理员' }).click();
    await expect(page.getByTestId('users-error')).toContainText('最后一名');
    // 重置密码
    await page.getByTestId('user-row-newbie').getByRole('button', { name: '重置密码' }).click();
    await page.getByTestId('user-reset-input-newbie').fill('new-password-1');
    await page.getByTestId('user-reset-submit-newbie').click();
    await expect(page.getByText(/已重置/)).toBeVisible();
  });

  test('用户管理：删除其他用户需确认并从列表移除，不能删除自己', async ({ page }) => {
    page.on('dialog', (dialog) => void dialog.accept());
    await page.getByTestId('user-menu-button').click();
    await page.getByTestId('user-menu-global-settings').click();
    await expect(page.getByTestId('user-row-xiaolin')).toBeVisible();
    await expect(page.getByTestId('user-delete-demo')).toBeDisabled();
    await page.getByTestId('user-delete-xiaolin').click();
    await expect(page.getByTestId('user-row-xiaolin')).toHaveCount(0);
    await expect(page.getByText(/已删除「小林」/)).toBeVisible();
  });

  test('媒体版本：列出、切换旧版并删除非当前版本', async ({ page }) => {
    page.on('dialog', (dialog) => void dialog.accept());
    await page.getByRole('button', { name: '文件' }).click();
    await page.getByRole('button', { name: '媒体与转码档位…' }).click();
    await expect(page.getByTestId('media-version-list')).toBeVisible();
    const current = page.getByTestId('media-version-demo-asset-current');
    const older = page.getByTestId('media-version-demo-asset-old');
    await expect(current).toContainText('当前');
    await page.getByTestId('media-version-activate-demo-asset-old').click();
    await expect(older).toContainText('当前');
    await expect(current).not.toContainText('当前');
    const assetId = await page.evaluate(() => {
      const store = (
        window as unknown as {
          __subwebEditorStore?: { getState: () => { media?: { assetId?: string } } };
        }
      ).__subwebEditorStore;
      return store?.getState().media?.assetId;
    });
    expect(assetId).toBe('demo-asset-old');
    await page.getByTestId('media-version-delete-demo-asset-current').click();
    await expect(current).toHaveCount(0);
    await expect(page.getByText(/已删除媒体版本/)).toBeVisible();
  });

  test('对象存储：校验、保存与演示测试连接', async ({ page }) => {
    await page.getByTestId('user-menu-button').click();
    await page.getByTestId('user-menu-global-settings').click();
    await page.getByTestId('settings-tab-storage').click();
    await expect(page.getByTestId('storage-mock-banner')).toBeVisible();
    // 非法 endpoint → 校验错误
    await page.getByTestId('storage-endpoint').fill('not-a-url');
    await page.getByTestId('storage-save').click();
    await expect(page.getByTestId('storage-validation')).toContainText('不是合法的 URL');
    // 修正并保存
    await page.getByTestId('storage-endpoint').fill('https://s3.example.com');
    await page.getByTestId('storage-save').click();
    await expect(page.getByText('对象存储设置已保存')).toBeVisible();
    // secret 不回显
    await expect(page.getByTestId('storage-secret')).toHaveValue('');
    // 测试连接（演示标注）
    await page.getByTestId('storage-test').click();
    await expect(page.getByTestId('storage-test-result')).toContainText('连接成功');
    await expect(page.getByTestId('storage-test-result')).toContainText('未连接真实 S3');
  });

  test('浏览器直传演示：状态机、进度、取消', async ({ page }) => {
    // 项目存储切到对象存储
    await page.getByRole('button', { name: '文件' }).click();
    await page.getByRole('button', { name: '媒体与转码档位…' }).click();
    await expect(page.getByTestId('media-dialog')).toBeVisible();
    await page.getByTestId('project-storage-select').selectOption('object');
    await expect(page.getByTestId('direct-upload-demo-banner')).toBeVisible();
    // 选择 5MB 假视频（3 个分片）
    const buffer = Buffer.alloc(5 * 1024 * 1024, 1);
    await page.getByTestId('media-file-input').setInputFiles({
      name: 'demo.mp4',
      mimeType: 'video/mp4',
      buffer,
    });
    await page.getByTestId('direct-upload-button').click();
    await expect(page.getByTestId('upload-status')).toBeVisible();
    await expect(page.getByText(/演示直传完成/)).toBeVisible({ timeout: 15000 });
    await expect(page.getByTestId('upload-status')).toContainText('直传完成');
    // 再来一次并取消
    await page.getByTestId('direct-upload-button').click();
    await page.getByTestId('upload-cancel').click();
    await expect(page.getByTestId('upload-status')).toContainText('已取消');
  });

  test('Escape 关闭全局设置；退出登录后全局设置保持关闭', async ({ page }) => {
    await page.getByTestId('user-menu-button').click();
    await page.getByTestId('user-menu-global-settings').click();
    await expect(page.getByTestId('global-settings')).toBeVisible();
    await expect(page).toHaveURL(/#\/settings$/);
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('global-settings')).toBeHidden();
    // mock 退出登录 = 重置演示；全局设置不会被残留打开
    await page.getByTestId('user-menu-button').click();
    await page.getByRole('button', { name: '退出登录（重置演示）' }).click();
    await expect(page.getByTestId('subtitle-grid')).toBeVisible({ timeout: 10000 });
    await expect(page.getByTestId('global-settings')).toBeHidden();
  });
});

test.describe('全局设置权限（remote 模拟）', () => {
  test.beforeEach(async ({ page }) => {
    await forceRemoteMode(page);
  });

  test('非管理员：无入口且 #/settings 直接访问被拒绝', async ({ page }) => {
    await mockRemoteApi(page, { admin: false });
    await loginViaUi(page);
    await page.locator('button.project-item', { hasText: '项目一' }).click();
    await expect(page.getByTestId('grid-row-0')).toBeVisible({ timeout: 15000 });
    // 用户菜单没有全局设置入口
    await page.getByTestId('user-menu-button').click();
    await expect(page.getByTestId('user-menu-global-settings')).toHaveCount(0);
    await page.keyboard.press('Escape');
    // 直接访问 #/settings → 安全提示而非内容
    await page.evaluate(() => {
      window.location.hash = '#/settings';
    });
    await page.reload();
    await expect(page.getByTestId('project-gallery')).toBeVisible();
    await page.locator('button.project-item', { hasText: '项目一' }).click();
    await expect(page.getByTestId('grid-row-0')).toBeVisible({ timeout: 15000 });
    await expect(page.getByTestId('global-settings-denied')).toBeVisible();
    await expect(page.getByTestId('global-settings-denied')).toContainText('无权访问');
  });

  test('处理中媒体按 0.5–1 秒轮询刷新阶段与百分比，就绪后停止', async ({ page }) => {
    await mockRemoteApi(page);
    const project = MOCK_PROJECTS[0];
    const snapshot = snapshotFor(project, '进度刷新');
    let currentMedia = {
      ...snapshot.media,
      state: 'probing',
      progress: 0.1,
      backend: 'cpu',
      durationMs: 4000,
    };
    let mediaCalls = 0;
    const sequence = [
      { state: 'probing', progress: 0.25 },
      { state: 'transcoding', progress: 0.6 },
      { state: 'ready', progress: 1 },
    ] as const;
    // Register after mockRemoteApi so these routes take precedence.
    await page.route('**/api/projects/p1', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ...snapshot, media: currentMedia }),
      }),
    );
    await page.route('**/api/projects/p1/media', (route) => {
      const next = sequence[Math.min(mediaCalls, sequence.length - 1)];
      mediaCalls += 1;
      currentMedia = { ...currentMedia, ...next };
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(currentMedia),
      });
    });

    await loginViaUi(page);
    await page.locator('button.project-item', { hasText: '项目一' }).click();
    await expect(page.getByTestId('grid-row-0')).toBeVisible({ timeout: 15000 });
    await expect(page.getByTestId('media-progress')).toContainText(/分析媒体|转码中/);
    await expect(page.getByTestId('media-progress')).toContainText('就绪', { timeout: 5000 });
    expect(mediaCalls).toBeGreaterThanOrEqual(2);
    const callsAtReady = mediaCalls;
    await page.waitForTimeout(1800);
    expect(mediaCalls).toBe(callsAtReady);
  });

  test('管理员：对象存储接口未实现时明确提示，不伪装可用', async ({ page }) => {
    await mockRemoteApi(page);
    await loginViaUi(page);
    await page.locator('button.project-item', { hasText: '项目一' }).click();
    await expect(page.getByTestId('grid-row-0')).toBeVisible({ timeout: 15000 });
    await page.getByTestId('user-menu-button').click();
    await page.getByTestId('user-menu-global-settings').click();
    await page.getByTestId('settings-tab-storage').click();
    await expect(page.getByTestId('storage-unsupported')).toBeVisible();
    await expect(page.getByTestId('storage-unsupported')).toContainText('后端尚未提供对象存储接口');
    // 媒体对话框同样诚实提示
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: '文件' }).click();
    await page.getByRole('button', { name: '媒体与转码档位…' }).click();
    await expect(page.getByTestId('storage-unsupported-hint')).toBeVisible();
  });
});
