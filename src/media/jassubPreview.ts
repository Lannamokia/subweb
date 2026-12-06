/**
 * JASSUB（libass WASM）预览封装。
 *
 * 坐标策略：
 * - 脚本/存储坐标固定为 ASS 的 PlayResX/PlayResY，绝不改成 HLS 档位分辨率；
 * - 渲染尺寸由视频内容矩形（扣除 letterbox/pillarbox）× devicePixelRatio 计算；
 * - 直接使用 JASSUB 2.5.x renderer 的 _resizeCanvas(renderW, renderH, playResX, playResY)，
 *   将 render/storage 分离，避免 public manualRender 把画布比例与 PlayRes 绑死；
 * - 所有位置 override（\pos/\move/\org/\clip/\p 等）仍由 libass 按 PlayRes 解析和缩放。
 */
import JASSUB from 'jassub';
import workerUrl from 'jassub/dist/worker/worker.js?worker&url';
import wasmUrl from 'jassub/dist/wasm/jassub-worker.wasm?url';
import modernWasmUrl from 'jassub/dist/wasm/jassub-worker-modern.wasm?url';
import wasmWorkerUrl from 'jassub/dist/wasm/jassub-worker.js?url';
import modernWasmWorkerUrl from 'jassub/dist/wasm/jassub-worker-modern.js?url';
import defaultFontUrl from 'jassub/dist/default.woff2?url';
import type { PlayRes } from '../utils/previewAss';

interface RendererApi {
  setTrack(content: string): Promise<void>;
  freeTrack(): Promise<void>;
  _resizeCanvas(width: number, height: number, storageWidth: number, storageHeight: number): Promise<void>;
  _draw(time: number, repaint?: boolean): Promise<void>;
  _drawCapture(time: number): Promise<{ data: Uint8ClampedArray; width: number; height: number } | undefined>;
}

interface CaptureResult {
  data: Uint8ClampedArray;
  width: number;
  height: number;
}

export interface PreviewLayout {
  containerWidth: number;
  containerHeight: number;
  contentX: number;
  contentY: number;
  contentWidth: number;
  contentHeight: number;
  renderWidth: number;
  renderHeight: number;
  playResX: number;
  playResY: number;
  devicePixelRatio: number;
  intrinsicWidth: number;
  intrinsicHeight: number;
}

export class JassubPreview {
  private readonly container: HTMLElement;
  private readonly canvas: HTMLCanvasElement;
  private readonly playRes: PlayRes;
  private readonly getIntrinsic: () => { width: number; height: number } | null;
  private instance: JASSUB | null = null;
  private renderer: RendererApi | null = null;
  private readyPromise: Promise<void> | null = null;
  private disposed = false;
  private dprOverride: number | null = null;
  private lastTimeMs = 0;
  private drawing = false;
  private pendingTime: number | null = null;
  private pendingRepaint = false;
  private drawTimer: number | null = null;
  private resizeObserver: ResizeObserver | null = null;
  private layout: PreviewLayout;
  private readonly onDiagnostic?: (message: string) => void;

  constructor(options: {
    container: HTMLElement;
    ass: string;
    playRes: PlayRes;
    fonts?: Uint8Array[];
    getIntrinsic?: () => { width: number; height: number } | null;
    onDiagnostic?: (message: string) => void;
  }) {
    this.container = options.container;
    this.playRes = options.playRes;
    this.getIntrinsic = options.getIntrinsic ?? (() => null);
    this.onDiagnostic = options.onDiagnostic;
    this.canvas = document.createElement('canvas');
    this.canvas.className = 'jassub-canvas';
    this.canvas.dataset.testid = 'jassub-canvas';
    this.canvas.style.position = 'absolute';
    this.canvas.style.pointerEvents = 'none';
    this.canvas.style.zIndex = '2';
    this.container.appendChild(this.canvas);
    this.layout = this.computeLayout();
    this.applyLayout();
    this.readyPromise = this.init(options.ass, options.fonts ?? []);
  }

  private init(ass: string, fonts: Uint8Array[]): Promise<void> {
    return (async () => {
      this.instance = new JASSUB({
        canvas: this.canvas,
        subContent: ass,
        workerUrl,
        wasmUrl,
        modernWasmUrl,
        wasmWorkerUrl,
        modernWasmWorkerUrl,
        fonts,
        availableFonts: { 'liberation sans': defaultFontUrl },
        defaultFont: 'liberation sans',
        queryFonts: false,
        prescaleFactor: 1,
        maxRenderHeight: 2160,
      });
      // 先断开 JASSUB 自己的 ResizeObserver，避免它在 ready 前后用 0×0/300×150
      // 重排我们的内容矩形；尺寸完全由 refreshLayout 控制。
      this.instance._ro.disconnect();
      await this.instance.ready;
      if (this.disposed) {
        await this.instance.destroy().catch(() => undefined);
        return;
      }
      // JASSUB 的自动 ResizeObserver 会按 PlayRes 宽高比重新推导内容框；
      // 我们已经在视频内容矩形上独立计算，因此断开它，统一由 refreshLayout 控制。
      this.renderer = this.instance.renderer as unknown as RendererApi;
      this.installResizeObservers();
      await this.resize(true);
      this.layoutDiagnostics();
    })();
  }

  get ready(): Promise<void> {
    return this.readyPromise ?? Promise.resolve();
  }

  get diagnostics(): string[] {
    const diagnostics = [...this.playRes.diagnostics];
    const intrinsic = this.getIntrinsic();
    if (intrinsic && intrinsic.width > 0 && intrinsic.height > 0) {
      const videoAspect = intrinsic.width / intrinsic.height;
      const scriptAspect = this.playRes.x / this.playRes.y;
      if (Math.abs(videoAspect - scriptAspect) > 0.02) {
        diagnostics.push(
          `PlayRes ${this.playRes.x}×${this.playRes.y} 与视频内容比例不一致；libass 仍按 PlayRes 存储坐标缩放`,
        );
      }
    }
    return diagnostics;
  }

  private layoutDiagnostics(): void {
    if (!this.onDiagnostic) return;
    for (const diagnostic of this.diagnostics) {
      this.onDiagnostic(diagnostic);
    }
  }

  private installResizeObservers(): void {
    const refresh = () => {
      this.refreshLayout().catch(() => undefined);
    };
    this.resizeObserver = new ResizeObserver(refresh);
    this.resizeObserver.observe(this.container);
    window.addEventListener('resize', refresh);
    this.cleanupResize = () => {
      this.resizeObserver?.disconnect();
      window.removeEventListener('resize', refresh);
    };
  }

  private cleanupResize: () => void = () => undefined;

  private computeLayout(): PreviewLayout {
    const containerWidth = Math.max(1, this.container.clientWidth);
    const containerHeight = Math.max(1, this.container.clientHeight);
    const intrinsic = this.getIntrinsic();
    const intrinsicWidth = intrinsic && intrinsic.width > 0 ? intrinsic.width : this.playRes.x;
    const intrinsicHeight = intrinsic && intrinsic.height > 0 ? intrinsic.height : this.playRes.y;
    const scale = Math.min(containerWidth / intrinsicWidth, containerHeight / intrinsicHeight);
    const contentWidth = Math.max(1, intrinsicWidth * scale);
    const contentHeight = Math.max(1, intrinsicHeight * scale);
    const dpr = this.dprOverride ?? window.devicePixelRatio ?? 1;
    return {
      containerWidth,
      containerHeight,
      contentX: (containerWidth - contentWidth) / 2,
      contentY: (containerHeight - contentHeight) / 2,
      contentWidth,
      contentHeight,
      renderWidth: Math.max(1, Math.round(contentWidth * dpr)),
      renderHeight: Math.max(1, Math.round(contentHeight * dpr)),
      playResX: this.playRes.x,
      playResY: this.playRes.y,
      devicePixelRatio: dpr,
      intrinsicWidth,
      intrinsicHeight,
    };
  }

  private applyLayout(): void {
    this.canvas.style.left = `${this.layout.contentX}px`;
    this.canvas.style.top = `${this.layout.contentY}px`;
    this.canvas.style.width = `${this.layout.contentWidth}px`;
    this.canvas.style.height = `${this.layout.contentHeight}px`;
  }

  /** Recompute content rect after CSS/DPR/video metadata/ABR changes. */
  async refreshLayout(): Promise<void> {
    if (this.disposed || !this.renderer) return;
    const next = this.computeLayout();
    const changed =
      next.renderWidth !== this.layout.renderWidth ||
      next.renderHeight !== this.layout.renderHeight ||
      next.contentX !== this.layout.contentX ||
      next.contentY !== this.layout.contentY ||
      next.contentWidth !== this.layout.contentWidth ||
      next.contentHeight !== this.layout.contentHeight ||
      next.devicePixelRatio !== this.layout.devicePixelRatio ||
      next.intrinsicWidth !== this.layout.intrinsicWidth ||
      next.intrinsicHeight !== this.layout.intrinsicHeight;
    this.layout = next;
    this.applyLayout();
    if (changed) {
      await this.resize(true);
    }
  }

  private async resize(repaint: boolean): Promise<void> {
    if (!this.renderer) return;
    await this.renderer._resizeCanvas(
      this.layout.renderWidth,
      this.layout.renderHeight,
      this.layout.playResX,
      this.layout.playResY,
    );
    await this.drawNow(this.lastTimeMs, repaint);
  }

  /** Update the whole ASS track after edits (debounced by the caller). */
  async setAss(ass: string): Promise<void> {
    if (this.disposed || !this.renderer) return;
    await this.renderer.freeTrack();
    await this.renderer.setTrack(ass);
    await this.drawNow(this.lastTimeMs, true);
  }

  /** Draw at a media time in milliseconds. Coalesces bursts to one render queue. */
  draw(timeMs: number, repaint = false): void {
    if (this.disposed) return;
    this.lastTimeMs = timeMs;
    this.pendingTime = timeMs;
    this.pendingRepaint ||= repaint;
    if (this.drawTimer !== null) return;
    this.drawTimer = window.requestAnimationFrame(() => {
      this.drawTimer = null;
      void this.flushDraw();
    });
  }

  private async flushDraw(): Promise<void> {
    if (this.drawing || this.disposed) return;
    this.drawing = true;
    try {
      while (this.pendingTime !== null && !this.disposed) {
        const time = this.pendingTime;
        const repaint = this.pendingRepaint;
        this.pendingTime = null;
        this.pendingRepaint = false;
        await this.drawNow(time, repaint);
      }
    } finally {
      this.drawing = false;
    }
  }

  private async drawNow(timeMs: number, repaint: boolean): Promise<void> {
    if (!this.renderer || this.disposed) return;
    await this.renderer._draw(timeMs / 1000, repaint);
  }

  /** Test helper: render and return the raw RGBA frame at the render resolution. */
  async capture(timeMs: number): Promise<CaptureResult | null> {
    if (!this.renderer || this.disposed) return null;
    const result = await this.renderer._drawCapture(timeMs / 1000);
    return result ?? null;
  }

  /** Test helper to emulate devicePixelRatio changes. */
  setDevicePixelRatio(dpr: number | null): void {
    this.dprOverride = dpr;
    void this.refreshLayout();
  }

  getLayout(): PreviewLayout {
    return { ...this.layout };
  }

  async destroy(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    if (this.drawTimer !== null) window.cancelAnimationFrame(this.drawTimer);
    this.cleanupResize();
    const instance = this.instance;
    this.instance = null;
    this.renderer = null;
    if (instance) {
      await instance.destroy().catch(() => undefined);
    }
    this.canvas.remove();
  }
}
