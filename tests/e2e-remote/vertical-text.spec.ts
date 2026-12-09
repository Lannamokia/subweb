import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, type Page } from '@playwright/test';
import { test } from './test';

const username = process.env.SUBWEB_ADMIN_USER ?? 'admin';
const password = process.env.SUBWEB_ADMIN_PASSWORD ?? 'test-pass-123';

const ASS = `[Script Info]
ScriptType: v4.00+
PlayResX: 1920
PlayResY: 1080
WrapStyle: 2
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: VT,DejaVu Sans,64,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,1,1,1,1,100,100,4,0,1,2,0,2,100,200,60,1
Style: CJK,Noto Sans SC,64,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,2,0,2,100,200,60,1
Style: AR,Noto Sans Arabic,64,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,2,0,5,10,10,10,1
Style: EMO,Noto Emoji,64,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,2,0,5,10,10,10,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:00.00,0:00:00.90,VT,Alice,1,2,3,,A{\\fnNoto Sans SC}你
Dialogue: 0,0:00:00.90,0:00:01.20,VT,Keep,0,0,0,,KEEP
Dialogue: 0,0:00:01.20,0:00:02.10,AR,Bob,4,5,6,,عربي
Dialogue: 0,0:00:02.10,0:00:03.00,EMO,Emoji,0,0,0,,👨‍👩‍👧‍👦
Dialogue: 0,0:00:03.00,0:00:03.30,VT,Keep2,0,0,0,,KEEP2
Dialogue: 0,0:00:03.30,0:00:04.00,CJK,Rot,0,0,0,,{\\frx5\\fry6}你好
`;

const FONTS = [
  'DejaVuSans.ttf',
  'DejaVuSans-Bold.ttf',
  'NotoSansSC-subset.ttf',
  'NotoSansArabic-Regular.ttf',
  'NotoEmoji.ttf',
];

interface StoreState {
  lines: Array<{ id: string; text: string }>;
  selection: { ids: string[]; activeId: string | null };
  revision: number;
}

async function storeState(page: Page): Promise<StoreState> {
  return page.evaluate(() => {
    const state = (
      window as unknown as {
        __subwebEditorStore: { getState: () => StoreState };
      }
    ).__subwebEditorStore.getState();
    return {
      lines: state.lines.map((line) => ({ id: line.id, text: line.text })),
      selection: state.selection,
      revision: state.revision,
    };
  });
}

async function openProject(page: Page, projectName: string): Promise<void> {
  await page.goto('/');
  const item = page.locator('.project-item').filter({ hasText: projectName });
  await item.waitFor({ state: 'visible', timeout: 30_000 });
  await item.click();
  await expect(page.getByTestId('grid-row-0')).toBeVisible({ timeout: 30_000 });
}

async function serverState(
  request: import('@playwright/test').APIRequestContext,
  projectId: string,
): Promise<{ revision: number; lines: Array<{ id: string; text: string }> }> {
  const response = await request.get(`/api/projects/${projectId}`);
  expect(response.ok()).toBeTruthy();
  return (await response.json()) as { revision: number; lines: Array<{ id: string; text: string }> };
}

async function operationCount(
  request: import('@playwright/test').APIRequestContext,
  projectId: string,
): Promise<number> {
  const response = await request.get(`/api/projects/${projectId}/operations?after=0`);
  expect(response.ok()).toBeTruthy();
  return ((await response.json()) as unknown[]).length;
}

function generatedSpan(lines: Array<{ text: string }>): number {
  const ys = lines.map((line) => firstPos(line.text).y);
  return Math.max(...ys) - Math.min(...ys);
}

function firstPos(text: string): { x: number; y: number } {
  const pos = /\\pos\(\s*([-\d.]+)\s*,\s*([-\d.]+)\s*\)/.exec(text);
  if (pos) return { x: Number(pos[1]), y: Number(pos[2]) };
  const move = /\\move\(\s*([-\d.]+)\s*,\s*([-\d.]+)/.exec(text);
  if (!move) throw new Error(`no position in ${text}`);
  return { x: Number(move[1]), y: Number(move[2]) };
}

test('竖排文字：真实后端原子转换、双端 WS 同步、一次撤销与 ASS 渲染', async ({
  browser,
  context,
  page,
}) => {
  test.setTimeout(360_000);
  const suffix = Date.now();
  const projectName = `vertical-${suffix}`;

  const login = await context.request.post('/api/auth/login', { data: { username, password } });
  expect(login.ok()).toBeTruthy();
  const csrf = ((await login.json()) as { user: { csrfToken: string } }).user.csrfToken;
  const headers = { 'X-CSRF-Token': csrf };

  const preview = await context.request.post('/api/projects/import-preview', {
    headers,
    data: { name: projectName, ass: ASS },
  });
  expect(preview.ok()).toBeTruthy();
  const uploadId = ((await preview.json()) as { uploadId: string }).uploadId;
  const created = await context.request.post('/api/projects', {
    headers,
    data: { name: projectName, uploadId, chineseStyle: 'CJK', foreignStyle: 'VT' },
  });
  expect(created.ok()).toBeTruthy();
  const projectId = ((await created.json()) as { id: string }).id;

  for (const font of FONTS) {
    const response = await context.request.post(`/api/projects/${projectId}/fonts`, {
      headers,
      multipart: {
        file: {
          name: font,
          mimeType: 'font/ttf',
          buffer: readFileSync(resolve('fixtures/fonts/vertical', font)),
        },
      },
    });
    expect(response.ok(), `${font}: ${await response.text()}`).toBeTruthy();
  }

  const mediaResponse = await context.request.post(`/api/projects/${projectId}/media`, {
    headers,
    multipart: {
      file: {
        name: 'test-media.mp4',
        mimeType: 'video/mp4',
        buffer: readFileSync(resolve('fixtures/test-media.mp4')),
      },
    },
  });
  expect(mediaResponse.ok(), await mediaResponse.text()).toBeTruthy();
  let mediaReady = false;
  for (let attempt = 0; attempt < 180; attempt += 1) {
    const status = await context.request.get(`/api/projects/${projectId}/media`);
    expect(status.ok()).toBeTruthy();
    const body = (await status.json()) as {
      state: string;
      width?: number;
      height?: number;
      durationMs?: number;
      error?: string;
    };
    if (body.state === 'ready') {
      expect(body.width).toBe(640);
      expect(body.height).toBe(360);
      expect(body.durationMs ?? 0).toBeGreaterThan(3000);
      mediaReady = true;
      break;
    }
    if (body.state === 'failed') throw new Error(`media failed: ${body.error ?? ''}`);
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 1000));
  }
  expect(mediaReady).toBe(true);

  await openProject(page, projectName);
  const h264Mse = await page.evaluate(
    () =>
      typeof MediaSource !== 'undefined' &&
      MediaSource.isTypeSupported('video/mp4; codecs="avc1.42E01E"'),
  );
  expect(
    h264Mse,
    '远程竖排 E2E 需要支持 H.264 MSE 的 Chrome；设置 SUBWEB_CHROME_EXECUTABLE 指向 Chrome',
  ).toBe(true);
  const before = await storeState(page);
  expect(before.lines).toHaveLength(6);

  const secondContext = await browser.newContext({ storageState: await context.storageState() });
  try {
    const secondPage = await secondContext.newPage();
    await openProject(secondPage, projectName);
    await expect.poll(async () => (await storeState(secondPage)).lines.length).toBe(6);

    const revisionBeforePreview = (await serverState(context.request, projectId)).revision;
    const operationsBeforePreview = await operationCount(context.request, projectId);

    await page.getByTestId('grid-row-0').click();
    await page.getByTestId('grid-row-2').click({ modifiers: ['Control'] });
    await page.getByTestId('grid-row-3').click({ modifiers: ['Control'] });
    await page.getByTestId('grid-row-5').click({ modifiers: ['Control'] });
    await expect(page.getByText(/选中 4 行/)).toBeVisible();

    await page.getByRole('button', { name: '自动化', exact: true }).click();
    await page.getByRole('button', { name: '竖排文字…' }).click();
    const dialog = page.getByTestId('vertical-text-dialog');
    await expect(dialog).toBeVisible();
    await expect(
      page.getByTestId('vertical-preview-frame').locator('canvas'),
    ).toBeVisible({ timeout: 30_000 });
    const video = page.getByTestId('vertical-preview-video');
    await expect(video).toBeVisible({ timeout: 30_000 });
    await expect
      .poll(async () => video.evaluate((element) => (element as HTMLVideoElement).readyState), {
        timeout: 60_000,
      })
      .toBeGreaterThanOrEqual(2);
    const videoState = await video.evaluate((element) => {
      const node = element as HTMLVideoElement;
      return {
        width: node.videoWidth,
        height: node.videoHeight,
        paused: node.paused,
        muted: node.muted,
      };
    });
    expect(videoState).toEqual({ width: 640, height: 360, paused: true, muted: true });

    const previewLine = page.getByTestId('vertical-preview-line');
    await previewLine.selectOption(before.lines[0].id);
    await expect
      .poll(async () => Number(await video.evaluate((element) => (element as HTMLVideoElement).currentTime)), {
        timeout: 30_000,
      })
      .toBeGreaterThanOrEqual(0);
    await expect
      .poll(async () => Number(await video.evaluate((element) => (element as HTMLVideoElement).currentTime)), {
        timeout: 30_000,
      })
      .toBeLessThan(1);
    await previewLine.selectOption(before.lines[5].id);
    await expect
      .poll(async () => Number(await video.evaluate((element) => (element as HTMLVideoElement).currentTime)), {
        timeout: 30_000,
      })
      .toBeGreaterThan(3);
    await page.getByTestId('vertical-preview-time').evaluate((element) => {
      const input = element as HTMLInputElement;
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )?.set;
      setter?.call(input, '3500');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await expect
      .poll(async () => Number(await video.evaluate((element) => (element as HTMLVideoElement).currentTime)), {
        timeout: 15_000,
      })
      .toBeGreaterThan(3.4);
    await page.getByTestId('vertical-jump-line').click();
    await expect
      .poll(async () => Number(await video.evaluate((element) => (element as HTMLVideoElement).currentTime)), {
        timeout: 15_000,
      })
      .toBeGreaterThan(3.2);

    const firstCenter = page.getByTestId('vertical-block-center');
    await expect(firstCenter).toContainText(/X [\d.]+/, { timeout: 30_000 });
    const defaultCenterText = (await firstCenter.textContent()) ?? '';
    const defaultMatch = /X ([\d.]+) \/ Y ([\d.]+)/.exec(defaultCenterText);
    expect(defaultMatch).toBeTruthy();
    // Regression: a bottom-centre source line at 1920x1080 must not place the
    // first glyph below the PlayRes height.
    expect(Number(defaultMatch![2])).toBeLessThan(1080);
    expect(Number(defaultMatch![2])).toBeGreaterThan(0);

    await page.getByTestId('vertical-alignment-7').click();
    await page.getByTestId('vertical-center-x').fill('1500.5');
    await page.getByTestId('vertical-center-y').fill('300.25');
    await expect(firstCenter).toContainText('X 1500.5 / Y 300.3', { timeout: 30_000 });

    const previewServer = await serverState(context.request, projectId);
    expect(previewServer.revision).toBe(revisionBeforePreview);
    expect(previewServer.lines.map((line) => line.id)).toEqual(
      before.lines.map((line) => line.id),
    );
    expect(await operationCount(context.request, projectId)).toBe(operationsBeforePreview);
    const previewStore = await storeState(page);
    expect(previewStore.revision).toBe(before.revision);
    expect(previewStore.lines.map((line) => line.id)).toEqual(
      before.lines.map((line) => line.id),
    );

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
    const draggedCenter = /X ([\d.]+) \/ Y ([\d.]+)/.exec(
      (await firstCenter.textContent()) ?? '',
    );
    const finalX = Number(await page.getByTestId('vertical-center-x').inputValue());
    const finalY = Number(await page.getByTestId('vertical-center-y').inputValue());
    expect(draggedCenter).toBeTruthy();
    expect(Number(draggedCenter![1])).toBeCloseTo(finalX, 1);
    expect(Number(draggedCenter![2])).toBeCloseTo(finalY, 1);

    const afterDragServer = await serverState(context.request, projectId);
    expect(afterDragServer.revision).toBe(revisionBeforePreview);
    expect(afterDragServer.lines.map((line) => line.id)).toEqual(
      before.lines.map((line) => line.id),
    );
    expect(await operationCount(context.request, projectId)).toBe(operationsBeforePreview);

    // Default spacing is 0; negative spacing is accepted by the real backend
    // and visibly compresses the generated line pitch while keeping blockCenter.
    await expect(page.getByTestId('vertical-spacing')).toHaveValue('0');
    const activeSourceId = before.lines[5].id;
    const previewAtSpacing = async (spacing: number) => {
      const response = await context.request.post(
        `/api/projects/${projectId}/vertical-text/preview`,
        {
          headers,
          data: {
            lineIds: [activeSourceId],
            spacingRatio: spacing,
            mode: 'auto',
            allowMissingGlyphs: false,
            centerX: finalX,
            centerY: finalY,
          },
        },
      );
      expect(response.ok(), await response.text()).toBeTruthy();
      return (await response.json()) as {
        blockCenters: Record<string, { x: number; y: number }>;
        generatedBySource: Record<string, Array<{ text: string }>>;
      };
    };
    const zeroSpacing = await previewAtSpacing(0);
    const negativeSpacing = await previewAtSpacing(-0.25);
    const zeroSpan = generatedSpan(zeroSpacing.generatedBySource[activeSourceId]);
    const negativeSpan = generatedSpan(negativeSpacing.generatedBySource[activeSourceId]);
    expect(zeroSpan).toBeGreaterThan(0);
    expect(negativeSpan).toBeGreaterThan(0);
    expect(negativeSpan).toBeLessThan(zeroSpan);
    expect(negativeSpacing.blockCenters[activeSourceId].x).toBeCloseTo(finalX, 1);
    expect(negativeSpacing.blockCenters[activeSourceId].y).toBeCloseTo(finalY, 1);

    await page.getByTestId('vertical-spacing').fill('-0.25');
    await expect(firstCenter).toContainText(
      `X ${finalX.toFixed(1)} / Y ${finalY.toFixed(1)}`,
      { timeout: 15_000 },
    );

    const applyResponsePromise = page.waitForResponse(
      (response) =>
        response.request().method() === 'POST' &&
        response.url().endsWith('/vertical-text'),
    );
    await page.getByTestId('vertical-submit').click();
    const applyPayload = (await (await applyResponsePromise).json()) as {
      blockCenters: Record<string, { x: number; y: number }>;
      generatedBySource: Record<string, Array<{ text: string }>>;
    };
    await expect(page.getByTestId('vertical-summary')).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId('vertical-summary')).toContainText(/已生成 \d+ 行/);
    await expect(page.getByTestId('vertical-warnings')).toContainText('已转为矢量以保持字形');
    await expect(page.getByTestId('vertical-warnings')).toContainText('\\frx/\\fry');

    const converted = await storeState(page);
    expect(converted.lines.length).toBeGreaterThan(before.lines.length);
    expect(converted.lines.some((line) => line.id === before.lines[0].id)).toBe(false);
    expect(converted.selection.ids.length).toBeGreaterThan(0);
    const serverAfter = await serverState(context.request, projectId);
    expect(serverAfter.lines.length).toBe(converted.lines.length);
    expect(serverAfter.revision).toBe(converted.revision);
    const appliedBlock = applyPayload.blockCenters[activeSourceId];
    expect(appliedBlock.x).toBeCloseTo(finalX, 1);
    expect(appliedBlock.y).toBeCloseTo(finalY, 1);
    expect(appliedBlock.y).toBeLessThan(1080);
    const activeGenerated = applyPayload.generatedBySource[activeSourceId];
    const positions = activeGenerated.map((line) => firstPos(line.text));
    const blockX =
      (Math.min(...positions.map((position) => position.x)) +
        Math.max(...positions.map((position) => position.x))) /
      2;
    const blockY =
      (Math.min(...positions.map((position) => position.y)) +
        Math.max(...positions.map((position) => position.y))) /
      2;
    expect(blockX).toBeCloseTo(appliedBlock.x, 1);
    expect(blockY).toBeCloseTo(appliedBlock.y, 1);
    expect(generatedSpan(activeGenerated)).toBeCloseTo(negativeSpan, 1);
    await expect
      .poll(async () => (await storeState(secondPage)).lines.length, { timeout: 15_000 })
      .toBe(converted.lines.length);

    const exported = await context.request.get(`/api/projects/${projectId}/export.ass`);
    expect(exported.ok()).toBeTruthy();
    const ass = await exported.text();
    expect(ass).toContain('\\an5');
    expect(ass).toContain('KEEP2');

    const work = mkdtempSync(join(tmpdir(), 'subweb-vertical-'));
    try {
      const assPath = join(work, 'vertical.ass');
      const pngPath = join(work, 'vertical.png');
      writeFileSync(assPath, ass);
      execFileSync(
        process.env.FFMPEG ?? 'ffmpeg',
        [
          '-hide_banner',
          '-loglevel',
          'error',
          '-f',
          'lavfi',
          '-i',
          'color=c=black:s=1920x1080:d=1',
          '-vf',
          `ass=filename=${assPath}:fontsdir=${resolve('fixtures/fonts/vertical')}`,
          '-frames:v',
          '1',
          '-y',
          pngPath,
        ],
        { stdio: 'pipe' },
      );
      expect(existsSync(pngPath)).toBe(true);
      expect(statSync(pngPath).size).toBeGreaterThan(2000);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }

    await page.getByTestId('vertical-done').click();
    await page.getByTestId('grid-row-0').click();
    await page.keyboard.press('Control+z');
    await expect
      .poll(async () => (await storeState(page)).lines.length, { timeout: 15_000 })
      .toBe(before.lines.length);

    await expect
      .poll(async () => (await storeState(secondPage)).lines.length, { timeout: 15_000 })
      .toBe(before.lines.length);
    const restored = await storeState(secondPage);
    expect(restored.lines.map((line) => line.id)).toEqual(before.lines.map((line) => line.id));
    expect(restored.lines[0].text).toContain('A');
    expect(restored.lines[0].text).toContain('你');
  } finally {
    await secondContext.close();
  }
});
