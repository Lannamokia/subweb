import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MediaStatus } from '../../src/types';

const mocks = vi.hoisted(() => ({
  getAudioSegment: vi.fn(),
}));

vi.mock('../../src/services/service', () => ({
  getEditorService: () => ({ getAudioSegment: mocks.getAudioSegment }),
}));

import { audioEngine } from '../../src/media/audioEngine';
import { useEditorStore } from '../../src/store/editorStore';

class FakeBuffer {
  readonly channels: Float32Array[];
  constructor(
    count: number,
    readonly length: number,
    readonly sampleRate: number,
  ) {
    this.channels = Array.from({ length: count }, () => new Float32Array(length));
  }
  getChannelData(channel: number): Float32Array {
    return this.channels[channel];
  }
}

let lastBuffer: FakeBuffer | null = null;

class FakeAudioContext {
  state = 'running';
  destination = {};
  createGain() {
    return { gain: { value: 1 }, connect: () => undefined };
  }
  createBuffer(channels: number, length: number, sampleRate: number) {
    lastBuffer = new FakeBuffer(channels, length, sampleRate);
    return lastBuffer;
  }
  createBufferSource() {
    return {
      buffer: null as FakeBuffer | null,
      onended: null as (() => void) | null,
      connect: () => undefined,
      start: () => undefined,
      stop: () => undefined,
    };
  }
  resume() {
    return Promise.resolve();
  }
}

const readyMedia = {
  state: 'ready',
  progress: 1,
  backend: 'cpu',
  durationMs: 10_000,
  width: 640,
  height: 360,
  fps: 25,
  tracks: [],
  assetId: 'asset-1',
  cacheKey: '1',
} as MediaStatus;

describe('audioEngine 使用真实采样率/声道', () => {
  beforeEach(() => {
    lastBuffer = null;
    vi.stubGlobal('AudioContext', FakeAudioContext);
    useEditorStore.setState({ media: readyMedia });
    mocks.getAudioSegment.mockResolvedValue({
      samples: new Float32Array([0.1, 0.2, 0.3, 0.4]),
      sampleRate: 48_000,
      channels: 2,
    });
  });

  afterEach(() => {
    audioEngine.stop();
    vi.unstubAllGlobals();
  });

  it('按 48kHz 双声道创建 buffer 并去交错', async () => {
    await audioEngine.playRange(0, 500);
    expect(mocks.getAudioSegment).toHaveBeenCalledWith(0, 500);
    expect(lastBuffer).not.toBeNull();
    expect(lastBuffer?.sampleRate).toBe(48_000);
    expect(lastBuffer?.length).toBe(2);
    expect(lastBuffer?.channels[0][0]).toBeCloseTo(0.1);
    expect(lastBuffer?.channels[0][1]).toBeCloseTo(0.3);
    expect(lastBuffer?.channels[1][0]).toBeCloseTo(0.2);
    expect(lastBuffer?.channels[1][1]).toBeCloseTo(0.4);
  });
});
