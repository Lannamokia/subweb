import { describe, expect, it } from 'vitest';
import { computeVideoLayout } from '../../src/utils/videoLayout';

const base = {
  workspaceWidth: 1400,
  workspaceHeight: 760,
  transportHeight: 34,
  speakerStripHeight: 30,
  rightMinWidth: 400,
};

function expectRatio(ratio: number, expected: number, tolerance = 0.02) {
  expect(Math.abs(ratio - expected)).toBeLessThanOrEqual(tolerance);
}

describe('视频严格比例布局', () => {
  it('16:9 优先占满可用高度，并给右侧留出剩余宽度', () => {
    const layout = computeVideoLayout({ ...base, aspect: 16 / 9 });
    expectRatio(layout.videoWidth / layout.videoHeight, 16 / 9);
    expect(layout.videoHeight).toBe(562);
    expect(layout.videoWidth).toBe(1000);
    expect(layout.leftWidth).toBe(layout.videoWidth);
    expect(layout.rightWidth).toBeGreaterThanOrEqual(400);
    expect(layout.videoWidth + layout.rightWidth).toBeLessThanOrEqual(base.workspaceWidth);
  });

  it('4:3 与 21:9 都保持 intrinsic 比例', () => {
    const fourThree = computeVideoLayout({ ...base, aspect: 4 / 3 });
    expectRatio(fourThree.videoWidth / fourThree.videoHeight, 4 / 3);
    expect(fourThree.videoWidth).toBeLessThan(fourThree.videoHeight * 1.4);

    const wide = computeVideoLayout({ ...base, aspect: 21 / 9 });
    expectRatio(wide.videoWidth / wide.videoHeight, 21 / 9);
    expect(wide.videoWidth).toBeGreaterThan(fourThree.videoWidth);
    expect(wide.videoHeight).toBeLessThan(fourThree.videoHeight);
  });

  it('9:16 竖屏优先占满高度，右侧获得大部分宽度', () => {
    const layout = computeVideoLayout({ ...base, aspect: 9 / 16 });
    expectRatio(layout.videoWidth / layout.videoHeight, 9 / 16);
    expect(layout.videoHeight).toBe(695);
    expect(layout.videoWidth).toBeLessThan(layout.rightWidth);
  });

  it('右侧最小宽度会限制过宽视频，但视频比例不变', () => {
    const layout = computeVideoLayout({
      ...base,
      workspaceWidth: 900,
      aspect: 21 / 9,
      rightMinWidth: 520,
    });
    expect(layout.rightWidth).toBeGreaterThanOrEqual(520);
    expectRatio(layout.videoWidth / layout.videoHeight, 21 / 9);
    expect(layout.videoHeight).toBeLessThan(696);
  });

  it('极端窄屏仍保留最小视频宽度且宽高为整数', () => {
    const layout = computeVideoLayout({
      workspaceWidth: 360,
      workspaceHeight: 500,
      aspect: 16 / 9,
      transportHeight: 34,
      speakerStripHeight: 30,
      rightMinWidth: 320,
      minVideoWidth: 120,
    });
    expect(layout.videoWidth).toBeGreaterThanOrEqual(120);
    expect(layout.videoWidth).toBeLessThanOrEqual(360);
    expect(Number.isInteger(layout.videoWidth)).toBe(true);
    expect(Number.isInteger(layout.videoHeight)).toBe(true);
    expect(layout.rightWidth).toBeGreaterThanOrEqual(0);
  });
});
