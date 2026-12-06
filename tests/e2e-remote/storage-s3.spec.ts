import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect } from '@playwright/test';
import { test } from './test';
import { enterCurrentAfterReload } from './gallery';

const username = process.env.SUBWEB_ADMIN_USER ?? 'admin';
const password = process.env.SUBWEB_ADMIN_PASSWORD ?? 'test-pass-123';
const MEDIA = readFileSync(resolve('fixtures/test-media.mp4'));
const S3_ENDPOINT = process.env.TEST_S3_ENDPOINT ?? 'http://127.0.0.1:19000';
const S3_BUCKET = process.env.TEST_S3_BUCKET ?? 'subweb-media';
const S3_ACCESS = process.env.TEST_S3_ACCESS_KEY ?? 'testaccess';
const S3_SECRET = process.env.TEST_S3_SECRET_KEY ?? 'testsecret123';

function assProject(text: string): string {
  return `[Script Info]
ScriptType: v4.00+
PlayResX: 1920
PlayResY: 1080

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,Arial,48,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,0,0,5,0,0,0,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:01.00,0:00:05.00,Default,,0,0,0,,${text}
`;
}

test('S3 direct multipart upload, worker offload and signed browser playback', async ({
  context,
  page,
}) => {
  test.skip(!process.env.SUBWEB_S3_E2E, 'set SUBWEB_S3_E2E=1 with MinIO running');
  test.setTimeout(240_000);
  const suffix = Date.now();
  const projectName = `s3-${suffix}`;

  const login = await context.request.post('/api/auth/login', {
    data: { username, password },
  });
  expect(login.ok()).toBeTruthy();
  const csrf = ((await login.json()) as { user: { csrfToken: string } }).user.csrfToken;
  const headers = { 'X-CSRF-Token': csrf };

  const storage = await context.request.put('/api/admin/storage', {
    headers,
    data: {
      enabled: true,
      endpoint: S3_ENDPOINT,
      region: 'us-east-1',
      bucket: S3_BUCKET,
      pathStyle: true,
      accessKeyId: S3_ACCESS,
      secretAccessKey: S3_SECRET,
      prefix: `e2e-${suffix}/`,
      privateBucket: true,
      cdnBaseUrl: '',
    },
  });
  expect(storage.ok()).toBeTruthy();
  const tested = await context.request.post('/api/admin/storage/test', { headers });
  expect(tested.ok()).toBeTruthy();
  expect(((await tested.json()) as { ok: boolean }).ok).toBeTruthy();

  const preview = await context.request.post('/api/projects/import-preview', {
    headers,
    data: { name: projectName, ass: assProject('S3 direct upload') },
  });
  expect(preview.ok()).toBeTruthy();
  const uploadId = ((await preview.json()) as { uploadId: string }).uploadId;
  const created = await context.request.post('/api/projects', {
    headers,
    data: {
      name: projectName,
      uploadId,
      chineseStyle: 'Default',
      foreignStyle: 'Default',
    },
  });
  expect(created.ok()).toBeTruthy();
  const projectId = ((await created.json()) as { id: string }).id;
  const switched = await context.request.put(`/api/projects/${projectId}/storage`, {
    headers,
    data: { backend: 'object' },
  });
  expect(switched.ok()).toBeTruthy();

  await page.goto('/', { waitUntil: 'networkidle' });
  await page.evaluate((id) => localStorage.setItem('subweb-project-id', id), projectId);
  await page.reload({ waitUntil: 'networkidle' });
  await enterCurrentAfterReload(page);

  await page.getByRole('button', { name: '文件' }).click();
  await page.getByRole('button', { name: '媒体与转码档位…' }).click();
  const dialog = page.getByTestId('media-dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog.getByTestId('project-storage-select')).toHaveValue('object');
  await dialog.getByTestId('media-file-input').setInputFiles({
    name: 'direct.mp4',
    mimeType: 'video/mp4',
    buffer: MEDIA,
  });
  await dialog.getByTestId('direct-upload-button').click();
  await expect(dialog.getByTestId('upload-status')).toBeVisible({ timeout: 15_000 });
  await expect(dialog.getByTestId('upload-status')).toContainText(/完成|100%|排队|转码/, {
    timeout: 60_000,
  });

  let assetId = '';
  for (let attempt = 0; attempt < 180; attempt += 1) {
    const status = await context.request.get(`/api/projects/${projectId}/media`);
    const body = (await status.json()) as {
      state: string;
      assetId?: string;
      storageBackend?: string;
      error?: string;
    };
    if (body.state === 'ready') {
      assetId = body.assetId ?? '';
      expect(body.storageBackend).toBe('object');
      break;
    }
    if (body.state === 'failed') throw new Error(`media failed: ${body.error}`);
    await page.waitForTimeout(500);
  }
  expect(assetId).not.toBe('');
  await dialog.getByRole('button', { name: '关闭', exact: true }).click();

  const result = await page.evaluate(async (asset) => {
    const master = await fetch(`/api/media/${asset}/hls/master.m3u8`, {
      credentials: 'same-origin',
    });
    const masterText = await master.text();
    const variantPath = masterText
      .split('\n')
      .map((line) => line.trim())
      .find((line) => line && !line.startsWith('#'));
    const variant = variantPath ? await fetch(variantPath, { credentials: 'same-origin' }) : null;
    const variantText = variant ? await variant.text() : '';
    const segmentPath = variantText
      .split('\n')
      .map((line) => line.trim())
      .find((line) => line && !line.startsWith('#'));
    const segment = segmentPath ? await fetch(segmentPath) : null;
    const segmentBytes = segment ? (await segment.arrayBuffer()).byteLength : 0;
    const audioInfoResponse = await fetch(`/api/media/${asset}/audio-url?startMs=0&endMs=1000`, {
      credentials: 'same-origin',
    });
    const audioInfo = audioInfoResponse.ok
      ? ((await audioInfoResponse.json()) as {
          url: string;
          startBytes: number;
          endBytes: number;
        })
      : null;
    const audio = audioInfo
      ? await fetch(audioInfo.url, {
          headers: { Range: `bytes=${audioInfo.startBytes}-${audioInfo.endBytes}` },
        })
      : null;
    const audioBytes = audio ? (await audio.arrayBuffer()).byteLength : 0;
    const spectrum = await fetch(`/api/media/${asset}/spectrum/0/0.bin`, {
      credentials: 'same-origin',
    });
    const spectrumBytes = spectrum.ok ? (await spectrum.arrayBuffer()).byteLength : 0;
    const keyframes = await fetch(`/api/media/${asset}/keyframes.json`, {
      credentials: 'same-origin',
    });
    const keyframesText = keyframes.ok ? await keyframes.text() : '';
    return {
      masterOk: master.ok,
      masterText,
      variantOk: variant?.ok ?? false,
      segmentOk: segment?.ok ?? false,
      segmentBytes,
      audioOk: audio?.ok ?? false,
      audioBytes,
      spectrumOk: spectrum.ok,
      spectrumBytes,
      keyframesOk: keyframes.ok,
      keyframesText,
    };
  }, assetId);
  expect(result.masterOk).toBeTruthy();
  expect(result.masterText).toContain(`/api/media/${assetId}/hls/`);
  expect(result.variantOk).toBeTruthy();
  expect(result.segmentOk).toBeTruthy();
  expect(result.segmentBytes).toBeGreaterThan(0);
  expect(result.audioOk).toBeTruthy();
  expect(result.audioBytes).toBeGreaterThan(0);
  expect(result.spectrumOk).toBeTruthy();
  expect(result.spectrumBytes).toBeGreaterThan(0);
  expect(result.keyframesOk).toBeTruthy();
  expect(result.keyframesText.startsWith('[')).toBeTruthy();

  await context.request.delete(`/api/projects/${projectId}`, { headers });
});
