/**
 * 音频面板（频谱/波形，Canvas 双层：底层数据 + 顶层标记/播放头）。
 *
 * - 频谱瓦片由后端 RustFFT 预生成（mock 为确定性数据），浏览器不做 FFT；
 * - 波形为 min/max 峰值（computePeaks），按 5s 有界瓦片懒加载 + LRU 缓存，
 *   与频谱共享缩放、滚动、选区与播放头；
 * - 顶部时间标尺（独立命中区域）：点击/拖动只移动播放头（seek 视频），
 *   绝不修改当前行起止；刻度随缩放自适应（100ms…10min，见 utils/ruler.ts）；
 * - 频谱/波形 body：左键按住拖动 = 快速选区（按下点为起点、拖动实时更新终点、
 *   反向拖动交换起止）；红/蓝头尾竖线可拖动；Shift 吸附关键帧、Ctrl 整体平移、
 *   Alt 拖动多行；当前行频谱转换为橙色，拖动时高亮/竖线/编辑框实时同步，
 *   拖到边缘自动滚动；pointerup 一次性合并提交，pointercancel 恢复原值；
 * - 中键让视频跳到点击时间；滚轮滚动、Ctrl+滚轮缩放。
 */
import { useEffect, useRef } from 'react';
import { playback } from '../media/playback';
import { audioEngine } from '../media/audioEngine';
import { getEditorService } from '../services/service';
import type { SpectrumManifest } from '../types';
import { useEditorStore } from '../store/editorStore';
import { getKeyframesSync } from '../store/commands';
import { computeRulerScale } from '../utils/ruler';
import { WAVEFORM_TILE_MS, WaveformProvider } from '../media/waveform';
import { ICY_BLUE_PALETTE, resampleSpectrumColumn } from '../media/spectrumRender';
import {
  ACTIVE_BOUNDARY_WIDTH,
  ACTIVE_END_COLOR,
  ACTIVE_START_COLOR,
  BOUNDARY_END_COLOR,
  BOUNDARY_START_COLOR,
  BOUNDARY_WIDTH,
  RANGE_FILL_NORMAL,
  RANGE_FILL_SELECTED,
  buildSubtitleRangeLayers,
  paintBoundaryLines,
  paintRangeBands,
  uniqueBoundaryTimes,
} from './spectrumRanges';

export const RULER_H = 18;

type DragState =
  | { mode: 'scrub'; pointerId: number }
  | {
      mode: 'edge';
      lineId: string;
      edge: 'start' | 'end';
      origStart: number;
      origEnd: number;
      pointerId: number;
      moved: boolean;
    }
  | {
      mode: 'range';
      lineId: string;
      anchorMs: number;
      origStart: number;
      origEnd: number;
      pointerId: number;
      moved: boolean;
    };

const tileCanvasCache = new Map<string, HTMLCanvasElement>();

function tileCanvas(
  level: number,
  index: number,
  data: Uint8Array,
  bins: number,
  cols: number,
  height: number,
  intensity: number,
  version: string,
  tone: 'default' | 'active',
): HTMLCanvasElement {
  const key = `${version}:${level}:${index}:${height}:${intensity.toFixed(2)}:${tone}`;
  const hit = tileCanvasCache.get(key);
  if (hit) return hit;
  const c = document.createElement('canvas');
  c.width = cols;
  c.height = height;
  const ctx = c.getContext('2d')!;
  const img = ctx.createImageData(cols, height);
  for (let x = 0; x < cols; x += 1) {
    const values = resampleSpectrumColumn(data, bins, x, height);
    for (let y = 0; y < height; y += 1) {
      const t = Math.min(255, Math.floor(values[y] * intensity));
      const p = (y * cols + x) * 4;
      if (tone === 'active') {
        img.data[p] = Math.min(255, t * 1.15);
        img.data[p + 1] = t * 0.52;
        img.data[p + 2] = t * 0.1;
      } else {
        const [red, green, blue] = ICY_BLUE_PALETTE[t];
        img.data[p] = red;
        img.data[p + 1] = green;
        img.data[p + 2] = blue;
      }
      img.data[p + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  tileCanvasCache.set(key, c);
  if (tileCanvasCache.size > 240) {
    const first = tileCanvasCache.keys().next().value;
    if (first) tileCanvasCache.delete(first);
  }
  return c;
}

export function SpectrumPanel() {
  const wrapRef = useRef<HTMLDivElement>(null);
  const baseRef = useRef<HTMLCanvasElement>(null);
  const overlayRef = useRef<HTMLCanvasElement>(null);
  const manifestRef = useRef<SpectrumManifest | null>(null);
  const dragRef = useRef<DragState | null>(null);
  const baseDirty = useRef(true);
  const lastViewKey = useRef('');
  const lastSelection = useRef<object | null>(null);
  const lastLines = useRef<object | null>(null);
  const dragPointerX = useRef<number | null>(null);
  const lastDragScrollAt = useRef(0);
  const pendingTiles = useRef(new Set<string>());
  const loadedTiles = useRef(new Map<string, Uint8Array>());
  const waveformRef = useRef<WaveformProvider | null>(null);

  const mediaState = useEditorStore((state) => state.media?.state);
  const mediaAssetId = useEditorStore((state) => state.media?.assetId);
  const mediaCacheKey = useEditorStore((state) => state.media?.cacheKey);

  // 加载 manifest；上传完成、切换版本或重新转码后都要丢弃旧瓦片/波形缓存。
  useEffect(() => {
    manifestRef.current = getEditorService().getSpectrumManifest();
    loadedTiles.current.clear();
    pendingTiles.current.clear();
    waveformRef.current?.clear();
    waveformRef.current = new WaveformProvider(getEditorService());
    baseDirty.current = true;
  }, [mediaState, mediaAssetId, mediaCacheKey]);

  // 主绘制循环
  useEffect(() => {
    let raf = 0;
    const draw = () => {
      raf = requestAnimationFrame(draw);
      const store = useEditorStore.getState();
      const manifest = manifestRef.current;
      const base = baseRef.current;
      const overlay = overlayRef.current;
      const wrap = wrapRef.current;
      if (!manifest || !base || !overlay || !wrap) return;

      // 尺寸自适应
      const dpr = window.devicePixelRatio || 1;
      const w = wrap.clientWidth;
      const h = wrap.clientHeight;
      if (w === 0 || h === 0) return;
      for (const c of [base, overlay]) {
        if (c.width !== Math.floor(w * dpr) || c.height !== Math.floor(h * dpr)) {
          c.width = Math.floor(w * dpr);
          c.height = Math.floor(h * dpr);
          baseDirty.current = true;
        }
      }

      const { pxPerSec, offsetMs, intensity, autoScroll, audioView } = store.prefs;
      const visibleMs = (w / pxPerSec) * 1000;

      if (lastSelection.current !== store.selection) {
        lastSelection.current = store.selection;
        const active = store.lines.find((line) => line.id === store.selection.activeId);
        if (active) {
          const endMs = offsetMs + visibleMs;
          const marginMs = Math.min(250, visibleMs * 0.05);
          if (
            active.startMs < offsetMs + marginMs ||
            active.endMs > endMs - marginMs
          ) {
            store.setPrefs({ offsetMs: Math.max(0, active.startMs - visibleMs * 0.2) });
          }
        }
      }

      if (dragRef.current && dragPointerX.current !== null) {
        const now = performance.now();
        const elapsed = Math.min(0.05, Math.max(0, (now - lastDragScrollAt.current) / 1000));
        lastDragScrollAt.current = now;
        const rect = wrap.getBoundingClientRect();
        const edgePx = Math.min(48, w * 0.08);
        const direction = dragPointerX.current <= rect.left + edgePx
          ? -1
          : dragPointerX.current >= rect.right - edgePx
            ? 1
            : 0;
        if (direction !== 0) {
          const duration = store.media?.durationMs ?? store.lines.reduce((max, line) => Math.max(max, line.endMs), 0);
          const maxOffset = Math.max(0, duration - visibleMs);
          const nextOffset = Math.min(
            maxOffset,
            Math.max(0, offsetMs + direction * visibleMs * 0.9 * elapsed),
          );
          if (nextOffset !== offsetMs) store.setPrefs({ offsetMs: nextOffset });
        }
      }

      // 自动滚动：播放头越过 85% 处时跟进
      if (!dragRef.current && autoScroll && (store.playing || audioEngine.isPlaying)) {
        const playMs = store.videoTimeMs;
        if (playMs > offsetMs + visibleMs * 0.85 || playMs < offsetMs) {
          store.setPrefs({ offsetMs: Math.max(0, playMs - visibleMs * 0.3) });
        }
      }

      const linesChanged = lastLines.current !== store.lines;
      lastLines.current = store.lines;
      const viewKey = [
        offsetMs.toFixed(1),
        pxPerSec,
        intensity,
        audioView,
        w,
        h,
        store.selection.activeId,
        store.selection.ids.join(),
        dpr,
      ].join('|');
      if (linesChanged || viewKey !== lastViewKey.current) {
        lastViewKey.current = viewKey;
        baseDirty.current = true;
      }
      if (baseDirty.current) {
        baseDirty.current = false;
        drawBase(
          base,
          manifest,
          dpr,
          loadedTiles.current,
          pendingTiles.current,
          waveformRef.current,
          () => {
            baseDirty.current = true;
          },
        );
      }
      drawOverlay(overlay, dpr, dragRef.current);
    };
    raf = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(raf);
  }, []);

  // 交互
  useEffect(() => {
    const wrap = wrapRef.current;
    if (!wrap) return;

    const xToMs = (clientX: number): number => {
      const rect = wrap.getBoundingClientRect();
      const { pxPerSec, offsetMs } = useEditorStore.getState().prefs;
      return Math.max(
        0,
        offsetMs + ((clientX - rect.left) / rect.width) * (rect.width / pxPerSec) * 1000,
      );
    };

    const snap = (ms: number, snapOn: boolean): number => {
      if (!snapOn) return ms;
      const kfs = getKeyframesSync();
      const threshold = (10 / useEditorStore.getState().prefs.pxPerSec) * 1000;
      let best = ms;
      let bestD = threshold;
      for (const k of kfs) {
        const d = Math.abs(k - ms);
        if (d < bestD) {
          bestD = d;
          best = k;
        }
      }
      return best;
    };

    /** 拖动过程只改本地 state：紫色高亮、红/橙竖线与编辑框时间实时同步 */
    const setLineTimesLocal = (lineId: string, startMs: number, endMs: number) => {
      useEditorStore.setState((s) => ({
        lines: s.lines.map((l) => (l.id === lineId ? { ...l, startMs, endMs } : l)),
      }));
    };

    const onPointerDown = (e: PointerEvent) => {
      wrap.focus();
      dragPointerX.current = e.clientX;
      lastDragScrollAt.current = performance.now();
      const store = useEditorStore.getState();
      const rect = wrap.getBoundingClientRect();
      const y = e.clientY - rect.top;
      const ms = xToMs(e.clientX);

      // —— 顶部时间标尺：独立命中区域，只移动播放头，绝不修改行 ——
      if (y <= RULER_H) {
        if (e.button === 0 || e.button === 1) {
          e.preventDefault();
          playback.seek(ms);
          dragRef.current = { mode: 'scrub', pointerId: e.pointerId };
          wrap.setPointerCapture(e.pointerId);
        }
        return;
      }

      if (e.button === 1) {
        // 中键：视频跳到点击时间
        e.preventDefault();
        playback.seek(ms);
        return;
      }
      const active = store.lines.find((l) => l.id === store.selection.activeId);
      if (!active) return;
      const pxPerMs = store.prefs.pxPerSec / 1000;
      const startX = (active.startMs - store.prefs.offsetMs) * pxPerMs;
      const endX = (active.endMs - store.prefs.offsetMs) * pxPerMs;
      const x = e.clientX - rect.left;
      const nearStart = Math.abs(x - startX) < 7;
      const nearEnd = Math.abs(x - endX) < 7;

      if (e.button === 0) {
        if (nearStart || nearEnd) {
          // 拖动头/尾竖线
          dragRef.current = {
            mode: 'edge',
            lineId: active.id,
            edge: nearStart ? 'start' : 'end',
            origStart: active.startMs,
            origEnd: active.endMs,
            pointerId: e.pointerId,
            moved: false,
          };
        } else if (e.ctrlKey) {
          // Ctrl：整体平移（保持时长）
          const dur = active.endMs - active.startMs;
          const ns = Math.max(0, Math.round(ms));
          useEditorStore.getState().updateLines(
            [active.id],
            { startMs: ns, endMs: ns + dur },
            '移动选区',
          );
          return;
        } else {
          // 快速选区：按下点为起点，拖动实时更新终点（反向拖动交换起止）
          const anchor = Math.round(snap(ms, e.shiftKey));
          dragRef.current = {
            mode: 'range',
            lineId: active.id,
            anchorMs: anchor,
            origStart: active.startMs,
            origEnd: active.endMs,
            pointerId: e.pointerId,
            moved: false,
          };
          setLineTimesLocal(active.id, anchor, anchor);
        }
        wrap.setPointerCapture(e.pointerId);
      } else if (e.button === 2) {
        // 右键设置终点
        const t = snap(ms, e.shiftKey);
        const ne = Math.max(active.startMs + 10, Math.round(t));
        useEditorStore.getState().updateLines([active.id], { endMs: ne }, '设置终点');
        dragRef.current = {
          mode: 'edge',
          lineId: active.id,
          edge: 'end',
          origStart: active.startMs,
          origEnd: ne,
          pointerId: e.pointerId,
          moved: false,
        };
        wrap.setPointerCapture(e.pointerId);
      }
    };

    const onPointerMove = (e: PointerEvent) => {
      const drag = dragRef.current;
      if (!drag) {
        // 悬停指针反馈
        const rect = wrap.getBoundingClientRect();
        const y = e.clientY - rect.top;
        if (y <= RULER_H) {
          wrap.style.cursor = 'pointer';
        } else {
          const store = useEditorStore.getState();
          const active = store.lines.find((l) => l.id === store.selection.activeId);
          let cursor = 'crosshair';
          if (active) {
            const pxPerMs = store.prefs.pxPerSec / 1000;
            const x = e.clientX - rect.left;
            const startX = (active.startMs - store.prefs.offsetMs) * pxPerMs;
            const endX = (active.endMs - store.prefs.offsetMs) * pxPerMs;
            if (Math.abs(x - startX) < 7 || Math.abs(x - endX) < 7) cursor = 'ew-resize';
          }
          wrap.style.cursor = cursor;
        }
        return;
      }
      if (e.pointerId !== drag.pointerId) return;
      dragPointerX.current = e.clientX;
      const ms = xToMs(e.clientX);

      if (drag.mode === 'scrub') {
        // 标尺拖动：只调整播放头
        playback.seek(ms);
        return;
      }

      const store = useEditorStore.getState();
      const line = store.lines.find((l) => l.id === drag.lineId);
      if (!line) return;
      drag.moved = true;

      if (drag.mode === 'range') {
        const cur = Math.round(snap(ms, e.shiftKey));
        if (cur >= drag.anchorMs) {
          setLineTimesLocal(drag.lineId, drag.anchorMs, Math.max(drag.anchorMs + 10, cur));
        } else {
          // 反向拖动：交换起止
          setLineTimesLocal(drag.lineId, Math.min(cur, drag.anchorMs - 10), drag.anchorMs);
        }
        return;
      }

      // edge 模式
      const snapped = snap(ms, e.shiftKey);
      // Alt 拖动：同时移动所有选中行
      if (e.altKey && store.selection.ids.length > 1) {
        const delta = Math.round(snapped - (drag.edge === 'start' ? line.startMs : line.endMs));
        useEditorStore.setState((s) => ({
          lines: s.lines.map((l) =>
            s.selection.ids.includes(l.id)
              ? { ...l, startMs: Math.max(0, l.startMs + delta), endMs: Math.max(10, l.endMs + delta) }
              : l,
          ),
        }));
        return;
      }
      // Ctrl：整体平移（保持时长）
      useEditorStore.setState((s) => ({
        lines: s.lines.map((l) => {
          if (l.id !== drag.lineId) return l;
          if (e.ctrlKey) {
            const dur = drag.origEnd - drag.origStart;
            const ns = Math.max(0, Math.round(snapped - dur / 2));
            return { ...l, startMs: ns, endMs: ns + dur };
          }
          if (drag.edge === 'start') {
            return { ...l, startMs: Math.max(0, Math.min(Math.round(snapped), l.endMs - 10)) };
          }
          return { ...l, endMs: Math.max(l.startMs + 10, Math.round(snapped)) };
        }),
      }));
    };

    const onPointerUp = (e: PointerEvent) => {
      const drag = dragRef.current;
      if (!drag || e.pointerId !== drag.pointerId) return;
      dragRef.current = null;
      dragPointerX.current = null;
      if (wrap.hasPointerCapture(e.pointerId)) wrap.releasePointerCapture(e.pointerId);
      if (drag.mode === 'scrub') return;

      const store = useEditorStore.getState();
      const line = store.lines.find((l) => l.id === drag.lineId);
      if (!line) return;

      if (drag.mode === 'range') {
        if (!drag.moved) {
          // 单击：设置起点（恢复终点为拖动前的值，且起点不超过终点-10ms）
          const ns = Math.max(0, Math.min(drag.anchorMs, drag.origEnd - 10));
          store.updateLines(
            [drag.lineId],
            { startMs: ns, endMs: drag.origEnd },
            '设置起点',
          );
        } else if (line.startMs !== drag.origStart || line.endMs !== drag.origEnd) {
          // 拖选完成：一次性合并提交，绝不 pointermove 打满后端
          store.updateLines(
            [drag.lineId],
            { startMs: line.startMs, endMs: line.endMs },
            '拖动选区',
          );
        }
      } else {
        if (!drag.moved) return;
        // Alt 拖动多行：逐行提交
        if (e.altKey && store.selection.ids.length > 1) {
          for (const id of store.selection.ids) {
            const l = store.lines.find((x) => x.id === id);
            if (l) store.updateLines([id], { startMs: l.startMs, endMs: l.endMs }, '拖动边界（多行）');
          }
        } else if (line.startMs !== drag.origStart || line.endMs !== drag.origEnd) {
          store.updateLines([drag.lineId], { startMs: line.startMs, endMs: line.endMs }, '拖动边界');
        }
      }
      // 自动提交开启时立即 flush 文本草稿；关闭时保留草稿
      if (store.prefs.autoCommit) {
        store.flushPendingEdit();
      }
    };

    const onPointerCancel = (e: PointerEvent) => {
      const drag = dragRef.current;
      if (!drag || e.pointerId !== drag.pointerId) return;
      dragRef.current = null;
      dragPointerX.current = null;
      if (drag.mode === 'scrub') return;
      // 取消：恢复拖动前的起止
      useEditorStore.setState((s) => ({
        lines: s.lines.map((l) =>
          l.id === drag.lineId ? { ...l, startMs: drag.origStart, endMs: drag.origEnd } : l,
        ),
      }));
    };

    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const store = useEditorStore.getState();
      const { pxPerSec, offsetMs } = store.prefs;
      if (e.ctrlKey) {
        // 缩放（以光标为中心）
        const rect = wrap.getBoundingClientRect();
        const frac = (e.clientX - rect.left) / rect.width;
        const msAtCursor = offsetMs + frac * (rect.width / pxPerSec) * 1000;
        const factor = e.deltaY < 0 ? 1.25 : 0.8;
        const next = Math.max(5, Math.min(600, pxPerSec * factor));
        const newOffset = Math.max(0, msAtCursor - frac * (rect.width / next) * 1000);
        store.setPrefs({ pxPerSec: next, offsetMs: newOffset });
      } else {
        const delta = (e.deltaY + e.deltaX) * 1.5;
        store.setPrefs({ offsetMs: Math.max(0, offsetMs + delta), autoScroll: false });
      }
    };

    const onContextMenu = (e: MouseEvent) => e.preventDefault();

    wrap.addEventListener('pointerdown', onPointerDown);
    wrap.addEventListener('pointermove', onPointerMove);
    wrap.addEventListener('pointerup', onPointerUp);
    wrap.addEventListener('pointercancel', onPointerCancel);
    wrap.addEventListener('wheel', onWheel, { passive: false });
    wrap.addEventListener('contextmenu', onContextMenu);
    return () => {
      wrap.removeEventListener('pointerdown', onPointerDown);
      wrap.removeEventListener('pointermove', onPointerMove);
      wrap.removeEventListener('pointerup', onPointerUp);
      wrap.removeEventListener('pointercancel', onPointerCancel);
      wrap.removeEventListener('wheel', onWheel);
      wrap.removeEventListener('contextmenu', onContextMenu);
    };
  }, []);

  return (
    <div className="spectrum-panel" data-testid="spectrum-panel">
      <div
        className="spectrum-canvas-wrap"
        ref={wrapRef}
        data-focus-context="audio"
        data-testid="audio-canvas"
        tabIndex={0}
        title="标尺：点击/拖动移动播放头 ｜ body：左键拖选选区 / 拖动红橙竖线调起止 / 右键设终点 / 中键视频定位 / Ctrl+滚轮缩放 / Shift 吸附关键帧"
      >
        <canvas ref={baseRef} />
        <canvas ref={overlayRef} style={{ pointerEvents: 'none' }} />
      </div>
    </div>
  );
}

function drawBase(
  canvas: HTMLCanvasElement,
  manifest: SpectrumManifest,
  dpr: number,
  loaded: Map<string, Uint8Array>,
  pending: Set<string>,
  waveform: WaveformProvider | null,
  onTileReady: () => void,
): void {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const w = canvas.width / dpr;
  const h = canvas.height / dpr;
  const store = useEditorStore.getState();
  const { pxPerSec, offsetMs, intensity, audioView } = store.prefs;

  ctx.save();
  ctx.scale(dpr, dpr);
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, w, h);

  if (audioView === 'waveform' && waveform) {
    drawWaveformTiles(ctx, w, h, waveform, onTileReady);
  } else {
    drawSpectrumTiles(ctx, w, h, manifest, loaded, pending, intensity, onTileReady);
  }

  // All non-active subtitle ranges get a blue-gray mask. Ranges are merged and
  // selected ranges are subtracted so duplicate/paired/overlapping rows cannot
  // repeatedly stack alpha. The active row keeps the orange spectrum/waveform
  // treatment below and is intentionally excluded from these masks.
  const geometry = {
    offsetMs,
    pxPerMs: pxPerSec / 1000,
    width: w,
    top: RULER_H,
    height: h - RULER_H,
  };
  const rangeLayers = buildSubtitleRangeLayers(
    store.lines,
    store.selection.activeId,
    store.selection.ids,
  );
  paintRangeBands(ctx, rangeLayers.normal, RANGE_FILL_NORMAL, geometry);
  paintRangeBands(ctx, rangeLayers.selected, RANGE_FILL_SELECTED, geometry);

  // 波形使用橙色蒙层；频谱已在瓦片绘制阶段转换为橙色，保留原始纹理。
  const active = store.lines.find((l) => l.id === store.selection.activeId);
  if (active && audioView === 'waveform') {
    const x1 = ((active.startMs - offsetMs) / 1000) * pxPerSec;
    const x2 = ((active.endMs - offsetMs) / 1000) * pxPerSec;
    ctx.fillStyle = 'rgba(249, 115, 22, 0.3)';
    ctx.fillRect(x1, RULER_H, x2 - x1, h - RULER_H);
  }

  // 关键帧（粉色）
  ctx.strokeStyle = 'rgba(255, 60, 160, 0.55)';
  ctx.lineWidth = 1;
  for (const k of getKeyframesSync()) {
    const x = ((k - offsetMs) / 1000) * pxPerSec;
    if (x < -1 || x > w + 1) continue;
    ctx.beginPath();
    ctx.moveTo(x, RULER_H);
    ctx.lineTo(x, h);
    ctx.stroke();
  }

  // 自适应刻度尺（独立命中区域：点击/拖动只移动播放头）
  const scale = computeRulerScale(pxPerSec, offsetMs, w);
  ctx.fillStyle = 'rgba(20, 20, 30, 0.95)';
  ctx.fillRect(0, 0, w, RULER_H);
  ctx.strokeStyle = '#3d5a76';
  ctx.beginPath();
  ctx.moveTo(0, RULER_H - 0.5);
  ctx.lineTo(w, RULER_H - 0.5);
  ctx.stroke();
  ctx.strokeStyle = '#4a6a8a';
  ctx.fillStyle = '#9fd0ff';
  ctx.font = '10px sans-serif';
  ctx.textAlign = 'left';
  for (const tick of scale.ticks) {
    ctx.beginPath();
    ctx.moveTo(tick.x, tick.major ? RULER_H - 7 : RULER_H - 4);
    ctx.lineTo(tick.x, RULER_H);
    ctx.stroke();
    if (tick.label) ctx.fillText(tick.label, tick.x + 2, 11);
  }
  ctx.restore();
}

function drawSpectrumTiles(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  manifest: SpectrumManifest,
  loaded: Map<string, Uint8Array>,
  pending: Set<string>,
  intensity: number,
  onTileReady: () => void,
): void {
  const store = useEditorStore.getState();
  const { pxPerSec, offsetMs } = store.prefs;
  // 选择数据层级
  const levelIndex = pxPerSec >= 100 ? 0 : pxPerSec >= 25 ? 1 : 2;
  const level = manifest.levels[levelIndex];
  const pxPerColumn = (level.msPerColumn / 1000) * pxPerSec;
  const firstCol = Math.floor(offsetMs / level.msPerColumn);
  const lastCol = Math.ceil((offsetMs + (w / pxPerSec) * 1000) / level.msPerColumn);

  const active = store.lines.find((line) => line.id === store.selection.activeId);
  const cacheVersion = `${store.meta?.id ?? ''}:${store.media?.assetId ?? ''}:${manifest.version}:${store.media?.cacheKey ?? ''}`;
  const renderHeight = Math.max(1, Math.round(h - RULER_H));
  // 请求并绘制瓦片
  const firstTile = Math.floor(firstCol / level.tileColumns);
  const lastTile = Math.floor(lastCol / level.tileColumns);
  for (let ti = firstTile; ti <= lastTile; ti++) {
    if (ti < 0 || ti >= level.tileCount) continue;
    const key = `${levelIndex}:${ti}`;
    const data = loaded.get(key);
    if (!data) {
      if (!pending.has(key)) {
        pending.add(key);
        void getEditorService()
          .getSpectrumTile(levelIndex, ti)
          .then((d) => {
            loaded.set(key, d);
            pending.delete(key);
            onTileReady();
          })
          .catch(() => {
            pending.delete(key);
          });
      }
      continue;
    }
    const tileStartMs = ti * level.tileColumns * level.msPerColumn;
    const tileEndMs = tileStartMs + level.tileColumns * level.msPerColumn;
    const dx = ((tileStartMs - offsetMs) / 1000) * pxPerSec;
    const dw = level.tileColumns * pxPerColumn;
    ctx.imageSmoothingEnabled = false;
    const tc = tileCanvas(
      levelIndex,
      ti,
      data,
      manifest.binCount,
      level.tileColumns,
      renderHeight,
      intensity,
      cacheVersion,
      'default',
    );
    ctx.drawImage(tc, dx, RULER_H, dw, h - RULER_H);
    if (active && active.endMs > tileStartMs && active.startMs < tileEndMs) {
      const activeTile = tileCanvas(
        levelIndex,
        ti,
        data,
        manifest.binCount,
        level.tileColumns,
        renderHeight,
        intensity,
        cacheVersion,
        'active',
      );
      ctx.save();
      ctx.beginPath();
      ctx.rect(
        ((active.startMs - offsetMs) / 1000) * pxPerSec,
        RULER_H,
        ((active.endMs - active.startMs) / 1000) * pxPerSec,
        h - RULER_H,
      );
      ctx.clip();
      ctx.drawImage(activeTile, dx, RULER_H, dw, h - RULER_H);
      ctx.restore();
    }
  }
}

/** 波形：min/max 峰值 + 中心线，与频谱共享缩放/滚动/选区 */
function drawWaveformTiles(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  provider: WaveformProvider,
  onTileReady: () => void,
): void {
  const store = useEditorStore.getState();
  const { pxPerSec, offsetMs, intensity } = store.prefs;
  const bodyH = h - RULER_H;
  const midY = RULER_H + bodyH / 2;
  const amp = bodyH / 2 - 2;

  // 中心线
  ctx.strokeStyle = 'rgba(110, 190, 130, 0.35)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(0, midY);
  ctx.lineTo(w, midY);
  ctx.stroke();

  const firstTile = Math.max(0, Math.floor(offsetMs / WAVEFORM_TILE_MS));
  const lastTile = Math.floor((offsetMs + (w / pxPerSec) * 1000) / WAVEFORM_TILE_MS);
  ctx.fillStyle = 'rgba(80, 220, 120, 0.75)';
  for (let ti = firstTile; ti <= lastTile; ti++) {
    const tile = provider.getTile(ti, onTileReady);
    if (!tile) continue;
    const firstX = Math.max(0, Math.floor(((tile.startMs - offsetMs) / 1000) * pxPerSec));
    const lastX = Math.min(
      w - 1,
      Math.ceil(((tile.startMs + tile.durationMs - offsetMs) / 1000) * pxPerSec),
    );
    for (let x = firstX; x <= lastX; x += 1) {
      const rangeStartMs = offsetMs + (x / pxPerSec) * 1000;
      const rangeEndMs = offsetMs + ((x + 1) / pxPerSec) * 1000;
      const from = Math.max(
        0,
        Math.floor(((rangeStartMs - tile.startMs) / tile.durationMs) * tile.samples.length),
      );
      const to = Math.min(
        tile.samples.length,
        Math.max(
          from + 1,
          Math.ceil(((rangeEndMs - tile.startMs) / tile.durationMs) * tile.samples.length),
        ),
      );
      let minimum = 0;
      let maximum = 0;
      for (let index = from; index < to; index += 1) {
        const sample = tile.samples[index];
        minimum = Math.min(minimum, sample);
        maximum = Math.max(maximum, sample);
      }
      minimum = Math.max(-1, minimum * intensity);
      maximum = Math.min(1, maximum * intensity);
      const yTop = midY - maximum * amp;
      const yBottom = midY - minimum * amp;
      ctx.fillRect(x, yTop, 1, Math.max(1, yBottom - yTop));
    }
  }
}

function drawOverlay(canvas: HTMLCanvasElement, dpr: number, drag: DragState | null): void {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const w = canvas.width / dpr;
  const h = canvas.height / dpr;
  const store = useEditorStore.getState();
  const { pxPerSec, offsetMs } = store.prefs;

  ctx.save();
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, w, h);

  const active = store.lines.find((l) => l.id === store.selection.activeId);
  const geometry = {
    offsetMs,
    pxPerMs: pxPerSec / 1000,
    width: w,
    top: RULER_H,
    height: h - RULER_H,
  };
  // Every valid non-active line has a bold red start and blue end line. Times are
  // deduplicated so paired/overlapping rows do not darken or thicken the stroke.
  const boundaries = uniqueBoundaryTimes(store.lines, active?.id ?? null);
  paintBoundaryLines(
    ctx,
    boundaries.starts,
    boundaries.ends,
    { start: BOUNDARY_START_COLOR, end: BOUNDARY_END_COLOR },
    BOUNDARY_WIDTH,
    geometry,
  );
  if (active) {
    paintBoundaryLines(
      ctx,
      [active.startMs],
      [active.endMs],
      { start: ACTIVE_START_COLOR, end: ACTIVE_END_COLOR },
      ACTIVE_BOUNDARY_WIDTH,
      geometry,
    );
  }

  // 播放位置（白色虚线）
  const px = ((store.videoTimeMs - offsetMs) / 1000) * pxPerSec;
  if (px >= -1 && px <= w + 1) {
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 1.2;
    ctx.setLineDash([5, 4]);
    ctx.beginPath();
    ctx.moveTo(px, 0);
    ctx.lineTo(px, h);
    ctx.stroke();
    ctx.setLineDash([]);
  }

  // 拖动提示
  if (drag && drag.mode !== 'scrub') {
    const line = store.lines.find((l) => l.id === drag.lineId);
    if (line) {
      ctx.fillStyle = 'rgba(255,255,255,0.85)';
      ctx.font = '11px monospace';
      const isStart = drag.mode === 'edge' ? drag.edge === 'start' : line.startMs <= line.endMs;
      const t = drag.mode === 'range' ? line.endMs : isStart ? line.startMs : line.endMs;
      const x = ((t - offsetMs) / 1000) * pxPerSec;
      const label =
        drag.mode === 'range'
          ? `选区 ${Math.round(line.startMs)}–${Math.round(line.endMs)}ms`
          : `${isStart ? '起点' : '终点'} ${Math.round(t)}ms`;
      ctx.fillText(label, Math.min(Math.max(0, x) + 6, w - 150), RULER_H + 14);
    }
  }
  ctx.restore();
}
