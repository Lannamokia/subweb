export interface VideoLayoutInput {
  workspaceWidth: number;
  workspaceHeight: number;
  /** Intrinsic video width / height. */
  aspect: number;
  transportHeight: number;
  speakerStripHeight: number;
  rightMinWidth: number;
  splitterWidth?: number;
  minVideoWidth?: number;
}

export interface VideoLayout {
  videoWidth: number;
  videoHeight: number;
  leftWidth: number;
  rightWidth: number;
  availableVideoHeight: number;
  availableWidth: number;
}

const DEFAULT_MIN_VIDEO_WIDTH = 160;

/**
 * Allocate a strictly proportional video stage and the remaining right column.
 *
 * At normal sizes the video fills the available height. When that would steal
 * too much width from the spectrum/edit side, the video shrinks by height while
 * keeping the same aspect ratio. The returned dimensions are rounded down to
 * whole CSS pixels; callers can still apply `aspect-ratio` for safety.
 */
export function computeVideoLayout(input: VideoLayoutInput): VideoLayout {
  const workspaceWidth = Math.max(1, input.workspaceWidth);
  const workspaceHeight = Math.max(1, input.workspaceHeight);
  const aspect = Number.isFinite(input.aspect) && input.aspect > 0 ? input.aspect : 16 / 9;
  const splitterWidth = Math.max(0, input.splitterWidth ?? 0);
  const minVideoWidth = Math.max(1, input.minVideoWidth ?? DEFAULT_MIN_VIDEO_WIDTH);
  const availableWidth = Math.max(1, workspaceWidth - splitterWidth);
  const availableVideoHeight = Math.max(
    1,
    workspaceHeight - Math.max(0, input.transportHeight) - Math.max(0, input.speakerStripHeight),
  );

  const maxRight = Math.max(0, availableWidth - minVideoWidth);
  const rightMin = Math.min(Math.max(0, input.rightMinWidth), maxRight);
  const maxVideoWidth = Math.max(1, availableWidth - rightMin);
  const fittedHeight = Math.min(availableVideoHeight, maxVideoWidth / aspect);
  const fittedWidth = Math.floor(Math.max(1, fittedHeight) * aspect);
  const finalWidth = Math.max(
    1,
    Math.min(Math.floor(maxVideoWidth), Math.max(minVideoWidth, fittedWidth)),
  );
  const finalHeight = Math.max(1, Math.floor(finalWidth / aspect));

  return {
    videoWidth: finalWidth,
    videoHeight: finalHeight,
    leftWidth: finalWidth,
    rightWidth: Math.max(0, availableWidth - finalWidth),
    availableVideoHeight,
    availableWidth,
  };
}
