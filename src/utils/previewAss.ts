/**
 * 预览用 ASS 生成与 PlayRes 解析。
 * 预览与导出共用 generateAss 语义；这里只额外确定 libass 的脚本坐标空间。
 */
import type { AssStyle, ProjectMeta, SubtitleLine } from '../types';
import { generateAss } from './ass';

export interface PlayRes {
  x: number;
  y: number;
  diagnostics: string[];
}

export interface PreviewAssDocument {
  ass: string;
  playRes: PlayRes;
}

function parsePositive(value: string | undefined): number | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!/^\d+(?:\.\d+)?$/.test(trimmed)) return null;
  const number = Number(trimmed);
  if (!Number.isFinite(number) || number <= 0 || number > 100_000) return null;
  return Math.round(number);
}

function scriptValue(scriptInfo: Record<string, string>, key: string): string | undefined {
  const found = Object.keys(scriptInfo).find((name) => name.toLowerCase() === key.toLowerCase());
  return found ? scriptInfo[found] : undefined;
}

/**
 * libass 兼容规则：两者都缺失时 384×288；只缺一个时按 4:3/3:4 推导。
 * 坐标始终以这个 PlayRes 为脚本空间，不随 HLS 档位变化。
 */
export function resolvePlayRes(scriptInfo: Record<string, string>): PlayRes {
  const diagnostics: string[] = [];
  const rawX = scriptValue(scriptInfo, 'PlayResX');
  const rawY = scriptValue(scriptInfo, 'PlayResY');
  let x = parsePositive(rawX);
  let y = parsePositive(rawY);
  if (x === null && rawX !== undefined) {
    diagnostics.push(`PlayResX=${rawX} 非法，已忽略`);
  }
  if (y === null && rawY !== undefined) {
    diagnostics.push(`PlayResY=${rawY} 非法，已忽略`);
  }
  if (x === null && y === null) {
    x = 384;
    y = 288;
    if (rawX === undefined && rawY === undefined) {
      diagnostics.push('ASS 未提供 PlayResX/PlayResY，按 libass 默认 384×288 渲染');
    }
  } else if (x === null && y !== null) {
    x = Math.max(1, Math.round((y * 4) / 3));
    diagnostics.push(`PlayResX 缺失，按 libass 规则由 PlayResY 推导为 ${x}`);
  } else if (y === null && x !== null) {
    y = Math.max(1, Math.round((x * 3) / 4));
    diagnostics.push(`PlayResY 缺失，按 libass 规则由 PlayResX 推导为 ${y}`);
  }
  return { x: x ?? 384, y: y ?? 288, diagnostics };
}

export function buildPreviewDocument(
  meta: ProjectMeta,
  styles: AssStyle[],
  lines: SubtitleLine[],
): PreviewAssDocument {
  return {
    ass: generateAss(meta, styles, lines),
    playRes: resolvePlayRes(meta.scriptInfo),
  };
}
