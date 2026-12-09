import { afterEach, describe, expect, it, vi } from 'vitest';
import { RemoteBackend } from '../../src/services/remote/remoteBackend';

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function bytes(body: Uint8Array, status = 200): Response {
  return new Response(body, {
    status,
    headers: { 'Content-Type': 'application/octet-stream' },
  });
}

const media = {
  state: 'ready',
  progress: 1,
  backend: 'cpu',
  durationMs: 4000,
  width: 640,
  height: 360,
  fps: 25,
  tracks: [],
  assetId: 'asset-1',
  profileName: 'test',
  qsvLowPower: 'auto',
  qsvLowPowerUsed: false,
  renditions: ['360p'],
  storageBackend: 'object',
  cacheKey: '1',
};

describe('RemoteBackend 定位音频格式', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  it('audio-url 元数据按 s16le 双声道解析', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      void init;
      const url = String(input);
      if (url === '/api/me') {
        return json({
          user: {
            id: 'u1',
            username: 'admin',
            displayName: '管理员',
            isAdmin: true,
            csrfToken: 'csrf',
          },
        });
      }
      if (url === '/api/projects') {
        return json([{ id: 'p1', name: 'project', role: 'owner' }]);
      }
      if (url === '/api/projects/p1') {
        return json({ revision: 1, media });
      }
      if (url.includes('/spectrum/manifest.json') || url.includes('/keyframes.json')) {
        return json({}, 404);
      }
      if (url.includes('/audio-url')) {
        return json({
          url: 'https://cdn.test/audio.raw',
          startBytes: 0,
          endBytes: 3,
          sampleRate: 48_000,
          channels: 2,
          format: 's16le',
        });
      }
      if (url === 'https://cdn.test/audio.raw') {
        return bytes(new Uint8Array([0x00, 0x40, 0x00, 0xc0]));
      }
      return json({}, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    const backend = new RemoteBackend();
    await backend.loadSnapshot();
    const segment = await backend.getAudioSegment(0, 10);
    expect(segment.sampleRate).toBe(48_000);
    expect(segment.channels).toBe(2);
    expect(segment.samples.length).toBe(2);
    expect(segment.samples[0]).toBeCloseTo(0.5);
    expect(segment.samples[1]).toBeCloseTo(-0.5);
    const rangeCall = fetchMock.mock.calls.find(([input]) => String(input) === 'https://cdn.test/audio.raw');
    expect((rangeCall?.[1] as RequestInit).headers).toMatchObject({
      Range: 'bytes=0-3',
    });
  });
});
