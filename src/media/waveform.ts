/**
 * 波形峰值计算与有界瓦片提供者。
 *
 * - computePeaks：从 PCM 段计算每列 min/max（纯函数，可单测）；
 * - 瓦片按固定时长（默认 5s）切分，带 LRU 缓存，绝不一次加载整段音频；
 * - mock：用合成 PCM 段；remote：复用已鉴权的 /audio PCM range 接口（有界）；
 * - 多声道交错 PCM 先平均 mixdown 成单声道再做峰值计算，未来后端波形瓦片端点
 *   （见 docs/FRONTEND_BACKEND_HANDOFF.md）可无缝替换。
 */
import type { EditorService } from '../services/api';
import { mixdownToMono } from './audioPcm';

export interface WaveformPeaks {
  /** 每列最小值（-1..1） */
  min: Float32Array;
  /** 每列最大值（-1..1） */
  max: Float32Array;
}

export const WAVEFORM_TILE_MS = 5000;
export const WAVEFORM_TILE_COLUMNS = 512;
const MAX_CACHED_TILES = 64;

/** 把 PCM 样本折叠成 columns 列 min/max 峰值。 */
export function computePeaks(samples: Float32Array, columns: number): WaveformPeaks {
  const min = new Float32Array(columns);
  const max = new Float32Array(columns);
  if (samples.length === 0 || columns <= 0) return { min, max };
  const perColumn = samples.length / columns;
  for (let c = 0; c < columns; c += 1) {
    const from = Math.floor(c * perColumn);
    const to = Math.min(samples.length, Math.max(from + 1, Math.floor((c + 1) * perColumn)));
    let lo = Infinity;
    let hi = -Infinity;
    for (let i = from; i < to; i += 1) {
      const v = samples[i];
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
    if (lo === Infinity) {
      lo = 0;
      hi = 0;
    }
    min[c] = Math.max(-1, Math.min(1, lo));
    max[c] = Math.max(-1, Math.min(1, hi));
  }
  return { min, max };
}

export interface WaveformTile {
  startMs: number;
  durationMs: number;
  /** Mono mixdown used for min/max peaks. */
  samples: Float32Array;
  sampleRate?: number;
}

/**
 * 有界波形瓦片源：按 5s/瓦片懒加载并缓存（LRU）。
 * 单个瓦片只请求 WAVEFORM_TILE_MS 的 PCM，不会拉取整段音频。
 */
export class WaveformProvider {
  private cache = new Map<number, WaveformTile>();
  private pending = new Set<number>();

  constructor(private service: EditorService) {}

  /** 同步取缓存；未命中时触发异步加载并返回 null。 */
  getTile(tileIndex: number, onReady: () => void): WaveformTile | null {
    const hit = this.cache.get(tileIndex);
    if (hit) {
      // LRU：移动到末尾
      this.cache.delete(tileIndex);
      this.cache.set(tileIndex, hit);
      return hit;
    }
    if (this.pending.has(tileIndex) || tileIndex < 0) return null;
    this.pending.add(tileIndex);
    const startMs = tileIndex * WAVEFORM_TILE_MS;
    void this.service
      .getAudioSegment(startMs, startMs + WAVEFORM_TILE_MS)
      .then((segment) => {
        this.cache.set(tileIndex, {
          samples: mixdownToMono(segment.samples, segment.channels),
          startMs,
          durationMs: WAVEFORM_TILE_MS,
          sampleRate: segment.sampleRate,
        });
        while (this.cache.size > MAX_CACHED_TILES) {
          const oldest = this.cache.keys().next().value;
          if (oldest === undefined) break;
          this.cache.delete(oldest);
        }
        this.pending.delete(tileIndex);
        onReady();
      })
      .catch(() => {
        this.pending.delete(tileIndex);
      });
    return null;
  }

  clear(): void {
    this.cache.clear();
    this.pending.clear();
  }
}
