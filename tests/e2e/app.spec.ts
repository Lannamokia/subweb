import { expect, test } from '@playwright/test';

interface E2EStoreApi {
  getState(): {
    lines: Array<{ id: string; startMs: number; endMs: number; text: string }>;
    media?: { durationMs: number; fps: number };
    videoTimeMs: number;
    keyframes: number[];
    selection: { ids: string[]; activeId: string | null };
    revision: number;
    undoStack: unknown[];
  };
  setState(partial: Record<string, unknown>): void;
}

type WindowWithStore = Window & { __subwebEditorStore: E2EStoreApi };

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

  test('播放进度条：拖动 seek，编辑者标记确定可见且带提示', async ({ page }) => {
    const setup = await page.evaluate(() => {
      const api = (window as unknown as WindowWithStore).__subwebEditorStore;
      const s = api.getState();
      const lines = s.lines;
      const duration = s.media?.durationMs ?? 0;
      api.setState({
        videoTimeMs: 0,
        presence: [
          {
            id: 'e2e-self',
            name: '我',
            color: '#22c55e',
            isSelf: true,
            editingLineId: lines[0].id,
            lastActiveAt: Date.now(),
          },
          {
            id: 'e2e-peer',
            name: '小林',
            color: '#3b82f6',
            isSelf: false,
            editingLineId: lines[1].id,
            lastActiveAt: Date.now(),
          },
        ],
      });
      return {
        duration,
        firstStart: lines[0].startMs,
        secondStart: lines[1].startMs,
        activeId: s.selection.activeId,
      };
    });
    expect(setup.duration).toBeGreaterThan(0);

    const order = await page.evaluate(() => {
      const video = document.querySelector('.video-canvas-wrap')?.getBoundingClientRect();
      const progress = document.querySelector('.playback-progress')?.getBoundingClientRect();
      const transport = document.querySelector('.transport')?.getBoundingClientRect();
      return Boolean(
        video &&
          progress &&
          transport &&
          progress.top >= video.bottom - 1 &&
          transport.top >= progress.bottom - 1,
      );
    });
    expect(order).toBe(true);

    const markers = page.getByTestId('playback-presence-marker');
    await expect(markers).toHaveCount(2);
    await expect(markers.nth(0)).toHaveAttribute('aria-label', /我（你） 正在编辑第 1 行/);
    await expect(markers.nth(1)).toHaveAttribute('aria-label', /小林 正在编辑第 2 行/);
    const markerInfo = await markers.evaluateAll((nodes) =>
      nodes.map((node) => ({
        left: (node as HTMLElement).style.left,
        title: node.getAttribute('title'),
      })),
    );
    expect(markerInfo.every((marker) => !!marker.title)).toBe(true);
    expect(markerInfo[0].left).not.toBe(markerInfo[1].left);

    const track = page.getByRole('slider', { name: '媒体播放进度' });
    const box = await track.boundingBox();
    expect(box).not.toBeNull();
    await page.mouse.move(box!.x + box!.width * 0.2, box!.y + box!.height / 2);
    await page.mouse.down();
    await page.mouse.move(box!.x + box!.width * 0.75, box!.y + box!.height / 2, { steps: 5 });
    await page.mouse.up();

    const result = await page.evaluate(() => {
      const s = (window as unknown as WindowWithStore).__subwebEditorStore.getState();
      return { time: s.videoTimeMs, activeId: s.selection.activeId };
    });
    expect(result.time).toBeGreaterThan(setup.duration * 0.7);
    expect(result.time).toBeLessThanOrEqual(setup.duration);
    expect(result.activeId).toBe(setup.activeId);
  });

  test('播放进度条：方向键逐帧、Shift 跳关键帧', async ({ page }) => {
    const setup = await page.evaluate(() => {
      const api = (window as unknown as WindowWithStore).__subwebEditorStore;
      const s = api.getState();
      if (!s.media) throw new Error('mock media missing');
      const duration = s.media.durationMs;
      api.setState({
        videoTimeMs: 2500,
        keyframes: [1000, 3000, 6000],
        media: { ...s.media, fps: 25 },
      });
      return { duration };
    });
    expect(setup.duration).toBeGreaterThan(6000);

    const slider = page.getByRole('slider', { name: '媒体播放进度' });
    await expect(slider).toHaveAttribute('aria-valuenow', '2500');
    await slider.focus();
    const readTime = () =>
      page.evaluate(
        () => (window as unknown as WindowWithStore).__subwebEditorStore.getState().videoTimeMs,
      );
    const expectTime = async (expected: number) => {
      await expect.poll(readTime).toBe(expected);
      // 再等一帧，确认不会因冒泡/全局命令发生第二次 seek。
      await page.waitForTimeout(30);
      expect(await readTime()).toBe(expected);
    };

    await page.keyboard.press('ArrowRight');
    await expectTime(2540);
    await page.keyboard.press('ArrowLeft');
    await expectTime(2500);

    await page.keyboard.down('Shift');
    await page.keyboard.press('ArrowRight');
    await page.keyboard.up('Shift');
    await expectTime(3000);
    await page.keyboard.down('Shift');
    await page.keyboard.press('ArrowLeft');
    await page.keyboard.up('Shift');
    await expectTime(1000);

    await page.keyboard.press('Home');
    await expectTime(0);
    await page.keyboard.press('End');
    await expectTime(setup.duration);
  });

  test('自动化竖排文字：菜单、弹窗、warnings 与完成后选择生成行', async ({ page }) => {
    await page.getByTestId('grid-row-0').click();
    await page.getByRole('button', { name: '自动化', exact: true }).click();
    await page.getByRole('button', { name: '竖排文字…' }).click();
    const dialog = page.getByTestId('vertical-text-dialog');
    await expect(dialog).toBeVisible();
    await expect(page.getByTestId('vertical-submit')).toBeEnabled();
    await expect(page.getByTestId('vertical-spacing')).toHaveValue('0');
    await expect(
      page.getByTestId('vertical-preview-frame').locator('canvas'),
    ).toBeVisible({ timeout: 15000 });
    await expect(page.getByTestId('vertical-video-note')).toContainText('mock 演示模式');
    await expect(page.getByTestId('vertical-block-center')).toContainText(/X [\d.]+/, {
      timeout: 10000,
    });
    const beforeState = await page.evaluate(() => {
      const s = (window as unknown as WindowWithStore).__subwebEditorStore.getState();
      return { lines: s.lines.length, revision: s.revision, undo: s.undoStack.length };
    });

    await page.getByTestId('vertical-alignment-7').click();
    await page.getByTestId('vertical-center-x').fill('1500.5');
    await page.getByTestId('vertical-center-y').fill('300.25');
    await expect(page.getByTestId('vertical-block-center')).toContainText(
      'X 1500.5 / Y 300.3',
      { timeout: 10000 },
    );
    await page.getByTestId('vertical-spacing').fill('-0.25');
    await expect(page.getByTestId('vertical-block-center')).toContainText(
      'X 1500.5 / Y 300.3',
      { timeout: 10000 },
    );
    const previewState = await page.evaluate(() => {
      const s = (window as unknown as WindowWithStore).__subwebEditorStore.getState();
      return { lines: s.lines.length, revision: s.revision, undo: s.undoStack.length };
    });
    expect(previewState).toEqual(beforeState);

    const handle = page.getByTestId('vertical-position-handle');
    const handleBox = await handle.boundingBox();
    const frameBox = await page.getByTestId('vertical-preview-frame').boundingBox();
    expect(handleBox).not.toBeNull();
    expect(frameBox).not.toBeNull();
    const xBeforeDrag = await page.getByTestId('vertical-center-x').inputValue();
    await page.mouse.move(handleBox!.x + handleBox!.width / 2, handleBox!.y + handleBox!.height / 2);
    await page.mouse.down();
    await page.mouse.move(
      handleBox!.x + handleBox!.width / 2 + frameBox!.width * 0.05,
      handleBox!.y + handleBox!.height / 2 + frameBox!.height * 0.05,
      { steps: 4 },
    );
    await page.mouse.up();
    await expect(page.getByTestId('vertical-center-x')).not.toHaveValue(xBeforeDrag);
    const afterDragState = await page.evaluate(() => {
      const s = (window as unknown as WindowWithStore).__subwebEditorStore.getState();
      return { lines: s.lines.length, revision: s.revision, undo: s.undoStack.length };
    });
    expect(afterDragState).toEqual(beforeState);

    const before = beforeState.lines;
    await page.getByTestId('vertical-submit').click();
    await expect(page.getByTestId('vertical-summary')).toBeVisible({ timeout: 10000 });
    await expect(page.getByTestId('vertical-warnings')).toContainText('mock 演示模式');
    const after = await page.evaluate(() => {
      const s = (window as unknown as WindowWithStore).__subwebEditorStore.getState();
      return {
        lines: s.lines.length,
        selected: s.selection.ids.length,
        activeText:
          s.lines.find((line) => line.id === s.selection.activeId)?.text ?? '',
      };
    });
    expect(after.lines).toBeGreaterThan(before);
    expect(after.selected).toBeGreaterThan(0);
    expect(after.activeText).toContain('\\an5');
    await page.getByTestId('vertical-done').click();
    await expect(dialog).toBeHidden();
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
