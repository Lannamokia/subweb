export interface CoverLayout {
  width: number;
  height: number;
  left: number;
  top: number;
}

export interface CropOffset {
  x: number;
  y: number;
}

export function coverLayout(
  naturalWidth: number,
  naturalHeight: number,
  viewportWidth: number,
  viewportHeight: number,
  zoom: number,
  offset: CropOffset,
): CoverLayout {
  const scale = Math.max(viewportWidth / naturalWidth, viewportHeight / naturalHeight) * zoom;
  const width = naturalWidth * scale;
  const height = naturalHeight * scale;
  return {
    width,
    height,
    left: (viewportWidth - width) / 2 + clampOffset(offset.x, width, viewportWidth),
    top: (viewportHeight - height) / 2 + clampOffset(offset.y, height, viewportHeight),
  };
}

export function clampOffset(value: number, rendered: number, viewport: number): number {
  const limit = Math.max(0, (rendered - viewport) / 2);
  return Math.max(-limit, Math.min(limit, value));
}

export function sourceCrop(
  naturalWidth: number,
  naturalHeight: number,
  viewportWidth: number,
  viewportHeight: number,
  zoom: number,
  offset: CropOffset,
): { x: number; y: number; width: number; height: number } {
  const layout = coverLayout(
    naturalWidth,
    naturalHeight,
    viewportWidth,
    viewportHeight,
    zoom,
    offset,
  );
  const scaleX = naturalWidth / layout.width;
  const scaleY = naturalHeight / layout.height;
  return {
    x: -layout.left * scaleX,
    y: -layout.top * scaleY,
    width: viewportWidth * scaleX,
    height: viewportHeight * scaleY,
  };
}
