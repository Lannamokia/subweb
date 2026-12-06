/**
 * ASS 时间与通用时间工具。
 * 内部统一整数毫秒；ASS 文本导出为 H:MM:SS.cc（10ms 精度，四舍五入）。
 */

/** 解析 Aegisub/ASS 时间格式：H:MM:SS.cc，也接受 M:SS.c、SS.cc、纯秒数。返回毫秒，非法返回 null。 */
export function parseAssTime(input: string): number | null {
  const s = input.trim();
  if (!s) return null;
  const m = /^(?:(\d+):)?(?:(\d{1,2}):)?(\d{1,2}(?:\.\d{1,3})?)$/.exec(s);
  if (!m) return null;
  let hours = 0;
  let minutes = 0;
  let seconds: number;
  if (m[1] !== undefined && m[2] !== undefined) {
    hours = parseInt(m[1], 10);
    minutes = parseInt(m[2], 10);
    seconds = parseFloat(m[3]);
  } else if (m[2] !== undefined) {
    minutes = parseInt(m[2], 10);
    seconds = parseFloat(m[3]);
  } else if (m[1] !== undefined) {
    // 只有一段冒号：M:SS
    minutes = parseInt(m[1], 10);
    seconds = parseFloat(m[3]);
  } else {
    seconds = parseFloat(m[3]);
  }
  if (Number.isNaN(seconds)) return null;
  // ASS 小数位是厘秒语义：".5" = 500ms，".05" = 50ms
  const ms = Math.round((hours * 3600 + minutes * 60 + seconds) * 1000);
  return ms;
}

/** 毫秒 → ASS 时间 H:MM:SS.cc（10ms 精度，四舍五入到厘秒） */
export function formatAssTime(ms: number): string {
  const cs = Math.round(ms / 10);
  const h = Math.floor(cs / 360000);
  const m = Math.floor((cs % 360000) / 6000);
  const s = Math.floor((cs % 6000) / 100);
  const c = cs % 100;
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(c).padStart(2, '0')}`;
}

/** 毫秒 → 状态栏显示 0:01:12.531（毫秒精度） */
export function formatClockMs(ms: number): string {
  const neg = ms < 0;
  const v = Math.abs(Math.round(ms));
  const h = Math.floor(v / 3600000);
  const m = Math.floor((v % 3600000) / 60000);
  const s = Math.floor((v % 60000) / 1000);
  const mmm = v % 1000;
  return `${neg ? '-' : ''}${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(mmm).padStart(3, '0')}`;
}

/** 毫秒 → 带符号偏移显示 +8051ms */
export function formatSignedMs(ms: number): string {
  return `${ms >= 0 ? '+' : '-'}${Math.abs(Math.round(ms))}ms`;
}

export interface TimeValidation {
  ok: boolean;
  message?: string;
}

/** 校验起止时间：必须可解析、非负、End > Start */
export function validateLineTimes(startMs: number | null, endMs: number | null): TimeValidation {
  if (startMs === null) return { ok: false, message: '开始时间格式非法（应为 H:MM:SS.cc）' };
  if (endMs === null) return { ok: false, message: '结束时间格式非法（应为 H:MM:SS.cc）' };
  if (startMs < 0 || endMs < 0) return { ok: false, message: '时间不能为负' };
  if (endMs <= startMs) return { ok: false, message: '结束时间必须大于开始时间' };
  return { ok: true };
}

/** 帧率换算 */
export function msToFrame(ms: number, fps: number): number {
  return Math.floor((ms / 1000) * fps);
}

export function frameToMs(frame: number, fps: number): number {
  return Math.round((frame / fps) * 1000);
}

let counter = 0;
/** 本地 UUID（crypto.randomUUID 不可用时退化） */
export function uuid(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  counter += 1;
  return `id-${Date.now()}-${counter}-${Math.random().toString(36).slice(2, 10)}`;
}
