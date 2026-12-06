import { afterEach, describe, expect, it, vi } from 'vitest';
import { RemoteBackend } from '../../src/services/remote/remoteBackend';

class FakeXhr {
  static latest: FakeXhr | null = null;

  readonly upload = {
    onprogress: null as ((event: ProgressEvent) => void) | null,
    onload: null as (() => void) | null,
  };
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onabort: (() => void) | null = null;
  withCredentials = false;
  status = 200;
  responseText = JSON.stringify({ state: 'queued', progress: 0, assetId: 'asset-1' });
  readonly headers: Record<string, string> = {};
  body: FormData | null = null;
  url = '';

  constructor() {
    FakeXhr.latest = this;
  }

  open(_method: string, url: string): void {
    this.url = url;
  }

  setRequestHeader(name: string, value: string): void {
    this.headers[name] = value;
  }

  send(body: FormData): void {
    this.body = body;
    queueMicrotask(() => {
      this.upload.onprogress?.({ loaded: 500, total: 1000 } as ProgressEvent);
      this.upload.onload?.();
      this.onload?.();
    });
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe('本地媒体 XHR 上传进度', () => {
  it('报告中间与完成进度，携带 CSRF、档位和原文件', async () => {
    vi.stubGlobal('XMLHttpRequest', FakeXhr);
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            user: {
              id: 'user-1',
              username: 'admin',
              displayName: '管理员',
              isAdmin: true,
              csrfToken: 'csrf-test',
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      ),
    );
    const backend = new RemoteBackend();
    backend.selectProject('project-1');
    const file = new File([new Uint8Array(1000)], 'uncompressed.mov', {
      type: 'video/quicktime',
    });
    const progress: number[] = [];

    const result = await backend.uploadMedia(file, 'profile-1', (event) => {
      progress.push(event.fraction);
    });

    expect(result.assetId).toBe('asset-1');
    expect(progress).toEqual([0.5, 1]);
    const xhr = FakeXhr.latest;
    expect(xhr).not.toBeNull();
    expect(xhr?.url).toBe('/api/projects/project-1/media?profileId=profile-1');
    expect(xhr?.headers['X-CSRF-Token']).toBe('csrf-test');
    expect(xhr?.withCredentials).toBe(true);
    expect(xhr?.body?.get('profileId')).toBe('profile-1');
    expect(xhr?.body?.get('file')).toBe(file);
  });
});
