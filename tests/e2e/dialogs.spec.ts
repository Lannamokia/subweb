/**
 * 弹窗统一交互（Escape/遮罩/焦点）与内容 E2E：
 * mock 模式覆盖大部分对话框；转码档位/安全审计用路由拦截的 remote 模式，
 * 并在 1280×720、1920×1080 与窄窗口断言无横向溢出。
 */
import { expect, test, type Page } from '@playwright/test';
import { buildZipDirectory } from '../helpers/zipFixture';
import { forceRemoteMode, loginViaUi, mockRemoteApi } from './remoteMock';

async function expectNoHorizontalOverflow(page: Page, selector = '.dialog') {
  const result = await page.locator(selector).evaluate((el) => ({
    scrollWidth: el.scrollWidth,
    clientWidth: el.clientWidth,
    docScroll: document.documentElement.scrollWidth,
    inner: window.innerWidth,
  }));
  expect(result.scrollWidth).toBeLessThanOrEqual(result.clientWidth + 1);
  expect(result.docScroll).toBeLessThanOrEqual(result.inner + 1);
}

test.describe('统一弹窗（mock 模式）', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/');
    await expect(page.getByTestId('subtitle-grid')).toBeVisible({ timeout: 15000 });
  });

  const cases: { name: string; open: (page: Page) => Promise<void>; marker: string }[] = [
    {
      name: '查找替换',
      open: async (page) => page.keyboard.press('Control+f'),
      marker: '查找 / 替换',
    },
    {
      name: '导出 ASS',
      open: async (page) => page.keyboard.press('Control+Shift+s'),
      marker: '导出 ASS',
    },
    {
      name: '快捷键表',
      open: async (page) => {
        await page.getByRole('button', { name: '查看' }).click();
        await page.getByRole('button', { name: '快捷键设置…' }).click();
      },
      marker: '快捷键表与冲突检测',
    },
    {
      name: '编辑历史',
      open: async (page) => {
        await page.getByRole('button', { name: '查看' }).click();
        await page.getByRole('button', { name: '编辑历史（单步回溯）…' }).click();
      },
      marker: '编辑历史（单步回溯）',
    },
    {
      name: '关于',
      open: async (page) => {
        await page.getByRole('button', { name: '帮助' }).click();
        await page.getByRole('button', { name: '关于' }).click();
      },
      marker: '关于 subweb',
    },
    {
      name: '新建项目向导',
      open: async (page) => {
        await page.getByRole('button', { name: '文件' }).click();
        await page.getByRole('button', { name: '新建项目（导入 ASS）…' }).click();
      },
      marker: '新建项目（导入 ASS）',
    },
  ];

  for (const item of cases) {
    test(`${item.name}：打开、Escape 关闭、遮罩关闭`, async ({ page }) => {
      await item.open(page);
      const dialog = page.locator('.dialog');
      await expect(dialog).toBeVisible();
      await expect(dialog.getByText(item.marker).first()).toBeVisible();
      // Escape 关闭
      await page.keyboard.press('Escape');
      await expect(dialog).toBeHidden();
      // 重新打开，遮罩点击关闭
      await item.open(page);
      await expect(dialog).toBeVisible();
      await page.mouse.click(10, 10);
      await expect(dialog).toBeHidden();
    });
  }

  test('硬件后端：mock 演示标注、四家状态卡与三家 Docker 指导', async ({ page }) => {
    await page.getByRole('button', { name: '文件' }).click();
    await page.getByRole('button', { name: '转码硬件后端…' }).click();
    await expect(page.getByTestId('hardware-dialog')).toBeVisible();
    await expect(page.getByTestId('hardware-mock-banner')).toBeVisible();
    for (const kind of ['nvenc', 'qsv', 'vaapi', 'cpu']) {
      await expect(page.getByTestId(`hw-card-${kind}`)).toBeVisible();
    }
    await expect(page.getByTestId('hw-card-qsv')).toContainText('低功耗');
    // 三家 Docker 指导标签页与复制按钮
    await expect(page.getByTestId('gpu-guide-nvidia')).toBeVisible();
    await expect(page.getByTestId('gpu-guide-nvidia')).toContainText('NVIDIA Container Toolkit');
    await expect(page.getByTestId('gpu-guide-nvidia')).toContainText('--gpus all');
    await page.getByTestId('gpu-tab-intel').click();
    await expect(page.getByTestId('gpu-guide-intel')).toContainText('/dev/dri');
    await expect(page.getByTestId('gpu-guide-intel')).toContainText('render');
    await expect(page.getByTestId('gpu-guide-intel')).toContainText('low_power');
    await page.getByTestId('gpu-tab-amd').click();
    await expect(page.getByTestId('gpu-guide-amd')).toContainText('VAAPI');
    await expect(page.getByTestId('gpu-guide-amd')).toContainText('/dev/dri');
    // 复制按钮
    const copyButton = page.getByTestId('copy-block-btn').first();
    await copyButton.click();
    await expect(copyButton).toHaveText('已复制');
  });

  test('项目字体：ZIP 递归导入 mock 演示', async ({ page }) => {
    await page.getByRole('button', { name: '文件' }).click();
    await page.getByRole('button', { name: '项目字体…' }).click();
    await expect(page.getByText('项目字体', { exact: true })).toBeVisible();
    const zip = buildZipDirectory([
      'fonts/思源黑体.ttf',
      'nested/dir/NotoSerif.otf',
      'readme.txt',
    ]);
    await page.getByTestId('font-file-input').setInputFiles({
      name: 'project-fonts.zip',
      mimeType: 'application/zip',
      buffer: Buffer.from(zip),
    });
    await page.getByTestId('font-upload-button').click();
    await expect(page.getByTestId('font-zip-result')).toBeVisible();
    // 明确标注 mock 未真实解压
    await expect(page.getByTestId('font-zip-mock-banner')).toBeVisible();
    await expect(page.getByTestId('font-zip-result')).toContainText('识别字体 2 个');
    await expect(page.getByTestId('font-zip-result')).toContainText('fonts/思源黑体.ttf');
    await expect(page.getByTestId('font-zip-result')).toContainText('nested/dir/NotoSerif.otf');
  });
});

test.describe('转码相关弹窗（remote 模式，模拟后端）', () => {
  test.beforeEach(async ({ page }) => {
    await forceRemoteMode(page);
    await mockRemoteApi(page);
    await loginViaUi(page);
    await page.locator('button.project-item', { hasText: '项目一' }).click();
    await expect(page.getByTestId('grid-row-0')).toBeVisible({ timeout: 15000 });
  });

  test('转码档位：管理员可编辑且无横向溢出（多分辨率）', async ({ page }) => {
    await page.getByRole('button', { name: '文件' }).click();
    await page.getByRole('button', { name: '转码档位设置…' }).click();
    await expect(page.locator('.profile-card')).toHaveCount(4);
    const names = await page.locator('.profile-card input').evaluateAll((inputs) =>
      inputs.map((input) => (input as HTMLInputElement).value),
    );
    expect(names).toContain('1–4 人高清');
    for (const viewport of [
      { width: 1280, height: 720 },
      { width: 1920, height: 1080 },
      { width: 960, height: 640 },
    ]) {
      await page.setViewportSize(viewport);
      await expectNoHorizontalOverflow(page);
    }
    // 关闭按钮可用
    await page.getByRole('button', { name: '关闭', exact: true }).click();
    await expect(page.locator('.dialog')).toBeHidden();
  });

  test('硬件后端：remote 无接口时明确显示“后端尚未提供探测数据”', async ({ page }) => {
    await page.getByRole('button', { name: '文件' }).click();
    await page.getByRole('button', { name: '转码硬件后端…' }).click();
    await expect(page.getByTestId('hardware-dialog')).toBeVisible();
    // 模拟后端没有 /api/transcoder/hardware → 404 → 明确提示，不伪造数据
    await expect(page.getByTestId('hardware-unsupported')).toBeVisible();
    await expect(page.getByTestId('hardware-unsupported')).toContainText('后端尚未提供探测数据');
    await expect(page.getByTestId('gpu-guide')).toBeVisible();
    await expectNoHorizontalOverflow(page);
  });

  test('样式字体 combobox：下拉、过滤、键盘选择且 Escape 只关闭弹层', async ({ page }) => {
    await page.route('**/api/projects/p1/fonts', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify([
          {
            id: 'font-1',
            projectId: 'p1',
            originalName: 'SubwebGlyph-Regular.ttf',
            family: 'SubwebGlyph',
            subfamily: 'Regular',
            format: 'ttf',
            size: 904,
            sha256: 'a',
            uploadedBy: 'user-1',
            uploadedByName: '管理员',
            createdAt: 1,
          },
          {
            id: 'font-2',
            projectId: 'p1',
            originalName: 'SubwebOtherSans-Regular.ttf',
            family: 'SubwebOtherSans',
            subfamily: 'Regular',
            format: 'ttf',
            size: 36484,
            sha256: 'b',
            uploadedBy: 'user-1',
            uploadedByName: '管理员',
            createdAt: 2,
          },
        ]),
      }),
    );
    await page.getByRole('button', { name: '字幕', exact: true }).click();
    await page.getByRole('button', { name: '样式管理…' }).click();
    await expect(page.getByTestId('styles-dialog')).toBeVisible();
    await page.getByTestId('style-add').click();
    await page.getByTestId('font-combobox-toggle').click();
    await expect(page.getByTestId('font-options')).toBeVisible();
    await expect(page.getByRole('option', { name: 'SubwebGlyph' })).toBeVisible();
    await expect(page.getByRole('option', { name: 'SubwebOtherSans' })).toBeVisible();
    const input = page.getByTestId('font-family-input');
    await input.fill('Other');
    await expect(page.getByTestId('font-option')).toHaveCount(1);
    await input.press('ArrowDown');
    await input.press('Enter');
    await expect(input).toHaveValue('SubwebOtherSans');
    await expect(page.getByTestId('font-options')).toHaveCount(0);

    await page.getByTestId('font-combobox-toggle').click();
    await expect(page.getByTestId('font-options')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('font-options')).toHaveCount(0);
    await expect(page.getByTestId('styles-dialog')).toBeVisible();
    await page.setViewportSize({ width: 960, height: 640 });
    await expectNoHorizontalOverflow(page, '[data-testid="styles-dialog"]');
  });

  test('项目安全与审计弹窗无横向溢出', async ({ page }) => {
    await page.route('**/api/projects/p1/audit**', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ items: [], total: 0, page: 1, pageSize: 50 }),
      }),
    );
    await page.getByRole('button', { name: '文件' }).click();
    await page.getByRole('button', { name: '项目安全与审计…' }).click();
    await expect(page.getByText('访问控制与取证水印')).toBeVisible();
    await page.setViewportSize({ width: 1280, height: 720 });
    await expectNoHorizontalOverflow(page);
  });
});
