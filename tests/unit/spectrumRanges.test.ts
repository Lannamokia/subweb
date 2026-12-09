import { describe, expect, it, vi } from 'vitest';
import type { SubtitleLine } from '../../src/types';
import {
  ACTIVE_BOUNDARY_WIDTH,
  ACTIVE_END_COLOR,
  ACTIVE_START_COLOR,
  BOUNDARY_END_COLOR,
  BOUNDARY_START_COLOR,
  BOUNDARY_WIDTH,
  RANGE_FILL_NORMAL,
  RANGE_FILL_SELECTED,
  buildSubtitleRangeLayers,
  mergeRanges,
  paintBoundaryLines,
  paintRangeBands,
  subtractRanges,
  uniqueBoundaryTimes,
  type PaintGeometry,
} from '../../src/components/spectrumRanges';

function line(
  id: string,
  startMs: number,
  endMs: number,
  extra: Partial<SubtitleLine> = {},
): SubtitleLine {
  return {
    id,
    comment: false,
    layer: 0,
    startMs,
    endMs,
    style: 'Default',
    actor: '',
    marginL: 0,
    marginR: 0,
    marginV: 0,
    effect: '',
    text: id,
    version: 1,
    updatedBy: 'seed',
    updatedAt: 1,
    ...extra,
  };
}

function fakeCtx() {
  const fills: Array<{ x: number; y: number; w: number; h: number; fillStyle: string }> = [];
  const strokes: Array<{ x: number; lineWidth: number; strokeStyle: string }> = [];
  let lastX = 0;
  const ctx = {
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    save: vi.fn(),
    restore: vi.fn(),
    fillRect: vi.fn((x: number, y: number, w: number, h: number) => {
      fills.push({ x, y, w, h, fillStyle: ctx.fillStyle });
    }),
    beginPath: vi.fn(),
    moveTo: vi.fn((x: number) => {
      lastX = x;
    }),
    lineTo: vi.fn(),
    stroke: vi.fn(() => {
      strokes.push({ x: lastX, lineWidth: ctx.lineWidth, strokeStyle: ctx.strokeStyle });
    }),
  };
  return { ctx: ctx as unknown as CanvasRenderingContext2D, fills, strokes };
}

const geometry: PaintGeometry = {
  offsetMs: 0,
  pxPerMs: 0.03,
  width: 2000,
  top: 18,
  height: 200,
};

describe('spectrum/waveform subtitle range masks', () => {
  it('merges duplicates/overlaps and subtracts selected ranges to avoid alpha stacking', () => {
    const lines = [
      line('active', 0, 5000),
      line('n1', 10_000, 20_000),
      line('n2', 10_000, 20_000),
      line('overlap', 15_000, 25_000),
      line('selected1', 30_000, 40_000),
      line('selected2', 32_000, 35_000),
      line('comment', 50_000, 60_000, { comment: true }),
      line('invalid', 500, 100),
    ];
    const layers = buildSubtitleRangeLayers(lines, 'active', ['selected1', 'selected2']);
    expect(layers.normal).toEqual([
      { startMs: 10_000, endMs: 25_000 },
      { startMs: 50_000, endMs: 60_000 },
    ]);
    expect(layers.selected).toEqual([{ startMs: 30_000, endMs: 40_000 }]);
    // Active and invalid ranges are not in the non-active masks; comment rows are
    // valid subtitle timing rows and must still get a mask.
    expect(layers.normal.some((range) => range.startMs === 0)).toBe(false);
    expect(layers.normal.some((range) => range.startMs === 50_000)).toBe(true);
    expect(layers.normal.some((range) => range.startMs === 500)).toBe(false);
  });

  it('mergeRanges/subtractRanges handle touching, duplicate and overlapping intervals', () => {
    expect(
      mergeRanges([
        { startMs: 10, endMs: 20 },
        { startMs: 20, endMs: 30 },
        { startMs: 12, endMs: 18 },
      ]),
    ).toEqual([{ startMs: 10, endMs: 30 }]);
    expect(
      subtractRanges(
        [{ startMs: 0, endMs: 100 }],
        [
          { startMs: 20, endMs: 30 },
          { startMs: 80, endMs: 120 },
        ],
      ),
    ).toEqual([
      { startMs: 0, endMs: 20 },
      { startMs: 30, endMs: 80 },
    ]);
  });

  it('paints all non-active ranges once with distinct normal/selected colors', () => {
    const { ctx, fills } = fakeCtx();
    const layers = {
      normal: [{ startMs: 10_000, endMs: 25_000 }],
      selected: [{ startMs: 30_000, endMs: 40_000 }],
    };
    paintRangeBands(ctx, layers.normal, RANGE_FILL_NORMAL, geometry);
    paintRangeBands(ctx, layers.selected, RANGE_FILL_SELECTED, geometry);

    expect(fills).toHaveLength(2);
    expect(fills[0]).toMatchObject({
      x: 300,
      y: 18,
      w: 450,
      h: 200,
      fillStyle: RANGE_FILL_NORMAL,
    });
    expect(fills[1]).toMatchObject({
      x: 900,
      y: 18,
      w: 300,
      h: 200,
      fillStyle: RANGE_FILL_SELECTED,
    });
    expect(RANGE_FILL_NORMAL).toBe('rgba(105, 125, 190, 0.06)');
    expect(RANGE_FILL_SELECTED).toBe('rgba(90, 170, 255, 0.22)');
    expect(RANGE_FILL_NORMAL).not.toBe(RANGE_FILL_SELECTED);
  });

  it('deduplicates boundary times and paints 2px non-active red/blue, 3px active lines', () => {
    const lines = [
      line('active', 5000, 6000),
      line('n1', 10_000, 20_000),
      line('n2', 10_000, 20_000),
      line('n3', 30_000, 40_000),
      line('comment', 50_000, 60_000, { comment: true }),
    ];
    const times = uniqueBoundaryTimes(lines, 'active');
    expect(times.starts).toEqual([10_000, 30_000, 50_000]);
    expect(times.ends).toEqual([20_000, 40_000, 60_000]);

    const { ctx, strokes } = fakeCtx();
    paintBoundaryLines(
      ctx,
      times.starts,
      times.ends,
      { start: BOUNDARY_START_COLOR, end: BOUNDARY_END_COLOR },
      BOUNDARY_WIDTH,
      geometry,
    );
    paintBoundaryLines(
      ctx,
      [5000],
      [6000],
      { start: ACTIVE_START_COLOR, end: ACTIVE_END_COLOR },
      ACTIVE_BOUNDARY_WIDTH,
      geometry,
    );
    expect(strokes).toHaveLength(8);
    expect(strokes.slice(0, 6).map((stroke) => stroke.lineWidth)).toEqual([2, 2, 2, 2, 2, 2]);
    expect(strokes[0].strokeStyle).toBe(BOUNDARY_START_COLOR);
    expect(strokes[3].strokeStyle).toBe(BOUNDARY_END_COLOR);
    expect(strokes[6]).toMatchObject({
      lineWidth: 3,
      strokeStyle: ACTIVE_START_COLOR,
    });
    expect(strokes[7]).toMatchObject({
      lineWidth: 3,
      strokeStyle: ACTIVE_END_COLOR,
    });
    expect(ACTIVE_START_COLOR).not.toBe(ACTIVE_END_COLOR);
  });
});
