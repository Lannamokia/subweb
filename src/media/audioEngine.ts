/**
 * 选区音频引擎（Web Audio + mock/remote PCM）。
 * 对应规划 6 节“定位音频”：播放选区、当前行、前后 500ms、首尾 500ms、到结尾。
 * getAudioSegment 返回交错 Float32 与真实 sampleRate/channels；这里按元数据
 * 创建多声道 AudioBuffer 并去交错，不再固定 16 kHz 单声道。
 * 播放选区前会暂停 HLS 视频，避免视频 AAC 与定位音频同时发声。
 */
import { useEditorStore } from '../store/editorStore';
import type { AudioSegment } from '../services/api';
import { getEditorService } from '../services/service';
import { playback } from './playback';
import { deinterleave } from './audioPcm';

class AudioEngine {
  private ctx: AudioContext | null = null;
  private source: AudioBufferSourceNode | null = null;
  private gain: GainNode | null = null;
  private playingUntil = 0;
  private raf = 0;
  private basePosMs = 0;
  private baseCtxTime = 0;

  private ensureCtx(): AudioContext {
    if (!this.ctx) {
      this.ctx = new AudioContext();
      this.gain = this.ctx.createGain();
      this.gain.connect(this.ctx.destination);
    }
    if (this.ctx.state === 'suspended') void this.ctx.resume();
    return this.ctx;
  }

  get isPlaying(): boolean {
    return this.source !== null;
  }

  /** 播放 [startMs, endMs) 选区；超过 60s 的选区截断并提示 */
  async playRange(startMs: number, endMs: number): Promise<void> {
    const store = useEditorStore.getState();
    if (!store.media || store.media.state !== 'ready') {
      store.toast('error', '媒体尚未就绪，无法播放选区音频');
      return;
    }
    playback.pause();
    this.stop();
    let end = endMs;
    if (end - startMs > 60_000) {
      end = startMs + 60_000;
      store.toast('info', '选区过长，仅播放前 60 秒');
    }
    if (end <= startMs) return;
    let segment: AudioSegment;
    try {
      segment = await getEditorService().getAudioSegment(startMs, end);
    } catch (err) {
      store.toast('error', err instanceof Error ? `音频加载失败：${err.message}` : '音频加载失败');
      return;
    }
    const ctx = this.ensureCtx();
    const channelData = deinterleave(segment.samples, segment.channels);
    const frames = channelData[0]?.length ?? 0;
    if (!frames) return;
    const buffer = ctx.createBuffer(segment.channels, frames, segment.sampleRate);
    for (let channel = 0; channel < segment.channels; channel += 1) {
      buffer.getChannelData(channel).set(channelData[channel]);
    }
    const src = ctx.createBufferSource();
    src.buffer = buffer;
    if (this.gain) {
      this.gain.gain.value = useEditorStore.getState().prefs.volume;
    }
    src.connect(this.gain!);
    src.onended = () => {
      if (this.source === src) {
        this.source = null;
        cancelAnimationFrame(this.raf);
      }
    };
    this.source = src;
    this.basePosMs = startMs;
    this.baseCtxTime = performance.now();
    this.playingUntil = end;
    src.start();
    this.trackPlayhead();
  }

  private trackPlayhead = (): void => {
    if (!this.source) return;
    const pos = this.basePosMs + (performance.now() - this.baseCtxTime);
    useEditorStore.getState().setVideoTime(Math.min(pos, this.playingUntil));
    this.raf = requestAnimationFrame(this.trackPlayhead);
  };

  stop(): void {
    if (this.source) {
      try {
        this.source.onended = null;
        this.source.stop();
      } catch {
        /* already stopped */
      }
      this.source = null;
    }
    cancelAnimationFrame(this.raf);
  }

  setVolume(v: number): void {
    if (this.gain) this.gain.gain.value = v;
  }

  // —— 规划快捷键表对应的播放动作 ——
  private selection(): { startMs: number; endMs: number } | null {
    const s = useEditorStore.getState();
    const line = s.lines.find((l) => l.id === s.selection.activeId);
    return line ? { startMs: line.startMs, endMs: line.endMs } : null;
  }

  playSelection(): void {
    const sel = this.selection();
    if (sel) void this.playRange(sel.startMs, sel.endMs);
  }

  playCurrentLine(): void {
    this.playSelection();
  }

  playBefore500(): void {
    const sel = this.selection();
    if (sel) void this.playRange(Math.max(0, sel.startMs - 500), sel.startMs);
  }

  playAfter500(): void {
    const sel = this.selection();
    if (sel) {
      const duration = useEditorStore.getState().media?.durationMs ?? sel.endMs + 500;
      void this.playRange(sel.endMs, Math.min(duration, sel.endMs + 500));
    }
  }

  playFirst500(): void {
    const sel = this.selection();
    if (sel) void this.playRange(sel.startMs, Math.min(sel.endMs, sel.startMs + 500));
  }

  playLast500(): void {
    const sel = this.selection();
    if (sel) void this.playRange(Math.max(sel.startMs, sel.endMs - 500), sel.endMs);
  }

  playToEnd(): void {
    const sel = this.selection();
    const duration = useEditorStore.getState().media?.durationMs;
    if (sel && duration) void this.playRange(sel.startMs, duration);
  }
}

export const audioEngine = new AudioEngine();
