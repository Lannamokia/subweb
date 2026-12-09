/**
 * 关键帧定位的共享语义（全局视频命令与进度条键盘操作共用）。
 * 严格取当前时间前/后超过 1ms 的最近关键帧，避免浮点/同帧抖动。
 */
export function findNearestKeyframe(
  keyframes: readonly number[],
  timeMs: number,
  direction: -1 | 1,
): number | null {
  if (!keyframes.length) return null;
  if (direction === 1) {
    return keyframes.find((keyframe) => keyframe > timeMs + 1) ?? null;
  }
  for (let i = keyframes.length - 1; i >= 0; i -= 1) {
    if (keyframes[i] < timeMs - 1) return keyframes[i];
  }
  return null;
}
