import { describe, expect, it } from 'vitest';
import { clampOffset, coverLayout, sourceCrop } from '../../src/media/coverCrop';

describe('16:9 封面裁剪', () => {
  it('横图默认完整覆盖视窗', () => {
    expect(coverLayout(1600, 900, 640, 360, 1, { x: 0, y: 0 })).toEqual({
      width: 640,
      height: 360,
      left: 0,
      top: 0,
    });
    const crop = sourceCrop(1600, 900, 640, 360, 1, { x: 0, y: 0 });
    expect(crop.width).toBe(1600);
    expect(crop.height).toBe(900);
    expect(crop.x).toBeCloseTo(0);
    expect(crop.y).toBeCloseTo(0);
  });

  it('竖图按宽度覆盖并限制拖动边界', () => {
    const layout = coverLayout(900, 1600, 640, 360, 1, { x: 0, y: 100_000 });
    expect(layout.width).toBe(640);
    expect(layout.height).toBeCloseTo(1137.7778);
    expect(layout.top).toBe(0);
    const crop = sourceCrop(900, 1600, 640, 360, 1, { x: 0, y: 0 });
    expect(crop.width).toBe(900);
    expect(crop.height).toBeCloseTo(506.25);
  });

  it('缩放与平移后正确换算源图裁剪矩形', () => {
    const crop = sourceCrop(1600, 900, 640, 360, 2, { x: 100, y: 50 });
    expect(crop.width).toBe(800);
    expect(crop.height).toBe(450);
    expect(crop.x).toBe(275);
    expect(crop.y).toBe(162.5);
    expect(clampOffset(100_000, 1280, 640)).toBe(320);
    expect(clampOffset(-100_000, 1280, 640)).toBe(-320);
  });
});
