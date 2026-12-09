/**
 * mock 媒体数据：频谱瓦片、关键帧、定位音频 PCM。
 *
 * 真实实现中这些由后端离线生成（规划 9 节）；前端这里用确定性的伪随机
 * 能量模型直接生成“已预生成瓦片”，浏览器不做任何 FFT。音频段由共享的
 * 包络函数合成，使频谱观感与听感大致对应。
 */
import type { AudioSegment } from '../api';
import type { SpectrumManifest } from '../../types';
import { DEMO_DURATION_MS } from './demoProject';

export const SPECTRUM_BINS = 512;
export const SPECTRUM_SAMPLE_RATE = 48000;
export const AUDIO_SAMPLE_RATE = 48000;
export const AUDIO_CHANNELS = 2;
export const TILE_COLUMNS = 512;

export const SPECTRUM_MANIFEST: SpectrumManifest = {
  durationMs: DEMO_DURATION_MS,
  sampleRate: SPECTRUM_SAMPLE_RATE,
  fftSize: 1024,
  hopSize: 64,
  binCount: SPECTRUM_BINS,
  version: 3,
  levels: [64 / 48, 256 / 48, 1024 / 48].map((msPerColumn) => ({
    msPerColumn,
    columns: Math.ceil(DEMO_DURATION_MS / msPerColumn),
    tileColumns: TILE_COLUMNS,
    tileCount: Math.ceil(DEMO_DURATION_MS / msPerColumn / TILE_COLUMNS),
  })),
};

/** 确定性 hash → [0,1) */
function hash01(n: number): number {
  let x = (n ^ 0x9e3779b9) >>> 0;
  x = Math.imul(x ^ (x >>> 16), 0x21f0aaad);
  x = Math.imul(x ^ (x >>> 15), 0x735a2d97);
  x ^= x >>> 15;
  return (x >>> 0) / 4294967296;
}

function smooth(t: number): number {
  return t * t * (3 - 2 * t);
}

/** 一维值噪声（按 100ms 格） */
function noise1(tMs: number, seed: number): number {
  const cell = tMs / 100;
  const i = Math.floor(cell);
  const f = smooth(cell - i);
  const a = hash01(i * 374761393 + seed * 668265263);
  const b = hash01((i + 1) * 374761393 + seed * 668265263);
  return a + (b - a) * f;
}

/** “语音”能量包络：0~1， bursts 模拟说话节奏 */
export function speechEnvelope(tMs: number): number {
  const slow = noise1(tMs, 7); // 句级起伏
  const fast = noise1(tMs, 13); // 音节级
  const gate = slow > 0.42 ? 1 : 0.12; // 句间停顿
  return gate * (0.25 + 0.75 * fast) * (0.5 + 0.5 * slow);
}

/** 某时刻的基频轨迹（Hz），模拟语调 */
export function pitchAt(tMs: number): number {
  return 140 + 120 * noise1(tMs, 29) + 40 * Math.sin(tMs / 700);
}

/**
 * 生成一列频谱能量（0~255，对数刻度感）。
 * 直接由能量模型生成，不是对音频做 FFT。
 */
function columnEnergy(tMs: number, out: Uint8Array): void {
  const env = speechEnvelope(tMs);
  const pitch = pitchAt(tMs);
  const maxBin = SPECTRUM_BINS;
  for (let b = 0; b < maxBin; b++) {
    // 频率轴：原版线性 FFT bin，46.875Hz 间隔（48kHz、1024点）
    const f = (b * SPECTRUM_SAMPLE_RATE) / (maxBin * 2);
    let v = 0;
    // 谐波
    for (let h = 1; h <= 6; h++) {
      const fh = pitch * h;
      const d = Math.abs(f - fh) / (fh * 0.06 + 8);
      v += Math.exp(-d * d) * (1 / h);
    }
    // 高频气声 + 底噪
    v += 0.10 * noise1(tMs + b * 37, 91) * (f > 2000 ? 1 : 0.3);
    v += 0.05;
    v *= env;
    out[b] = Math.max(0, Math.min(255, Math.round(Math.pow(v, 0.6) * 255)));
  }
}

const tileCache = new Map<string, Uint8Array>();

export function getSpectrumTile(levelIndex: number, tileIndex: number): Uint8Array {
  const key = `${levelIndex}:${tileIndex}`;
  const hit = tileCache.get(key);
  if (hit) return hit;
  const level = SPECTRUM_MANIFEST.levels[levelIndex];
  const data = new Uint8Array(level.tileColumns * SPECTRUM_BINS);
  const col = new Uint8Array(SPECTRUM_BINS);
  for (let c = 0; c < level.tileColumns; c++) {
    const globalCol = tileIndex * level.tileColumns + c;
    const tMs = globalCol * level.msPerColumn;
    if (tMs >= SPECTRUM_MANIFEST.durationMs) break;
    columnEnergy(tMs, col);
    // 列优先存储
    data.set(col, c * SPECTRUM_BINS);
  }
  tileCache.set(key, data);
  return data;
}

/** 关键帧：约每 2 秒一个，带确定性抖动 */
export function getKeyframes(): number[] {
  const out: number[] = [];
  let t = 0;
  let i = 0;
  while (t < DEMO_DURATION_MS) {
    out.push(Math.round(t));
    t += 1800 + hash01(i * 977) * 900;
    i++;
  }
  return out;
}

/** mock 定位音频：48kHz 双声道交错 Float32，由包络+基频合成，可试听 */
export function getAudioSegment(startMs: number, endMs: number): AudioSegment {
  const frames = Math.max(1, Math.round(((endMs - startMs) / 1000) * AUDIO_SAMPLE_RATE));
  const samples = new Float32Array(frames * AUDIO_CHANNELS);
  for (let i = 0; i < frames; i++) {
    const tMs = startMs + (i / AUDIO_SAMPLE_RATE) * 1000;
    const env = speechEnvelope(tMs);
    const f0 = pitchAt(tMs);
    const t = tMs / 1000;
    let value = 0;
    value += Math.sin(2 * Math.PI * f0 * t) * 0.5;
    value += Math.sin(2 * Math.PI * f0 * 2 * t) * 0.25;
    value += Math.sin(2 * Math.PI * f0 * 3 * t) * 0.12;
    value += (hash01(i * 31) - 0.5) * 0.12; // 气声
    value *= env * 0.6;
    samples[i * AUDIO_CHANNELS] = value;
    samples[i * AUDIO_CHANNELS + 1] = value * 0.92;
  }
  return { samples, sampleRate: AUDIO_SAMPLE_RATE, channels: AUDIO_CHANNELS };
}
