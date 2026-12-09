import { describe, expect, it, vi } from 'vitest';
import {
  deinterleave,
  mixdownToMono,
  s16leToFloat32,
} from '../../src/media/audioPcm';
import { WaveformProvider } from '../../src/media/waveform';
import type { EditorService } from '../../src/services/api';

function bytes(values: number[]): ArrayBuffer {
  return new Uint8Array(values).buffer;
}

describe('定位音频 PCM 转换', () => {
  it('s16le 转 Float32 使用小端并归一化', () => {
    const samples = s16leToFloat32(bytes([0x00, 0x40, 0x00, 0xc0, 0xff, 0x7f]));
    expect(Array.from(samples)).toEqual([0.5, -0.5, 32767 / 32768]);
  });

  it('去交错保留声道顺序', () => {
    const channels = deinterleave(new Float32Array([0.1, 0.2, 0.3, 0.4, 0.5]), 2);
    expect(channels[0][0]).toBeCloseTo(0.1);
    expect(channels[0][1]).toBeCloseTo(0.3);
    expect(channels[1][0]).toBeCloseTo(0.2);
    expect(channels[1][1]).toBeCloseTo(0.4);
  });

  it('多声道平均 mixdown 为单声道', () => {
    const mono = mixdownToMono(new Float32Array([1, -1, 0.4, 0.2]), 2);
    expect(mono[0]).toBeCloseTo(0);
    expect(mono[1]).toBeCloseTo(0.3);
  });

  it('波形 provider 对立体声请求做 mixdown', async () => {
    const getAudioSegment = vi.fn(async () => ({
      samples: new Float32Array([1, -1, 0.4, 0.2]),
      sampleRate: 48_000,
      channels: 2,
    }));
    const provider = new WaveformProvider({ getAudioSegment } as unknown as EditorService);
    let ready = 0;
    expect(provider.getTile(0, () => (ready += 1))).toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(ready).toBe(1);
    const tile = provider.getTile(0, () => undefined);
    expect(tile?.sampleRate).toBe(48_000);
    expect(tile?.samples[0]).toBeCloseTo(0);
    expect(tile?.samples[1]).toBeCloseTo(0.3);
  });
});
