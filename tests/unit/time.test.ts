import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  formatAssTime,
  formatClockMs,
  formatSignedMs,
  parseAssTime,
  uuid,
  validateLineTimes,
} from '../../src/utils/time';

describe('parseAssTime', () => {
  it('解析标准 ASS 时间 H:MM:SS.cc', () => {
    expect(parseAssTime('0:01:04.48')).toBe(64_480);
    expect(parseAssTime('1:02:03.05')).toBe(3_723_050);
  });
  it('厘秒语义：.5 = 500ms，.05 = 50ms', () => {
    expect(parseAssTime('0:00:01.5')).toBe(1500);
    expect(parseAssTime('0:00:01.05')).toBe(1050);
  });
  it('接受简写 M:SS.cc 与纯秒', () => {
    expect(parseAssTime('1:04.48')).toBe(64_480);
    expect(parseAssTime('4.48')).toBe(4480);
  });
  it('非法输入返回 null', () => {
    expect(parseAssTime('')).toBeNull();
    expect(parseAssTime('abc')).toBeNull();
    expect(parseAssTime('1:2:3:4')).toBeNull();
  });
});

describe('formatAssTime', () => {
  it('格式化为 H:MM:SS.cc', () => {
    expect(formatAssTime(64_480)).toBe('0:01:04.48');
    expect(formatAssTime(0)).toBe('0:00:00.00');
  });
  it('四舍五入到 10ms', () => {
    expect(formatAssTime(64_485)).toBe('0:01:04.49');
    expect(formatAssTime(64_484)).toBe('0:01:04.48');
  });
  it('与 parseAssTime 往返一致', () => {
    for (const ms of [0, 10, 500, 64_480, 3_723_050]) {
      expect(parseAssTime(formatAssTime(ms))).toBe(ms);
    }
  });
});

describe('validateLineTimes', () => {
  it('End 必须大于 Start', () => {
    expect(validateLineTimes(1000, 2000).ok).toBe(true);
    expect(validateLineTimes(2000, 1000).ok).toBe(false);
    expect(validateLineTimes(1000, 1000).ok).toBe(false);
  });
  it('拒绝非法与负值', () => {
    expect(validateLineTimes(null, 1000).ok).toBe(false);
    expect(validateLineTimes(-5, 1000).ok).toBe(false);
  });
});

describe('显示格式', () => {
  it('formatClockMs', () => {
    expect(formatClockMs(72_531)).toBe('0:01:12.531');
  });
  it('formatSignedMs', () => {
    expect(formatSignedMs(8051)).toBe('+8051ms');
    expect(formatSignedMs(-7441)).toBe('-7441ms');
  });
});

describe('UUID 兼容回退', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('randomUUID 属性存在但不是函数时也能生成操作 ID', () => {
    vi.stubGlobal('crypto', { randomUUID: undefined });
    expect(uuid()).toMatch(/^id-\d+-\d+-[a-z0-9]+$/);
  });
});
