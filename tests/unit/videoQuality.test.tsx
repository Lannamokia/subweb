import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useEditorStore } from '../../src/store/editorStore';
import type { MediaStatus } from '../../src/types';

const hlsMock = vi.hoisted(() => {
  type Handler = (event?: unknown, data?: unknown) => void;
  class Hls {
    static Events = {
      MANIFEST_PARSED: 'manifestParsed',
      LEVELS_UPDATED: 'levelsUpdated',
      LEVEL_SWITCHED: 'levelSwitched',
      FRAG_CHANGED: 'fragChanged',
    };
    static supported = true;
    static isSupported() {
      return Hls.supported;
    }
    static instances: Hls[] = [];
    levels: { height: number; bitrate: number; name: string }[] = [];
    currentLevel = -1;
    destroyed = false;
    private handlers = new Map<string, Handler[]>();
    constructor() {
      Hls.instances.push(this);
    }
    on(event: string, handler: Handler) {
      this.handlers.set(event, [...(this.handlers.get(event) ?? []), handler]);
    }
    emit(event: string, data?: unknown) {
      for (const handler of this.handlers.get(event) ?? []) handler({}, data);
    }
    loadSource() {}
    attachMedia() {}
    destroy() {
      this.destroyed = true;
    }
  }
  return { Hls, instances: Hls.instances };
});

vi.mock('hls.js', () => ({ default: hlsMock.Hls }));

vi.mock('../../src/media/jassubPreview', () => ({
  JassubPreview: class {
    ready = Promise.resolve();
    diagnostics: string[] = [];
    constructor() {}
    destroy() {
      return Promise.resolve();
    }
    refreshLayout() {
      return Promise.resolve();
    }
    draw() {}
    setAss() {
      return Promise.resolve();
    }
    getLayout() {
      return null;
    }
    capture() {
      return Promise.resolve(null);
    }
  },
}));

vi.mock('../../src/services/service', () => ({
  isRemoteMode: () => true,
  getRemoteBackend: () => ({
    loadProjectFonts: async () => ({ fonts: [], diagnostics: [] }),
  }),
  getEditorService: () => ({
    getSpectrumManifest: () => ({
      durationMs: 0,
      sampleRate: 48000,
      fftSize: 1024,
      hopSize: 64,
      binCount: 512,
      version: 3,
      levels: [],
    }),
    getSpectrumTile: async () => new Uint8Array(),
    getAudioSegment: async () => ({
      samples: new Float32Array(),
      sampleRate: 48_000,
      channels: 2,
    }),
  }),
}));

import { VideoPanel } from '../../src/components/VideoPanel';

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

describe('VideoPanel HLS 画质选择', () => {
  beforeEach(() => {
    cleanup();
    hlsMock.instances.length = 0;
    hlsMock.Hls.supported = true;
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
    useEditorStore.setState({
      ready: true,
      meta: null,
      styles: [],
      lines: [],
      speakers: [],
      media: media('asset-a', '1'),
      videoTimeMs: 0,
      playing: false,
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('从 MANIFEST_PARSED 构建档位，手动切换并恢复自动', async () => {
    render(<VideoPanel />);
    await waitFor(() => expect(hlsMock.instances).toHaveLength(1));
    const hls = hlsMock.instances[0];
    hls.levels = [
      { height: 720, bitrate: 4_000_000, name: '720p' },
      { height: 1080, bitrate: 8_000_000, name: '1080p' },
    ];
    act(() => hls.emit('manifestParsed'));

    const select = await screen.findByTestId('quality-select');
    expect(select).toBeEnabled();
    expect((select as HTMLSelectElement).options[0].text).toBe('自动（ABR）');
    const labels = Array.from((select as HTMLSelectElement).options).map((option) => option.text);
    expect(labels).toContain('1080p · 8 Mbps');
    expect(labels).toContain('720p · 4 Mbps');
    expect(labels.indexOf('1080p · 8 Mbps')).toBeLessThan(labels.indexOf('720p · 4 Mbps'));

    const level1080 = hls.levels.findIndex((level) => level.height === 1080);
    fireEvent.change(select, { target: { value: String(level1080) } });
    expect(hls.currentLevel).toBe(level1080);
    act(() => hls.emit('levelSwitched', { level: level1080 }));
    expect(screen.getByTestId('quality-current')).toHaveTextContent('当前 1080p · 8 Mbps');

    fireEvent.change(select, { target: { value: 'auto' } });
    expect(hls.currentLevel).toBe(-1);
    expect(screen.getByTestId('quality-select')).toHaveValue('auto');
  });

  it('原生 HLS 环境诚实禁用并标注浏览器管理', async () => {
    hlsMock.Hls.supported = false;
    vi.spyOn(HTMLMediaElement.prototype, 'canPlayType').mockReturnValue('probably');
    render(<VideoPanel />);
    const select = await screen.findByTestId('quality-select');
    expect(select).toBeDisabled();
    expect((select as HTMLSelectElement).options).toHaveLength(1);
    expect((select as HTMLSelectElement).options[0].text).toBe('自动（浏览器管理）');
    expect(hlsMock.instances).toHaveLength(0);
  });

  it('切换 asset 时销毁旧 Hls 且不串用旧档位', async () => {
    render(<VideoPanel />);
    await waitFor(() => expect(hlsMock.instances).toHaveLength(1));
    const first = hlsMock.instances[0];
    first.levels = [
      { height: 720, bitrate: 4_000_000, name: '720p' },
      { height: 1080, bitrate: 8_000_000, name: '1080p' },
    ];
    act(() => first.emit('manifestParsed'));
    await screen.findByText('1080p · 8 Mbps');

    act(() => {
      useEditorStore.setState({ media: media('asset-b', '2') });
    });
    await waitFor(() => expect(hlsMock.instances).toHaveLength(2));
    expect(first.destroyed).toBe(true);
    const second = hlsMock.instances[1];
    expect(second.levels).toEqual([]);
    const select = screen.getByTestId('quality-select');
    expect(select).toBeDisabled();
    expect((select as HTMLSelectElement).options).toHaveLength(1);

    second.levels = [{ height: 360, bitrate: 800_000, name: '360p' }];
    act(() => second.emit('manifestParsed'));
    await waitFor(() => expect(screen.getByText('360p · 0.8 Mbps')).toBeInTheDocument());
    expect(screen.queryByText('1080p · 8 Mbps')).not.toBeInTheDocument();
  });
});
