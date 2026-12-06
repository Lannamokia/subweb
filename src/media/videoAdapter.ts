/**
 * 视频播放器适配器接口 + 演示实现。
 *
 * remote 模式由 VideoPanel 使用 hls.js/Safari 原生 HLS 播放后端媒体，并用
 * JASSUB(libass WASM) 渲染完整 ASS；mock 模式使用 DemoVideoAdapter 绘制明确的
 * “演示画面”。
 */
import type { MediaStatus, SubtitleLine } from '../types';

export interface VideoAdapter {
  readonly kind: string;
  attach(canvas: HTMLCanvasElement): void;
  detach(): void;
  drawFrame(timeMs: number): void;
}

export class DemoVideoAdapter implements VideoAdapter {
  readonly kind = 'demo';
  private canvas: HTMLCanvasElement | null = null;
  private ctx: CanvasRenderingContext2D | null = null;
  private getLines: () => SubtitleLine[] = () => [];
  private media: MediaStatus | null = null;

  setLineProvider(provider: () => SubtitleLine[]): void {
    this.getLines = provider;
  }

  setMedia(media: MediaStatus | null): void {
    this.media = media;
  }

  attach(canvas: HTMLCanvasElement): void {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
  }

  detach(): void {
    this.canvas = null;
    this.ctx = null;
  }

  drawFrame(timeMs: number): void {
    const { canvas, ctx } = this;
    if (!canvas || !ctx) return;
    const w = canvas.width;
    const h = canvas.height;
    if (w === 0 || h === 0) return;

    // 演示场景：渐变天空 + 移动的光斑 + 地面，明确标注非真实媒体
    const t = timeMs / 1000;
    const g = ctx.createLinearGradient(0, 0, 0, h);
    g.addColorStop(0, '#1a2744');
    g.addColorStop(0.6, '#2d3a5e');
    g.addColorStop(1, '#141b2e');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, w, h);

    // 远处山形
    ctx.fillStyle = '#10182b';
    ctx.beginPath();
    ctx.moveTo(0, h * 0.75);
    for (let x = 0; x <= w; x += 40) {
      ctx.lineTo(x, h * 0.75 - Math.sin(x / 140 + 1) * h * 0.06 - Math.sin(x / 61) * h * 0.03);
    }
    ctx.lineTo(w, h);
    ctx.lineTo(0, h);
    ctx.fill();

    // 移动光斑（模拟镜头运动）
    const cx = w * (0.3 + 0.2 * Math.sin(t / 6));
    const cy = h * (0.35 + 0.08 * Math.cos(t / 4));
    const rg = ctx.createRadialGradient(cx, cy, 0, cx, cy, h * 0.35);
    rg.addColorStop(0, 'rgba(255, 214, 140, 0.35)');
    rg.addColorStop(1, 'rgba(255, 214, 140, 0)');
    ctx.fillStyle = rg;
    ctx.fillRect(0, 0, w, h);

    // 星星
    ctx.fillStyle = 'rgba(255,255,255,0.5)';
    for (let i = 0; i < 40; i++) {
      const sx = ((i * 137.5) % 100) / 100 * w;
      const sy = ((i * 61.8) % 45) / 100 * h;
      const tw = 0.4 + 0.6 * Math.abs(Math.sin(t * 1.5 + i));
      ctx.globalAlpha = tw * 0.6;
      ctx.fillRect(sx, sy, 2, 2);
    }
    ctx.globalAlpha = 1;

    // 演示水印
    ctx.fillStyle = 'rgba(255,255,255,0.55)';
    ctx.font = `${Math.max(11, h * 0.028)}px sans-serif`;
    ctx.textAlign = 'left';
    ctx.fillText('演示画面 · 无真实媒体（等待后端 HLS）', 12, 22);

    // 时间码
    const fps = this.media?.fps ?? 23.976;
    const totalSec = Math.floor(timeMs / 1000);
    const hh = Math.floor(totalSec / 3600);
    const mm = Math.floor((totalSec % 3600) / 60);
    const ss = totalSec % 60;
    const ff = Math.floor(((timeMs % 1000) / 1000) * fps);
    ctx.textAlign = 'right';
    ctx.fillText(
      `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}.${String(ff).padStart(2, '0')}`,
      w - 12,
      22,
    );

    // 简易字幕预览：当前时间的非注释行（对齐 2=底部居中，8=顶部居中）
    const lines = this.getLines().filter(
      (l) => !l.comment && l.startMs <= timeMs && timeMs < l.endMs,
    );
    ctx.textAlign = 'center';
    for (const line of lines) {
      const text = line.text.replace(/\{[^}]*\}/g, '').replace(/\\N/g, '\n');
      const isTop = line.style === '旁白';
      const fontSize = Math.max(13, h * (isTop ? 0.045 : 0.05));
      ctx.font = `${isTop ? 'bold ' : ''}${fontSize}px "Source Han Sans SC", "Noto Sans CJK SC", sans-serif`;
      const y = isTop ? h * 0.12 : h * 0.88;
      const rows = text.split('\n');
      rows.forEach((row, i) => {
        const yy = isTop ? y + i * fontSize * 1.25 : y - (rows.length - 1 - i) * fontSize * 1.25;
        ctx.lineWidth = Math.max(2, fontSize / 12);
        ctx.strokeStyle = 'rgba(0,0,0,0.85)';
        ctx.strokeText(row, w / 2, yy);
        ctx.fillStyle = line.style === '剧中字' ? '#ffd75e' : '#ffffff';
        ctx.fillText(row, w / 2, yy);
      });
    }
  }
}

export const demoVideoAdapter = new DemoVideoAdapter();
