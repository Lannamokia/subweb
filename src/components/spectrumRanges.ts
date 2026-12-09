import type { SubtitleLine } from '../types';

export interface TimeRange {
  startMs: number;
  endMs: number;
}

export interface RangeLayers {
  /** Non-active, non-selected ranges after union and selected subtraction. */
  normal: TimeRange[];
  /** Non-active selected ranges after union. */
  selected: TimeRange[];
}

export interface PaintGeometry {
  offsetMs: number;
  pxPerMs: number;
  width: number;
  top: number;
  height: number;
}

export const RANGE_FILL_NORMAL = 'rgba(105, 125, 190, 0.06)';
export const RANGE_FILL_SELECTED = 'rgba(90, 170, 255, 0.22)';
export const BOUNDARY_START_COLOR = 'rgba(255, 55, 55, 0.95)';
export const BOUNDARY_END_COLOR = 'rgba(55, 135, 255, 0.98)';
export const ACTIVE_START_COLOR = '#ff2d2d';
export const ACTIVE_END_COLOR = '#3884ff';
/** CSS pixels; the canvas context is already scaled by devicePixelRatio. */
export const BOUNDARY_WIDTH = 2;
export const ACTIVE_BOUNDARY_WIDTH = 3;

function isValidRange(line: SubtitleLine): boolean {
  return (
    Number.isFinite(line.startMs) &&
    Number.isFinite(line.endMs) &&
    line.startMs < line.endMs
  );
}

export function mergeRanges(ranges: TimeRange[]): TimeRange[] {
  const sorted = ranges
    .map((range) => ({ ...range }))
    .sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  const merged: TimeRange[] = [];
  for (const range of sorted) {
    const last = merged[merged.length - 1];
    if (!last || range.startMs > last.endMs) {
      merged.push(range);
    } else if (range.endMs > last.endMs) {
      last.endMs = range.endMs;
    }
  }
  return merged;
}

export function subtractRanges(source: TimeRange[], subtract: TimeRange[]): TimeRange[] {
  let current = mergeRanges(source);
  for (const cut of mergeRanges(subtract)) {
    const next: TimeRange[] = [];
    for (const range of current) {
      if (cut.endMs <= range.startMs || cut.startMs >= range.endMs) {
        next.push(range);
        continue;
      }
      if (range.startMs < cut.startMs) {
        next.push({ startMs: range.startMs, endMs: cut.startMs });
      }
      if (range.endMs > cut.endMs) {
        next.push({ startMs: cut.endMs, endMs: range.endMs });
      }
    }
    current = next;
  }
  return current;
}

export function buildSubtitleRangeLayers(
  lines: SubtitleLine[],
  activeId: string | null,
  selectedIds: string[],
): RangeLayers {
  const candidates = lines.filter((line) => line.id !== activeId && isValidRange(line));
  const selectedSet = new Set(selectedIds);
  const selected = mergeRanges(
    candidates.filter((line) => selectedSet.has(line.id)).map((line) => ({
      startMs: line.startMs,
      endMs: line.endMs,
    })),
  );
  const all = mergeRanges(
    candidates.map((line) => ({ startMs: line.startMs, endMs: line.endMs })),
  );
  return {
    normal: subtractRanges(all, selected),
    selected,
  };
}

export function uniqueBoundaryTimes(
  lines: SubtitleLine[],
  activeId: string | null,
): { starts: number[]; ends: number[] } {
  const starts = new Set<number>();
  const ends = new Set<number>();
  for (const line of lines) {
    if (line.id === activeId || !isValidRange(line)) continue;
    starts.add(line.startMs);
    ends.add(line.endMs);
  }
  return {
    starts: [...starts].sort((a, b) => a - b),
    ends: [...ends].sort((a, b) => a - b),
  };
}

function rangeX(range: TimeRange, geometry: PaintGeometry): [number, number] {
  const x1 = (range.startMs - geometry.offsetMs) * geometry.pxPerMs;
  const x2 = (range.endMs - geometry.offsetMs) * geometry.pxPerMs;
  return [Math.max(0, x1), Math.min(geometry.width, x2)];
}

export function paintRangeBands(
  ctx: CanvasRenderingContext2D,
  bands: TimeRange[],
  fillStyle: string,
  geometry: PaintGeometry,
): void {
  if (!bands.length || geometry.height <= 0) return;
  ctx.save();
  ctx.fillStyle = fillStyle;
  for (const band of bands) {
    const [x1, x2] = rangeX(band, geometry);
    if (x2 <= x1) continue;
    ctx.fillRect(x1, geometry.top, x2 - x1, geometry.height);
  }
  ctx.restore();
}

function timeX(timeMs: number, geometry: PaintGeometry): number {
  return (timeMs - geometry.offsetMs) * geometry.pxPerMs;
}

export function paintBoundaryLines(
  ctx: CanvasRenderingContext2D,
  starts: number[],
  ends: number[],
  colors: { start: string; end: string },
  lineWidth: number,
  geometry: PaintGeometry,
): void {
  ctx.save();
  ctx.lineWidth = lineWidth;
  for (const [times, color] of [
    [starts, colors.start],
    [ends, colors.end],
  ] as const) {
    ctx.strokeStyle = color;
    for (const time of times) {
      const x = timeX(time, geometry);
      if (x < -0.5 || x > geometry.width + 0.5) continue;
      ctx.beginPath();
      ctx.moveTo(x, geometry.top);
      ctx.lineTo(x, geometry.top + geometry.height);
      ctx.stroke();
    }
  }
  ctx.restore();
}
