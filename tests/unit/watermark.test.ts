import { describe, expect, it, vi } from 'vitest';
import {
  WATERMARK_ALPHA,
  WATERMARK_CELL,
  WATERMARK_CODE_BITS,
  codeBits,
  crc16,
  drawStegoPattern,
} from '../../src/utils/watermark';

describe('watermark pixel code', () => {
  it('computes CRC16/CCITT-FALSE for the standard check vector', () => {
    expect(crc16(new TextEncoder().encode('123456789'))).toBe(0x29b1);
  });

  it('expands 16 bytes + CRC into 144 MSB-first bits', () => {
    const bits = codeBits('80'.padEnd(32, '0'));
    expect(bits).toHaveLength(WATERMARK_CODE_BITS);
    expect(bits[0]).toBe(true);
    expect(bits.slice(1, 128).every((bit) => !bit)).toBe(true);
    const bytes = new Uint8Array(16);
    bytes[0] = 0x80;
    const crc = crc16(bytes);
    for (let index = 0; index < 16; index += 1) {
      const expected = ((crc >> (15 - index)) & 1) === 1;
      expect(bits[128 + index]).toBe(expected);
    }
  });

  it('repeats a 12×12 supercell so every 192px block carries all 144 bits', () => {
    const fillStyles: string[] = [];
    const fillRect = vi.fn();
    const context = {
      clearRect: vi.fn(),
      imageSmoothingEnabled: true,
      set fillStyle(value: string) {
        fillStyles.push(value);
      },
      get fillStyle() {
        return '';
      },
      fillRect,
    } as unknown as CanvasRenderingContext2D;
    drawStegoPattern(context, '80'.padEnd(32, '0'), 384, 384);
    expect(fillStyles).toHaveLength(24 * 24);
    // Bit 0 is red; bit 1 is cyan. Cell (12, 0) wraps back to bit 0.
    expect(fillStyles[0]).toBe(`rgba(255, 0, 0, ${WATERMARK_ALPHA})`);
    expect(fillStyles[1]).toBe(`rgba(0, 255, 255, ${WATERMARK_ALPHA})`);
    expect(fillStyles[12]).toBe(fillStyles[0]);
    expect(fillStyles[12 * 24]).toBe(fillStyles[0]);
    expect(fillRect).toHaveBeenNthCalledWith(13, 192, 0, WATERMARK_CELL, WATERMARK_CELL);
    expect(fillRect).toHaveBeenNthCalledWith(289, 0, 192, WATERMARK_CELL, WATERMARK_CELL);
  });

  it('paints every cell with the low-contrast red/cyan palette', () => {
    const fillRect = vi.fn();
    const fillStyles: string[] = [];
    const context = {
      clearRect: vi.fn(),
      imageSmoothingEnabled: true,
      set fillStyle(value: string) {
        fillStyles.push(value);
      },
      get fillStyle() {
        return '';
      },
      fillRect,
    } as unknown as CanvasRenderingContext2D;
    drawStegoPattern(context, '80'.padEnd(32, '0'), 160, 96);
    expect(context.imageSmoothingEnabled).toBe(false);
    expect(fillRect).toHaveBeenCalledTimes((160 / WATERMARK_CELL) * (96 / WATERMARK_CELL));
    expect(fillRect).toHaveBeenNthCalledWith(1, 0, 0, WATERMARK_CELL, WATERMARK_CELL);
    expect(fillStyles[0]).toBe(`rgba(255, 0, 0, ${WATERMARK_ALPHA})`);
    expect(fillStyles[1]).toBe(`rgba(0, 255, 255, ${WATERMARK_ALPHA})`);
  });
});
