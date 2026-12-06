import { describe, expect, it } from 'vitest';
import { ICY_BLUE_PALETTE, resampleSpectrumColumn } from '../../src/media/spectrumRender';

describe('Aegisub 频谱纵向缩放', () => {
  it('面板高于 bin 数时插值', () => {
    const data = new Uint8Array([0, 10, 20, 30]);
    const result = resampleSpectrumColumn(data, 4, 0, 8);
    expect(result[7]).toBe(5);
    expect(result[0]).toBe(30);
    expect(result.length).toBe(8);
  });

  it('面板低于 bin 数时取每个像素覆盖频段的峰值', () => {
    const data = new Uint8Array([10, 20, 30, 40]);
    const result = resampleSpectrumColumn(data, 4, 0, 2);
    expect(Array.from(result)).toEqual([40, 30]);
  });

  it('逐列读取且默认色带为 Icy Blue', () => {
    const data = new Uint8Array([10, 20, 30, 40, 50, 60, 70, 80]);
    const result = resampleSpectrumColumn(data, 4, 1, 2);
    expect(Array.from(result)).toEqual([80, 70]);
    expect(ICY_BLUE_PALETTE[0]).toEqual([0, 0, 0]);
    expect(ICY_BLUE_PALETTE[255]).toEqual([255, 255, 255]);
  });
});
