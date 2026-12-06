/**
 * 时间标尺自适应刻度（纯函数，可单测）。
 *
 * 根据缩放（px/s）与标签可用宽度，从 100ms…10min 的阶梯中选择
 * 主/次刻度间隔：主刻度保证标签不重叠，次刻度为主刻度的 1/2、1/4 或 1/5。
 * 标签格式随时长自适应：亚秒级显示小数秒，分钟级以上显示 H:MM:SS。
 */

/** 候选主刻度间隔（毫秒），从密到疏 */
export const RULER_STEPS_MS = [
  100, 200, 500, 1000, 2000, 5000, 10_000, 15_000, 30_000, 60_000, 120_000, 300_000, 600_000,
] as const;

export interface RulerTick {
  ms: number;
  /** 相对可视区左缘的像素位置 */
  x: number;
  major: boolean;
  /** 仅主刻度有标签 */
  label: string | null;
}

export interface RulerScale {
  majorStepMs: number;
  minorStepMs: number;
  ticks: RulerTick[];
}

/** 刻度标签：亚秒 “M:SS.c”，秒内 “M:SS”，整分钟 “H:MM:00” 风格 */
export function formatRulerLabel(ms: number, stepMs: number): string {
  const totalSeconds = ms / 1000;
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const pad = (v: number) => String(v).padStart(2, '0');
  if (stepMs < 1000) {
    // 亚秒级：保留一位小数（100/200/500ms 均可精确表示）
    const secText = seconds.toFixed(1).padStart(4, '0');
    return hours > 0 ? `${hours}:${pad(minutes)}:${secText}` : `${pad(minutes)}:${secText}`;
  }
  if (stepMs % 60_000 === 0 && ms % 60_000 === 0) {
    return hours > 0 ? `${hours}:${pad(minutes)}:00` : `${pad(minutes)}:00`;
  }
  const secText = pad(Math.floor(seconds));
  return hours > 0 ? `${hours}:${pad(minutes)}:${secText}` : `${pad(minutes)}:${secText}`;
}

/**
 * 计算可视范围内的刻度。
 * @param pxPerSec 缩放
 * @param offsetMs 可视区左缘时间
 * @param widthPx  可视区宽度
 * @param minLabelPx 主刻度标签最小间距（默认 64px，保证文字不重叠）
 */
export function computeRulerScale(
  pxPerSec: number,
  offsetMs: number,
  widthPx: number,
  minLabelPx = 64,
): RulerScale {
  const safePxPerSec = Math.max(0.001, pxPerSec);
  // 选择主刻度：像素间距 >= minLabelPx 的最小间隔；超出阶梯则取最大
  let majorStepMs = RULER_STEPS_MS[RULER_STEPS_MS.length - 1];
  for (const step of RULER_STEPS_MS) {
    if ((step / 1000) * safePxPerSec >= minLabelPx) {
      majorStepMs = step;
      break;
    }
  }
  // 次刻度：优先 1/5（100/500/2000…），太密则 1/2
  const majorPx = (majorStepMs / 1000) * safePxPerSec;
  const fifth = majorStepMs / 5;
  const minorStepMs = fifth >= 50 && majorPx / 5 >= 8 ? fifth : majorStepMs / 2;

  const ticks: RulerTick[] = [];
  const visibleMs = (widthPx / safePxPerSec) * 1000;
  const first = Math.floor(offsetMs / minorStepMs) * minorStepMs;
  const toX = (ms: number) => ((ms - offsetMs) / 1000) * safePxPerSec;
  for (let t = first; t <= offsetMs + visibleMs + minorStepMs; t += minorStepMs) {
    if (t < 0) continue;
    const x = toX(t);
    if (x < -1 || x > widthPx + 1) continue;
    const major = t % majorStepMs === 0;
    ticks.push({
      ms: t,
      x,
      major,
      label: major ? formatRulerLabel(t, majorStepMs) : null,
    });
  }
  return { majorStepMs, minorStepMs, ticks };
}
