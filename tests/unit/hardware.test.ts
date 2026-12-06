/**
 * 硬件探测契约与 mock 演示数据；以及“后端未实现接口”的状态归类。
 */
import { describe, expect, it } from 'vitest';
import {
  getMockHardwareStatus,
  HARDWARE_BACKEND_ORDER,
  HardwareUnsupportedError,
  isApiNotImplementedStatus,
} from '../../src/services/hardware';

describe('硬件探测契约', () => {
  it('mock 演示数据覆盖四家后端并明确标注来源', () => {
    const status = getMockHardwareStatus();
    expect(status.source).toBe('mock-demo');
    expect(status.backends.map((b) => b.backend)).toEqual(HARDWARE_BACKEND_ORDER);
    const qsv = status.backends.find((b) => b.backend === 'qsv');
    expect(qsv?.encoder).toBe('h264_qsv');
    expect(qsv?.lowPower).not.toBeNull();
    const cpu = status.backends.find((b) => b.backend === 'cpu');
    expect(cpu?.available).toBe(true);
  });

  it('mock 数据包含“已探测/可用/不可用”三态与低功耗信息', () => {
    const status = getMockHardwareStatus();
    for (const backend of status.backends) {
      expect(backend.probed).toBe(true);
      expect(backend.available === null || typeof backend.available === 'boolean').toBe(true);
    }
    expect(status.backends.some((b) => b.available === false)).toBe(true);
    expect(status.lastUsed?.backend).toBe('qsv');
    expect(status.lastUsed?.lowPower).toBe(true);
  });

  it('404/405 归类为接口未实现，其他状态不是', () => {
    expect(isApiNotImplementedStatus(404)).toBe(true);
    expect(isApiNotImplementedStatus(405)).toBe(true);
    expect(isApiNotImplementedStatus(200)).toBe(false);
    expect(isApiNotImplementedStatus(500)).toBe(false);
  });

  it('HardwareUnsupportedError 语义明确', () => {
    const err = new HardwareUnsupportedError();
    expect(err.code).toBe('HARDWARE_API_MISSING');
    expect(err.message).toContain('后端尚未提供');
  });
});
