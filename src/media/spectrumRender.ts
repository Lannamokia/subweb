export function resampleSpectrumColumn(
  data: Uint8Array,
  bins: number,
  column: number,
  height: number,
): Uint8Array {
  const output = new Uint8Array(height);
  const base = column * bins;
  for (let y = 0; y < height; y += 1) {
    const row = height - 1 - y;
    if (height > bins) {
      const ideal = ((row + 1) / height) * bins;
      const lower = Math.min(bins - 1, Math.floor(ideal));
      const upper = Math.min(bins - 1, Math.ceil(ideal));
      const fraction = ideal - Math.floor(ideal);
      output[y] = Math.round(
        data[base + lower] * (1 - fraction) + data[base + upper] * fraction,
      );
      continue;
    }
    const first = Math.max(0, Math.floor((bins * row) / height));
    const last = Math.min(bins - 1, Math.floor((bins * (row + 1)) / height));
    let peak = 0;
    for (let bin = first; bin <= last; bin += 1) {
      peak = Math.max(peak, data[base + bin]);
    }
    output[y] = peak;
  }
  return output;
}

function hslToRgb(hue: number, saturation: number, lightness: number): [number, number, number] {
  const h = hue / 255;
  const s = saturation / 255;
  const l = lightness / 255;
  const temp2 = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const temp1 = 2 * l - temp2;
  const channel = (value: number) => {
    let t = value;
    if (t > 1) t -= 1;
    if (t < 0) t += 1;
    if (6 * t < 1) return temp1 + (temp2 - temp1) * 6 * t;
    if (2 * t < 1) return temp2;
    if (3 * t < 2) return temp1 + (temp2 - temp1) * (2 / 3 - t) * 6;
    return temp1;
  };
  return [
    Math.floor(Math.max(0, Math.min(1, channel(h + 1 / 3))) * 255),
    Math.floor(Math.max(0, Math.min(1, channel(h))) * 255),
    Math.floor(Math.max(0, Math.min(1, channel(h - 1 / 3))) * 255),
  ];
}

export const ICY_BLUE_PALETTE: ReadonlyArray<readonly [number, number, number]> = Array.from(
  { length: 256 },
  (_, index) => {
    const t = index / 255;
    return hslToRgb(191 - 128 * t, 127 + 128 * t, 255 * t);
  },
);
