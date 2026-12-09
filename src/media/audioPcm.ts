/**
 * PCM conversion helpers shared by playback and waveform rendering.
 * Samples are interleaved; values are Float32 in [-1, 1].
 */

/** Convert little-endian interleaved s16le bytes to interleaved Float32. */
export function s16leToFloat32(buffer: ArrayBuffer): Float32Array {
  const count = Math.floor(buffer.byteLength / 2);
  const out = new Float32Array(count);
  const view = new DataView(buffer);
  for (let i = 0; i < count; i += 1) {
    out[i] = view.getInt16(i * 2, true) / 32768;
  }
  return out;
}

/** Split interleaved samples into per-channel arrays, dropping a partial frame. */
export function deinterleave(samples: Float32Array, channels: number): Float32Array[] {
  const channelCount = Math.max(1, Math.floor(channels));
  const frames = Math.floor(samples.length / channelCount);
  const out = Array.from({ length: channelCount }, () => new Float32Array(frames));
  for (let frame = 0; frame < frames; frame += 1) {
    for (let channel = 0; channel < channelCount; channel += 1) {
      out[channel][frame] = samples[frame * channelCount + channel];
    }
  }
  return out;
}

/** Average interleaved channels into one mono signal for peak rendering. */
export function mixdownToMono(samples: Float32Array, channels: number): Float32Array {
  const channelCount = Math.max(1, Math.floor(channels));
  if (channelCount === 1) return samples;
  const frames = Math.floor(samples.length / channelCount);
  const out = new Float32Array(frames);
  const scale = 1 / channelCount;
  for (let frame = 0; frame < frames; frame += 1) {
    let sum = 0;
    for (let channel = 0; channel < channelCount; channel += 1) {
      sum += samples[frame * channelCount + channel];
    }
    out[frame] = sum * scale;
  }
  return out;
}
