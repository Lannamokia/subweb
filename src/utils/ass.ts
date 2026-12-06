/**
 * ASS 文本生成与（前端 mock 用的）解析预览。
 * 说明：正式的一致性解析/导出由后端负责（规划 5 节）；这里的解析器只服务于
 * 创建向导的“导入预览”mock，导出器用于前端导出对话框演示。
 */
import type { AssStyle, ProjectMeta, SubtitleLine } from '../types';
import { formatAssTime } from './time';

const PROJECT_GARBAGE = 'aegisub project garbage';

function isProjectGarbageSection(section: string): boolean {
  const header = section.trimStart().split(/\r?\n/, 1)[0].trim();
  const match = /^\[(.*)\]$/.exec(header);
  return match?.[1].trim().toLowerCase() === PROJECT_GARBAGE;
}

export function styleToAss(s: AssStyle): string {
  const b = (v: boolean) => (v ? -1 : 0);
  return (
    'Style: ' +
    [
      s.name,
      s.fontname,
      s.fontsize,
      s.primaryColor,
      s.secondaryColor,
      s.outlineColor,
      s.backColor,
      b(s.bold),
      b(s.italic),
      b(s.underline),
      b(s.strikeout),
      s.scaleX,
      s.scaleY,
      s.spacing,
      s.angle,
      s.borderStyle,
      s.outline,
      s.shadow,
      s.alignment,
      s.marginL,
      s.marginR,
      s.marginV,
      s.encoding,
    ].join(', ')
  );
}

export function lineToAss(l: SubtitleLine): string {
  const kind = l.comment ? 'Comment' : 'Dialogue';
  // 事件行用无空格逗号分隔，保证 Text 逐字往返
  return (
    `${kind}: ` +
    [
      l.layer,
      formatAssTime(l.startMs),
      formatAssTime(l.endMs),
      l.style,
      l.actor,
      l.marginL,
      l.marginR,
      l.marginV,
      l.effect,
      l.text,
    ].join(',')
  );
}

function applyNegativeSpacing(
  text: string,
  lineStyle: string,
  negativeStyles: Map<string, number>,
): string {
  const lineSpacing = negativeStyles.get(lineStyle);
  let result = lineSpacing === undefined ? '' : `{\\fsp${lineSpacing}}`;
  let textOffset = 0;

  for (const block of text.matchAll(/\{[^{}]*\}/g)) {
    const blockStart = block.index ?? 0;
    const content = block[0];
    result += text.slice(textOffset, blockStart);
    let blockOffset = 0;
    for (const reset of content.matchAll(/\\r([^\\}]*)/gi)) {
      const resetEnd = (reset.index ?? 0) + reset[0].length;
      const targetStyle = reset[1]?.trim() || lineStyle;
      const spacing = negativeStyles.get(targetStyle);
      if (spacing === undefined || /\\fsp/i.test(content.slice(resetEnd))) continue;
      result += content.slice(blockOffset, resetEnd) + `\\fsp${spacing}`;
      blockOffset = resetEnd;
    }
    result += content.slice(blockOffset);
    textOffset = blockStart + content.length;
  }
  return result + text.slice(textOffset);
}

export function generateAss(
  meta: ProjectMeta,
  styles: AssStyle[],
  lines: SubtitleLine[],
): string {
  const info = Object.entries(meta.scriptInfo)
    .map(([k, v]) => `${k}: ${v}`)
    .join('\n');
  // 样式级负 Spacing 在公版 libass 中无效；输出改为兼容的行内 fsp。
  const negativeStyles = new Map(
    styles
      .filter((style) => Number.isFinite(style.spacing) && style.spacing < 0)
      .map((style) => [style.name, style.spacing]),
  );
  const outputStyles = styles.map((style) =>
    negativeStyles.has(style.name) ? { ...style, spacing: 0 } : style,
  );
  const outputLines = lines.map((line) =>
    !line.comment && negativeStyles.size > 0
      ? { ...line, text: applyNegativeSpacing(line.text, line.style, negativeStyles) }
      : line,
  );
  const styleLines = outputStyles.map(styleToAss).join('\n');
  const eventLines = outputLines.map(lineToAss).join('\n');
  const extraSections = meta.extraSections.filter((section) => !isProjectGarbageSection(section));
  const extra = extraSections.length ? `\n${extraSections.join('\n')}\n` : '';
  return `[Script Info]\n${info}\n\n[V4+ Styles]\nFormat: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding\n${styleLines}\n\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n${eventLines}\n${extra}`;
}

/** 向导导入预览结果（mock 解析） */
export interface AssImportPreview {
  scriptInfo: Record<string, string>;
  styles: AssStyle[];
  dialogues: { startMs: number; endMs: number; style: string; actor: string; text: string; comment: boolean }[];
  actors: string[];
  lineCount: number;
  extraSections: string[];
  warnings: string[];
}

const DEFAULT_STYLE: AssStyle = {
  name: 'Default',
  fontname: 'Arial',
  fontsize: 48,
  primaryColor: '&H00FFFFFF',
  secondaryColor: '&H000019FF',
  outlineColor: '&H00000000',
  backColor: '&H64000000',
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
  shadow: 2,
  alignment: 2,
  marginL: 10,
  marginR: 10,
  marginV: 10,
  encoding: 1,
};

function parseStyleValue(value: string): AssStyle | null {
  // Format: Name, Fontname, Fontsize, PrimaryColour, ..., Encoding
  const parts = value.split(',').map((p) => p.trim());
  if (parts.length < 23) return null;
  const bool = (v: string) => v === '-1' || v.toLowerCase() === 'true' || v === '1';
  const num = (v: string, d = 0) => {
    const n = Number(v);
    return Number.isFinite(n) ? n : d;
  };
  return {
    name: parts[0],
    fontname: parts[1],
    fontsize: num(parts[2], 48),
    primaryColor: parts[3],
    secondaryColor: parts[4],
    outlineColor: parts[5],
    backColor: parts[6],
    bold: bool(parts[7]),
    italic: bool(parts[8]),
    underline: bool(parts[9]),
    strikeout: bool(parts[10]),
    scaleX: num(parts[11], 100),
    scaleY: num(parts[12], 100),
    spacing: num(parts[13]),
    angle: num(parts[14]),
    borderStyle: num(parts[15], 1),
    outline: num(parts[16], 2),
    shadow: num(parts[17], 2),
    alignment: num(parts[18], 2),
    marginL: num(parts[19], 10),
    marginR: num(parts[20], 10),
    marginV: num(parts[21], 10),
    encoding: num(parts[22], 1),
  };
}

function parseAssTimeLoose(s: string): number {
  const m = /^(?:(\d+):)?(?:(\d+):)?(\d+(?:\.\d+)?)$/.exec(s.trim());
  if (!m) return 0;
  const h = m[2] !== undefined ? parseInt(m[1] ?? '0', 10) : 0;
  const min = m[2] !== undefined ? parseInt(m[2], 10) : parseInt(m[1] ?? '0', 10);
  return Math.round((h * 3600 + min * 60 + parseFloat(m[3])) * 1000);
}

/**
 * 前端 mock 解析：按区段和 Format 行做最小解析，Text 字段取第 9 个逗号之后的全部内容。
 * 仅用于创建向导预览，不替代后端解析器。
 */
export function parseAssPreview(text: string): AssImportPreview {
  const warnings: string[] = [];
  const scriptInfo: Record<string, string> = {};
  const styles: AssStyle[] = [];
  const dialogues: AssImportPreview['dialogues'] = [];
  const extraSections: string[] = [];
  const actors = new Set<string>();

  let section = '';
  let eventFormat: string[] = [];
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const line = raw.trim();
    if (!line) continue;
    if (section === PROJECT_GARBAGE) {
      if (/^\[(.+)\]$/.test(line)) section = '';
      else continue;
    }
    const sec = /^\[(.+)\]$/.exec(line);
    if (sec) {
      section = sec[1].toLowerCase();
      if (section !== PROJECT_GARBAGE && !['script info', 'v4+ styles', 'events'].includes(section)) {
        extraSections.push(raw);
      }
      continue;
    }
    if (section === 'script info') {
      const idx = line.indexOf(':');
      if (idx > 0) scriptInfo[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
    } else if (section === 'v4+ styles') {
      if (/^style\s*:/i.test(line)) {
        const parsed = parseStyleValue(line.slice(line.indexOf(':') + 1));
        if (parsed) styles.push(parsed);
        else warnings.push(`第 ${i + 1} 行样式解析失败，已跳过`);
      }
    } else if (section === 'events') {
      if (/^format\s*:/i.test(line)) {
        eventFormat = line.slice(line.indexOf(':') + 1).split(',').map((f) => f.trim().toLowerCase());
      } else if (/^(dialogue|comment)\s*:/i.test(line)) {
        const isComment = /^comment/i.test(line);
        const body = line.slice(line.indexOf(':') + 1).trim();
        // Text 是最后一个字段：只切前 9 个逗号
        const parts: string[] = [];
        let rest = body;
        for (let c = 0; c < 9; c++) {
          const idx = rest.indexOf(',');
          if (idx < 0) break;
          parts.push(rest.slice(0, idx).trim());
          rest = rest.slice(idx + 1);
        }
        parts.push(rest);
        const fmt = eventFormat.length ? eventFormat : ['layer', 'start', 'end', 'style', 'name', 'marginl', 'marginr', 'marginv', 'effect', 'text'];
        const get = (k: string) => {
          const idx = fmt.indexOf(k);
          return idx >= 0 ? parts[idx] ?? '' : '';
        };
        const actor = get('name');
        if (actor.trim()) actors.add(actor.trim());
        dialogues.push({
          startMs: parseAssTimeLoose(get('start')),
          endMs: parseAssTimeLoose(get('end')),
          style: get('style') || 'Default',
          actor,
          text: parts[parts.length - 1] ?? '',
          comment: isComment,
        });
      }
    } else if (section) {
      extraSections.push(raw);
    }
  }
  if (styles.length === 0) {
    warnings.push('未解析到任何样式，已提供 Default 占位样式');
    styles.push({ ...DEFAULT_STYLE });
  }
  return {
    scriptInfo,
    styles,
    dialogues,
    actors: [...actors],
    lineCount: dialogues.length,
    extraSections,
    warnings,
  };
}

export { DEFAULT_STYLE };
