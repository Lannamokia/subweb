/**
 * 自适应刻度与波形峰值纯函数测试。
 */
import { describe, expect, it } from 'vitest';
import {
  computeRulerScale,
  formatRulerLabel,
  RULER_STEPS_MS,
} from '../../src/utils/ruler';
import { computePeaks } from '../../src/media/waveform';

describe('时间标尺自适应刻度', () => {
  it('高缩放（200px/s）选择亚秒主刻度', () => {
    const scale = computeRulerScale(200, 0, 800);
    expect(scale.majorStepMs).toBeLessThan(1000);
    expect(scale.majorStepMs).toBe(500); // 500ms*0.2px/ms=100px ≥ 64
    expect(scale.ticks.some((t) => t.major && t.label)).toBe(true);
  });

  it('中等缩放选择整秒刻度', () => {
    const scale = computeRulerScale(50, 0, 800);
    expect(scale.majorStepMs).toBe(2000); // 2s*50=100px
  });

  it('极低缩放选择分钟级刻度且标签为分钟格式', () => {
    const scale = computeRulerScale(1, 0, 800);
    expect(scale.majorStepMs).toBeGreaterThanOrEqual(60_000);
    const label = scale.ticks.find((t) => t.major && t.ms === 120_000)?.label;
    expect(label).toBe('02:00');
  });

  it('主刻度像素间距始终不小于标签宽度', () => {
    for (const pxPerSec of [5, 12, 25, 60, 120, 300, 600]) {
      const scale = computeRulerScale(pxPerSec, 12_345, 1000);
      expect((scale.majorStepMs / 1000) * pxPerSec).toBeGreaterThanOrEqual(64);
      expect(RULER_STEPS_MS).toContain(scale.majorStepMs);
    }
  });

  it('刻度带次刻度且位置单调递增、落在可视范围内', () => {
    const scale = computeRulerScale(60, 5000, 900);
    expect(scale.ticks.length).toBeGreaterThan(5);
    expect(scale.ticks.some((t) => !t.major)).toBe(true);
    for (let i = 1; i < scale.ticks.length; i += 1) {
      expect(scale.ticks[i].x).toBeGreaterThan(scale.ticks[i - 1].x);
    }
    for (const tick of scale.ticks) {
      expect(tick.x).toBeGreaterThanOrEqual(-1);
      expect(tick.x).toBeLessThanOrEqual(901);
    }
  });

  it('标签格式：亚秒小数、秒、分钟、小时', () => {
    expect(formatRulerLabel(1500, 500)).toBe('00:01.5');
    expect(formatRulerLabel(61_000, 1000)).toBe('01:01');
    expect(formatRulerLabel(120_000, 60_000)).toBe('02:00');
    expect(formatRulerLabel(3_660_000, 60_000)).toBe('1:01:00');
  });

  it('offset 不为整刻度时第一个可见刻度仍对齐', () => {
    const scale = computeRulerScale(100, 3333, 500);
    for (const tick of scale.ticks) {
      expect(tick.ms % scale.minorStepMs).toBe(0);
    }
  });
});

describe('波形峰值计算', () => {
  it('每列输出正确的 min/max', () => {
    // 8 个样本、4 列：每列 2 个样本
    const samples = new Float32Array([0.5, -0.5, 0.2, 0.8, -0.9, -0.1, 0.05, 0.05]);
    const peaks = computePeaks(samples, 4);
    expect(peaks.max[0]).toBeCloseTo(0.5);
    expect(peaks.min[0]).toBeCloseTo(-0.5);
    expect(peaks.max[1]).toBeCloseTo(0.8);
    expect(peaks.min[2]).toBeCloseTo(-0.9);
    expect(peaks.max[3]).toBeCloseTo(0.05);
  });

  it('空输入与超范围值安全', () => {
    const empty = computePeaks(new Float32Array(0), 8);
    expect(empty.min.length).toBe(8);
    expect(empty.max.every((v) => v === 0)).toBe(true);
    const clamped = computePeaks(new Float32Array([2, -3]), 2);
    expect(clamped.max[0]).toBe(1);
    expect(clamped.min[1]).toBe(-1);
  });

  it('列数多于样本数时仍产生确定输出', () => {
    const peaks = computePeaks(new Float32Array([0.3, -0.3]), 8);
    expect(peaks.min.length).toBe(8);
    expect(peaks.max[0]).toBeCloseTo(0.3);
  });
});
