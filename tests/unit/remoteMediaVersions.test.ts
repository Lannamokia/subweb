import { afterEach, describe, expect, it, vi } from 'vitest';
import { RemoteBackend } from '../../src/services/remote/remoteBackend';
import type { MediaStatus, SpectrumManifest } from '../../src/types';

function response(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
    arrayBuffer: async () => new ArrayBuffer(0),
    headers: new Headers({ 'content-type': 'application/json' }),
  } as Response;
}

function media(assetId: string, cacheKey: string): MediaStatus {
  return {
    state: 'ready',
    progress: 1,
    backend: 'cpu',
    durationMs: 4000,
    width: 1280,
    height: 720,
    fps: 25,
    tracks: [],
    assetId,
    profileName: '测试档位',
    qsvLowPower: 'auto',
    qsvLowPowerUsed: false,
    renditions: ['720p'],
    storageBackend: 'local',
    cacheKey,
  };
}

const manifest = (durationMs: number): SpectrumManifest => ({
  durationMs,
  sampleRate: 48000,
  fftSize: 1024,
  hopSize: 64,
  binCount: 512,
  version: 3,
  levels: [64 / 48, 256 / 48, 1024 / 48].map((msPerColumn) => ({
    msPerColumn,
    columns: 1,
    tileColumns: 512,
    tileCount: 1,
  })),
});

describe('RemoteBackend 媒体版本', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  it('切换版本会更新 assetId，并刷新频谱/关键帧缓存', async () => {
    const mediaStatus = media('old-asset', '1');
    const newStatus = media('new-asset', '2');
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/me') {
        return response({
          user: {
            id: 'user-1',
            username: 'admin',
            displayName: '管理员',
            isAdmin: true,
            csrfToken: 'csrf',
          },
        });
      }
      if (url === '/api/projects/p1/media') return response(mediaStatus);
      if (url.includes('/media/old-asset/spectrum/manifest.json')) return response(manifest(111));
      if (url.includes('/media/old-asset/keyframes.json')) return response([1]);
      if (url.includes('/media/versions/new-asset/activate')) return response(newStatus);
      if (url.includes('/media/new-asset/spectrum/manifest.json')) return response(manifest(222));
      if (url.includes('/media/new-asset/keyframes.json')) return response([2, 3]);
      if (url === '/api/projects/p1/media/versions') {
        return response([
          {
            assetId: 'new-asset',
            originalName: 'new.mp4',
            createdAt: 2,
            updatedAt: 2,
            state: 'ready',
            progress: 1,
            durationMs: 4000,
            width: 1280,
            height: 720,
            fps: 25,
            profileName: '测试档位',
            backend: 'cpu',
            storageBackend: 'local',
            active: false,
            renditions: ['720p'],
            cacheKey: '2',
          },
        ]);
      }
      if (url.includes('/media/versions/old-asset') && input instanceof Request) {
        return response({ ok: true });
      }
      return response({ error: { message: `unexpected ${url}` } }, 500);
    });
    vi.stubGlobal('fetch', fetchMock);
    const backend = new RemoteBackend();
    backend.selectProject('p1');

    await backend.refreshMediaStatus();
    expect(backend.getMediaStatus().assetId).toBe('old-asset');
    expect(backend.getSpectrumManifest().durationMs).toBe(111);
    expect(await backend.getKeyframes()).toEqual([1]);

    const activated = await backend.activateMediaVersion('new-asset');
    expect(activated.assetId).toBe('new-asset');
    expect(backend.getMediaStatus().assetId).toBe('new-asset');
    expect(backend.getSpectrumManifest().durationMs).toBe(222);
    expect(await backend.getKeyframes()).toEqual([2, 3]);

    const versions = await backend.listMediaVersions();
    expect(versions).toHaveLength(1);
    expect(versions[0].assetId).toBe('new-asset');
  });

  it('删除版本走真实 DELETE 端点并向上传递后端错误', async () => {
    const calls: { url: string; method: string }[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        calls.push({ url, method });
        if (url === '/api/me') {
          return response({
            user: {
              id: 'user-1',
              username: 'admin',
              displayName: '管理员',
              isAdmin: true,
              csrfToken: 'csrf',
            },
          });
        }
        if (method === 'DELETE') {
          return response({ error: { message: '不能删除当前媒体版本' } }, 409);
        }
        return response({});
      }),
    );
    const backend = new RemoteBackend();
    backend.selectProject('p1');
    await expect(backend.deleteMediaVersion('asset-1')).rejects.toThrow(
      '不能删除当前媒体版本',
    );
    expect(calls.some((call) => call.method === 'DELETE')).toBe(true);
  });
});
