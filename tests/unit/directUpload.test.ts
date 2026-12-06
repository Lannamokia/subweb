/**
 * 浏览器直传状态机（假签名器/假 fetch）与对象存储设置校验。
 */
import { describe, expect, it, vi } from 'vitest';
import {
  createMockFetch,
  createMockSigner,
  DirectMultipartUploader,
  type CompletedPart,
  type UploadSigner,
  type UploadState,
} from '../../src/services/directUpload';
import {
  getMockStorageSettings,
  saveMockStorageSettings,
  validateStorageSettings,
  type ObjectStorageSettingsInput,
} from '../../src/services/storage';

function makeFile(size: number): File {
  return new File([new Uint8Array(size)], 'video.mp4', { type: 'video/mp4' });
}

interface FakeSignerOptions {
  partSize?: number;
  failParts?: number[]; // 这些分片前 N 次 PUT 失败由 fetch 控制，这里记录调用
}

function fakeSigner(options: FakeSignerOptions = {}) {
  const calls = { initiate: 0, sign: 0, complete: 0, abort: 0 };
  const completedParts: CompletedPart[][] = [];
  const signer: UploadSigner = {
    async initiate() {
      calls.initiate += 1;
      return { uploadId: 'up-1', key: 'k/video.mp4', partSize: options.partSize ?? 100 };
    },
    async signParts(_id, partNumbers) {
      calls.sign += 1;
      return partNumbers.map((partNumber) => ({
        partNumber,
        url: `https://signed.example/part/${partNumber}`,
        expiresAt: Date.now() + 60_000,
      }));
    },
    async complete(_id, parts) {
      calls.complete += 1;
      completedParts.push(parts);
    },
    async abort() {
      calls.abort += 1;
    },
  };
  return { signer, calls, completedParts };
}

function putFetch(behavior: (url: string, call: number) => Response | Promise<Response>) {
  let count = 0;
  let concurrent = 0;
  let maxConcurrent = 0;
  const fetchImpl = (async (url: unknown, init?: RequestInit) => {
    count += 1;
    concurrent += 1;
    maxConcurrent = Math.max(maxConcurrent, concurrent);
    try {
      if (init?.signal?.aborted) throw new DOMException('aborted', 'AbortError');
      return await behavior(String(url), count);
    } finally {
      concurrent -= 1;
    }
  }) as typeof fetch;
  return { fetchImpl, stats: () => ({ count, maxConcurrent }) };
}

const okResponse = () => new Response(null, { status: 200, headers: { ETag: '"e"' } });

describe('浏览器分片直传状态机', () => {
  it('完整成功路径：initiate → 受限并发 PUT → 按序 complete', async () => {
    const { signer, calls, completedParts } = fakeSigner({ partSize: 100 });
    const { fetchImpl, stats } = putFetch(async () => {
      await new Promise((r) => setTimeout(r, 10));
      return okResponse();
    });
    const states: UploadState[] = [];
    const uploader = new DirectMultipartUploader(signer, {
      concurrency: 2,
      fetchImpl,
      onChange: (state) => states.push(state),
    });
    await uploader.start(makeFile(350)); // 4 片
    const final = uploader.getState();
    expect(final.phase).toBe('done');
    expect(final.progress).toBe(1);
    expect(final.partsTotal).toBe(4);
    expect(final.partsDone).toBe(4);
    expect(calls.initiate).toBe(1);
    expect(calls.complete).toBe(1);
    expect(calls.abort).toBe(0);
    // 并发不超过上限
    expect(stats().maxConcurrent).toBeLessThanOrEqual(2);
    // complete 携带按 partNumber 排序的 ETag
    expect(completedParts[0].map((p) => p.partNumber)).toEqual([1, 2, 3, 4]);
    expect(completedParts[0].every((p) => p.etag)).toBe(true);
    // 状态机顺序：initiating → uploading → completing → done
    const phases = states.map((s) => s.phase);
    expect(phases[0]).toBe('initiating');
    expect(phases).toContain('uploading');
    expect(phases[phases.length - 1]).toBe('done');
  });

  it('分片失败会重试，超过上限进入 failed 并 abort', async () => {
    const { signer, calls } = fakeSigner({ partSize: 100 });
    const { fetchImpl } = putFetch((url) => {
      if (url.endsWith('/2')) return new Response(null, { status: 500 });
      return okResponse();
    });
    const uploader = new DirectMultipartUploader(signer, {
      concurrency: 2,
      maxRetries: 1,
      fetchImpl,
    });
    await expect(uploader.start(makeFile(250))).rejects.toThrow(/分片 2/);
    expect(uploader.getState().phase).toBe('failed');
    expect(uploader.getState().error).toContain('分片 2');
    expect(calls.abort).toBe(1); // 失败时尽力 abort，避免残留分片
    expect(calls.complete).toBe(0);
  });

  it('缺少 ETag 响应头视为失败（提示 CORS ExposeHeaders）', async () => {
    const { signer } = fakeSigner({ partSize: 100 });
    const { fetchImpl } = putFetch(() => new Response(null, { status: 200 }));
    const uploader = new DirectMultipartUploader(signer, { maxRetries: 0, fetchImpl });
    await expect(uploader.start(makeFile(50))).rejects.toThrow(/ETag/);
  });

  it('取消：中断在途请求、调用 abort、状态为 aborted 且不算成功', async () => {
    const { signer, calls } = fakeSigner({ partSize: 100 });
    const { fetchImpl } = putFetch(async () => {
      await new Promise((r) => setTimeout(r, 200));
      return okResponse();
    });
    const uploader = new DirectMultipartUploader(signer, { concurrency: 2, fetchImpl });
    const run = uploader.start(makeFile(500));
    await new Promise((r) => setTimeout(r, 60)); // 进入 uploading
    await uploader.cancel();
    await run.catch(() => {});
    const final = uploader.getState();
    expect(final.phase).toBe('aborted');
    expect(final.phase).not.toBe('done'); // 未完成绝不标记成功
    expect(calls.abort).toBe(1);
    expect(calls.complete).toBe(0);
  });

  it('重试成功：第一次失败第二次成功则整体完成并记录重试次数', async () => {
    const { signer, calls } = fakeSigner({ partSize: 100 });
    const attempts = new Map<string, number>();
    const { fetchImpl } = putFetch((url) => {
      const n = (attempts.get(url) ?? 0) + 1;
      attempts.set(url, n);
      if (url.endsWith('/1') && n === 1) return new Response(null, { status: 503 });
      return okResponse();
    });
    const uploader = new DirectMultipartUploader(signer, { concurrency: 1, maxRetries: 2, fetchImpl });
    await uploader.start(makeFile(200));
    expect(uploader.getState().phase).toBe('done');
    expect(uploader.getState().retries).toBe(1);
    expect(calls.complete).toBe(1);
  });

  it('mock 演示签名器可跑通完整状态机（不连接真实 S3）', async () => {
    const uploader = new DirectMultipartUploader(createMockSigner(), {
      fetchImpl: createMockFetch(),
      concurrency: 3,
    });
    await uploader.start(makeFile(5 * 1024 * 1024));
    expect(uploader.getState().phase).toBe('done');
    expect(uploader.getState().partsTotal).toBe(3);
  });
});

describe('对象存储设置校验', () => {
  const base: ObjectStorageSettingsInput = {
    enabled: true,
    endpoint: 'https://s3.example.com',
    region: 'us-east-1',
    bucket: 'subweb-media',
    pathStyle: true,
    accessKeyId: 'AKID',
    prefix: 'subweb/',
    privateBucket: true,
    cdnBaseUrl: '',
  };

  it('合法配置通过', () => {
    expect(validateStorageSettings(base).ok).toBe(true);
  });

  it('缺 endpoint/bucket/accessKey 报错', () => {
    const result = validateStorageSettings({ ...base, endpoint: '', bucket: '', accessKeyId: '' });
    expect(result.ok).toBe(false);
    expect(result.errors.length).toBeGreaterThanOrEqual(3);
  });

  it('HTTP endpoint 给出混合内容警告', () => {
    const result = validateStorageSettings({ ...base, endpoint: 'http://minio.local:9000' });
    expect(result.ok).toBe(true);
    expect(result.warnings.join()).toContain('混合内容');
  });

  it('非法 URL 与非法前缀报错', () => {
    expect(validateStorageSettings({ ...base, endpoint: 'not-a-url' }).ok).toBe(false);
    expect(validateStorageSettings({ ...base, prefix: 'a b/' }).ok).toBe(false);
  });

  it('mock 设置往返保存且 secret 只记录已设置标记', () => {
    const saved = saveMockStorageSettings({ ...base, secretAccessKey: 'topsecret' });
    expect(saved.secretSet).toBe(true);
    expect(JSON.stringify(saved)).not.toContain('topsecret');
    const loaded = getMockStorageSettings();
    expect(loaded.bucket).toBe('subweb-media');
    expect(vi.isMockFunction(loaded)).toBe(false);
  });
});
