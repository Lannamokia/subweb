/**
 * ASS 颜色与样式校验（纯函数）。
 *
 * ASS 颜色为 &HAABBGGRR（AA=alpha，00 不透明；BB/GG/RR 为蓝/绿/红），
 * 与 CSS 的 #RRGGBB 字节序相反；解析对缺省 alpha、大小写宽松，
 * 格式化始终输出 8 位大写形式。
 */
import type { AssStyle } from '../types';

export interface AssColor {
  alpha: number; // 0=不透明 … 255=全透明
  red: number;
  green: number;
  blue: number;
}

/** 解析 &HAABBGGRR / &HBBGGRR（也容忍小写与无前导零）；失败返回 null */
export function parseAssColor(value: string): AssColor | null {
  const match = /^&[Hh]([0-9a-fA-F]{1,8})$/.exec(value.trim());
  if (!match) return null;
  const hex = match[1].padStart(8, '0');
  if (hex.length !== 8) return null;
  const num = (from: number) => parseInt(hex.slice(from, from + 2), 16);
  return { alpha: num(0), blue: num(2), green: num(4), red: num(6) };
}

/** 格式化为 &HAABBGGRR（8 位大写） */
export function formatAssColor(color: AssColor): string {
  const hex = (v: number) =>
    Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0').toUpperCase();
  return `&H${hex(color.alpha)}${hex(color.blue)}${hex(color.green)}${hex(color.red)}`;
}

/** ASS 颜色 → CSS #RRGGBB（忽略 alpha，供 <input type=color> 使用） */
export function assColorToHex(value: string): string {
  const color = parseAssColor(value);
  if (!color) return '#ffffff';
  const hex = (v: number) => v.toString(16).padStart(2, '0');
  return `#${hex(color.red)}${hex(color.green)}${hex(color.blue)}`;
}

/** CSS #RRGGBB + alpha → ASS 颜色 */
export function hexToAssColor(hexColor: string, alpha = 0): string {
  const match = /^#([0-9a-fA-F]{6})$/.exec(hexColor.trim());
  if (!match) return formatAssColor({ alpha, red: 255, green: 255, blue: 255 });
  const num = parseInt(match[1], 16);
  return formatAssColor({
    alpha,
    red: (num >> 16) & 0xff,
    green: (num >> 8) & 0xff,
    blue: num & 0xff,
  });
}

/** ASS 颜色 → CSS rgba()（用于界面预览色块） */
export function assColorToCss(value: string): string {
  const color = parseAssColor(value);
  if (!color) return 'rgba(255,255,255,1)';
  return `rgba(${color.red},${color.green},${color.blue},${(1 - color.alpha / 255).toFixed(3)})`;
}

export const ENCODING_OPTIONS: { value: number; label: string }[] = [
  { value: 0, label: '0 — ANSI' },
  { value: 1, label: '1 — Default' },
  { value: 128, label: '128 — Shift-JIS' },
  { value: 129, label: '129 — Hangul' },
  { value: 134, label: '134 — GB2312（简体）' },
  { value: 136, label: '136 — Big5（繁体）' },
  { value: 161, label: '161 — Greek' },
  { value: 204, label: '204 — Cyrillic' },
  { value: 255, label: '255 — OEM' },
];

export interface StyleValidation {
  ok: boolean;
  errors: string[];
}

/** 校验样式字段；existingNames 为其他样式的名字（改名查重用） */
export function validateStyle(style: AssStyle, existingNames: string[]): StyleValidation {
  const errors: string[] = [];
  if (!style.name.trim()) errors.push('样式名称不能为空');
  if (/[,\r\n]/.test(style.name)) errors.push('样式名称不能包含逗号或换行');
  if (existingNames.includes(style.name)) errors.push(`已存在同名样式「${style.name}」`);
  if (!style.fontname.trim()) errors.push('字体名不能为空');
  if (!(style.fontsize > 0 && style.fontsize <= 500)) errors.push('字号必须在 1–500 之间');
  for (const [label, value] of [
    ['主要颜色', style.primaryColor],
    ['次要颜色', style.secondaryColor],
    ['边框颜色', style.outlineColor],
    ['阴影颜色', style.backColor],
  ] as const) {
    if (!parseAssColor(value)) errors.push(`${label}不是合法的 ASS 颜色（&HAABBGGRR）`);
  }
  if (!(style.scaleX >= 0 && style.scaleX <= 1000)) errors.push('横向缩放必须在 0–1000 之间');
  if (!(style.scaleY >= 0 && style.scaleY <= 1000)) errors.push('纵向缩放必须在 0–1000 之间');
  if (style.spacing < -100 || style.spacing > 100) errors.push('字距必须在 -100–100 之间');
  if (style.angle < -360 || style.angle > 360) errors.push('旋转角必须在 -360–360 之间');
  if (style.borderStyle !== 1 && style.borderStyle !== 3)
    errors.push('边框样式只能是 1（描边）或 3（不透明底）');
  if (style.outline < 0 || style.outline > 20) errors.push('描边宽度必须在 0–20 之间');
  if (style.shadow < 0 || style.shadow > 20) errors.push('阴影深度必须在 0–20 之间');
  if (!Number.isInteger(style.alignment) || style.alignment < 1 || style.alignment > 9)
    errors.push('对齐必须是 1–9（小键盘布局）');
  for (const [label, value] of [
    ['左边距', style.marginL],
    ['右边距', style.marginR],
    ['垂直边距', style.marginV],
  ] as const) {
    if (!Number.isInteger(value) || value < 0 || value > 4096)
      errors.push(`${label}必须是 0–4096 的整数`);
  }
  if (!Number.isInteger(style.encoding) || style.encoding < 0 || style.encoding > 255)
    errors.push('编码必须是 0–255 的整数');
  return { ok: errors.length === 0, errors };
}

/** 新建样式的默认值（libass/Aegisub Default 风格） */
export function defaultStyleTemplate(name: string): AssStyle {
  return {
    name,
    fontname: 'Arial',
    fontsize: 48,
    primaryColor: '&H00FFFFFF',
    secondaryColor: '&H000000FF',
    outlineColor: '&H00000000',
    backColor: '&H00000000',
    bold: false,
    italic: false,
    underline: false,
    strikeout: false,
    scaleX: 100,
    scaleY: 100,
    spacing: 0,
    angle: 0,
    borderStyle: 1,
    outline: 2,
    shadow: 0,
    alignment: 2,
    marginL: 10,
    marginR: 10,
    marginV: 10,
    encoding: 1,
  };
}
