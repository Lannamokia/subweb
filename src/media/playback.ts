/**
 * 播放控制器：mock 演示画面与 remote HLS <video> 共用的主时钟。
 * 绑定 video 后读取 video.currentTime；未绑定视频时使用虚拟播放时钟。
 */
import { useEditorStore } from '../store/editorStore';
import type { VideoAdapter } from './videoAdapter';

class PlaybackController {
  private adapter: VideoAdapter | null = null;
  private video: HTMLVideoElement | null = null;
  private raf = 0;
  private playing = false;
  private basePosMs = 0;
  private baseCtxTime = 0;

  attach(adapter: VideoAdapter): void {
    this.adapter = adapter;
    this.draw();
  }

  attachVideo(video: HTMLVideoElement | null): void {
    this.video = video;
    if (video) {
      const time = useEditorStore.getState().videoTimeMs;
      if (time > 0 && Number.isFinite(video.duration)) {
        video.currentTime = Math.min(time / 1000, video.duration || time / 1000);
      }
    }
    this.draw();
  }

  get isPlaying(): boolean {
    return this.playing;
  }

  getTimeMs(): number {
    const video = this.video;
    if (video && !video.paused && !video.ended) {
      return video.currentTime * 1000;
    }
    if (this.playing) {
      return this.basePosMs + (performance.now() - this.baseCtxTime);
    }
    return useEditorStore.getState().videoTimeMs;
  }

  play(): void {
    if (this.playing) return;
    this.playing = true;
    this.basePosMs = useEditorStore.getState().videoTimeMs;
    this.baseCtxTime = performance.now();
    if (this.video) {
      this.video.currentTime = this.basePosMs / 1000;
      void this.video.play().catch(() => {
        this.pause();
      });
    }
    useEditorStore.getState().setPlaying(true);
    this.tick();
  }

  pause(): void {
    if (!this.playing) return;
    const pos = this.getTimeMs();
    this.playing = false;
    cancelAnimationFrame(this.raf);
    this.video?.pause();
    useEditorStore.getState().setPlaying(false);
    useEditorStore.getState().setVideoTime(pos);
    this.draw();
  }

  toggle(): void {
    if (this.playing) this.pause();
    else this.play();
  }

  seek(ms: number): void {
    const duration = useEditorStore.getState().media?.durationMs ?? 0;
    const pos = Math.max(0, Math.min(duration, ms));
    if (this.playing) {
      this.basePosMs = pos;
      this.baseCtxTime = performance.now();
    }
    if (this.video && Number.isFinite(this.video.duration)) {
      this.video.currentTime = Math.min(pos / 1000, this.video.duration);
    }
    useEditorStore.getState().setVideoTime(pos);
    this.draw();
  }

  stepFrame(direction: -1 | 1): void {
    const fps = useEditorStore.getState().media?.fps ?? 23.976;
    this.seek(this.getTimeMs() + (direction * 1000) / fps);
  }

  private tick = (): void => {
    if (!this.playing) return;
    const pos = this.getTimeMs();
    const duration = useEditorStore.getState().media?.durationMs ?? 0;
    if ((this.video?.ended ?? false) || (duration > 0 && pos >= duration)) {
      this.pause();
      return;
    }
    useEditorStore.getState().setVideoTime(pos);
    this.draw();
    this.raf = requestAnimationFrame(this.tick);
  };

  private draw(): void {
    this.adapter?.drawFrame(useEditorStore.getState().videoTimeMs);
  }
}

export const playback = new PlaybackController();
