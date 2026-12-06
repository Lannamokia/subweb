/**
 * 隐写水印像素编码（与 Rust 服务端 service/watermark.rs 对应）。
 *
 * 码字 = 128 bit 随机码 + 16 bit CRC16/CCITT-FALSE，以 12×12 个 16×16
 * 设备像素单元组成一个 192×192 像素超胞并平铺到整个视口；超胞内每个
 * 单元恰好承载 144 bit 中的一位，红/青低透明度交替编码 1/0。服务端读取
 * 红蓝通道差，搜索像素偏移与超胞旋转，因此任意 192×192 原生像素区域
 * 都能取到完整码字，更小的连续块也能取到一段码字。
 */

export const WATERMARK_CELL = 16;
export const WATERMARK_CODE_BITS = 144;
/** 超胞边长（单元数）：12×12 = 144 bit。 */
export const WATERMARK_SUPERCELL = 12;
/** 每通道相对变化约 2/255（255 × 0.008 ≈ 2）。 */
export const WATERMARK_ALPHA = 0.008;

/** CRC16/CCITT-FALSE（初值 0xFFFF，多项式 0x1021）。 */
export function crc16(bytes: ArrayLike<number>): number {
  let crc = 0xffff;
  for (let i = 0; i < bytes.length; i += 1) {
    crc ^= (bytes[i] & 0xff) << 8;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
    }
  }
  return crc & 0xffff;
}

/** 把服务端返回的 32 位十六进制码字展开为 144 个 bit（MSB first）。 */
export function codeBits(codeHex: string): boolean[] {
  const bytes: number[] = [];
  for (let index = 0; index < 16; index += 1) {
    bytes.push(Number.parseInt(codeHex.slice(index * 2, index * 2 + 2), 16) || 0);
  }
  const crc = crc16(bytes);
  const all = [...bytes, (crc >> 8) & 0xff, crc & 0xff];
  const bits: boolean[] = [];
  for (const byte of all) {
    for (let bit = 7; bit >= 0; bit -= 1) {
      bits.push(((byte >> bit) & 1) === 1);
    }
  }
  return bits.slice(0, WATERMARK_CODE_BITS);
}

/**
 * 在给定 2D 上下文绘制整视口隐写图案。
 *
 * 调用方必须把 canvas 的位图尺寸设为 `width × height`（设备像素），
 * CSS 尺寸保持为视口 CSS 像素。
 */
export function drawStegoPattern(
  context: CanvasRenderingContext2D,
  codeHex: string,
  width: number,
  height: number,
  alpha = WATERMARK_ALPHA,
): void {
  const bits = codeBits(codeHex);
  const cols = Math.floor(width / WATERMARK_CELL);
  const rows = Math.floor(height / WATERMARK_CELL);
  context.clearRect(0, 0, width, height);
  context.imageSmoothingEnabled = false;
  const red = `rgba(255, 0, 0, ${alpha})`;
  const cyan = `rgba(0, 255, 255, ${alpha})`;
  for (let cy = 0; cy < rows; cy += 1) {
    for (let cx = 0; cx < cols; cx += 1) {
      const index =
        ((cy % WATERMARK_SUPERCELL) * WATERMARK_SUPERCELL + (cx % WATERMARK_SUPERCELL)) %
        WATERMARK_CODE_BITS;
      context.fillStyle = bits[index] ? red : cyan;
      context.fillRect(cx * WATERMARK_CELL, cy * WATERMARK_CELL, WATERMARK_CELL, WATERMARK_CELL);
    }
  }
}
