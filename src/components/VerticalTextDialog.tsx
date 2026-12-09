import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { SubtitleLine } from '../types';
import type { VerticalTextMode, VerticalTextResult } from '../services/api';
import { getRemoteBackend, isRemoteMode } from '../services/service';
import { attachPreviewVideo } from '../media/attachPreviewVideo';
import { JassubPreview } from '../media/jassubPreview';
import { buildPreviewDocument } from '../utils/previewAss';
import { formatClockMs } from '../utils/time';
import { mediaProgressText } from '../utils/media';
import { useEditorStore } from '../store/editorStore';
import { useUiStore } from '../store/uiStore';
import { AlignmentGrid } from './AlignmentGrid';
import { DialogShell } from './Dialogs';

const PREVIEW_DEBOUNCE_MS = 180;

function previewLines(result: VerticalTextResult | null, sourceId: string | null): SubtitleLine[] {
  if (!result || !sourceId) return [];
  return result.generatedBySource[sourceId] ?? [];
}

function lineTargetMs(
  line: SubtitleLine,
  mediaDurationMs: number | undefined,
  projectTimeMs: number,
): number {
  const start = Math.max(0, line.startMs);
  const lineEnd = Math.max(start + 1, line.endMs);
  const mediaEnd = mediaDurationMs && mediaDurationMs > 0 ? mediaDurationMs : lineEnd;
  const end = Math.max(start + 1, Math.min(lineEnd, mediaEnd));
  if (projectTimeMs >= start && projectTimeMs < end) return projectTimeMs;
  return Math.min(end - 1, start + Math.min(100, Math.max(0, (end - start) / 2)));
}

function NumberField({
  id,
  label,
  value,
  placeholder,
  onChange,
}: {
  id: string;
  label: string;
  value: number | null;
  placeholder: string;
  onChange: (value: number | null) => void;
}) {
  return (
    <label className="vertical-number-field" htmlFor={id}>
      <span>{label}</span>
      <input
        id={id}
        data-testid={id}
        type="number"
        step={0.1}
        value={value ?? ''}
        placeholder={placeholder}
        onChange={(event) => {
          const raw = event.target.value;
          if (raw === '') {
            onChange(null);
            return;
          }
          const next = Number(raw);
          if (Number.isFinite(next)) onChange(next);
        }}
      />
    </label>
  );
}

export function VerticalTextDialog() {
  const closeDialog = useUiStore((s) => s.closeDialog);
  const lines = useEditorStore((s) => s.lines);
  const styles = useEditorStore((s) => s.styles);
  const meta = useEditorStore((s) => s.meta);
  const media = useEditorStore((s) => s.media);
  const selection = useEditorStore((s) => s.selection);
  const runVerticalText = useEditorStore((s) => s.verticalText);
  const previewVerticalText = useEditorStore((s) => s.verticalTextPreview);

  const sourceEntries = useMemo(() => {
    const selected = new Set(selection.ids);
    return lines
      .map((line, index) => ({ line, index }))
      .filter((entry) => selected.has(entry.line.id));
  }, [lines, selection.ids]);

  const [spacing, setSpacing] = useState(0);
  const [mode, setMode] = useState<VerticalTextMode>('auto');
  const [allowMissing, setAllowMissing] = useState(false);
  const [alignment, setAlignment] = useState<number | null>(null);
  const [centerX, setCenterX] = useState<number | null>(null);
  const [centerY, setCenterY] = useState<number | null>(null);
  const [previewSourceId, setPreviewSourceId] = useState<string | null>(() => {
    if (selection.activeId && selection.ids.includes(selection.activeId)) {
      return selection.activeId;
    }
    return selection.ids[0] ?? null;
  });
  const [preview, setPreview] = useState<VerticalTextResult | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [result, setResult] = useState<VerticalTextResult | null>(null);
  const [applyBusy, setApplyBusy] = useState(false);
  const [applyError, setApplyError] = useState<string | null>(null);
  const [previewTimeMs, setPreviewTimeMs] = useState(0);
  const [videoSize, setVideoSize] = useState<{ width: number; height: number } | null>(null);
  const [videoStatus, setVideoStatus] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle');
  const [videoError, setVideoError] = useState<string | null>(null);
  const [previewLayout, setPreviewLayout] = useState<{
    contentX: number;
    contentY: number;
    contentWidth: number;
    contentHeight: number;
  } | null>(null);

  const previewFrameRef = useRef<HTMLDivElement>(null);
  const jassubLayerRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const previewRef = useRef<JassubPreview | null>(null);
  const previewSeq = useRef(0);
  const assSeq = useRef(0);
  const assQueue = useRef<Promise<void>>(Promise.resolve());
  const latestAss = useRef('');
  const previewTimeRef = useRef(0);
  const hlsCleanupRef = useRef<(() => void) | null>(null);
  const currentLineRef = useRef<{ startMs: number; endMs: number }>({ startMs: 0, endMs: 1 });
  const [rendererReady, setRendererReady] = useState(false);
  const [rendererNote, setRendererNote] = useState<string | null>(null);
  const dragRef = useRef<{
    pointerId: number;
    clientX: number;
    clientY: number;
    originX: number;
    originY: number;
    width: number;
    height: number;
  } | null>(null);

  const sourceIds = useMemo(
    () => sourceEntries.map((entry) => entry.line.id),
    [sourceEntries],
  );
  const sourceIdsKey = sourceIds.join('|');
  const sourceSignature = useMemo(
    () =>
      sourceEntries
        .map(({ line }) =>
          [line.id, line.version, line.text, line.style, line.startMs, line.endMs].join('\u0001'),
        )
        .join('\u0002'),
    [sourceEntries],
  );
  const currentEntry =
    sourceEntries.find((entry) => entry.line.id === previewSourceId) ?? sourceEntries[0] ?? null;
  const currentSourceId = currentEntry?.line.id ?? null;
  const currentStartMs = currentEntry?.line.startMs ?? 0;
  const currentEndMs = Math.max(currentStartMs + 1, currentEntry?.line.endMs ?? 1);
  const mediaEndMs = media?.durationMs && media.durationMs > 0 ? media.durationMs : Infinity;
  const timelineStartMs = Math.max(0, Math.min(currentStartMs, mediaEndMs - 1));
  const timelineEndMs = Math.max(timelineStartMs + 1, Math.min(currentEndMs, mediaEndMs));
  const currentStyle = currentEntry
    ? styles.find((style) => style.name === currentEntry.line.style)
    : undefined;
  const inlineAlign = currentEntry
    ? Number(/\\an([1-9])/.exec(currentEntry.line.text)?.[1])
    : Number.NaN;
  const sourceAlignment = Number.isFinite(inlineAlign)
    ? inlineAlign
    : currentStyle?.alignment;
  const remote = isRemoteMode();
  const assetId = media?.assetId;
  const cacheKey = media?.cacheKey ?? '';
  const canVideo = remote && media?.state === 'ready' && !!assetId;
  const videoNote = !remote
    ? 'mock 演示模式：未接入真实视频；JASSUB 画布仍用于检查竖排排版。'
    : !media || media.state === 'none'
      ? '项目未添加视频；可通过“文件 → 媒体与转码档位…”上传后再预览。'
      : media.state !== 'ready'
        ? mediaProgressText(media)
        : null;
  const blockCenter =
    (currentSourceId ? preview?.blockCenters[currentSourceId] : undefined) ??
    (centerX !== null || centerY !== null
      ? { x: centerX ?? 0, y: centerY ?? 0 }
      : undefined);
  const displayCenter = {
    x: centerX ?? blockCenter?.x ?? null,
    y: centerY ?? blockCenter?.y ?? null,
  };

  useEffect(() => {
    currentLineRef.current = { startMs: currentStartMs, endMs: currentEndMs };
  }, [currentEndMs, currentStartMs]);

  const refreshPreviewLayout = useCallback(async () => {
    const instance = previewRef.current;
    if (!instance) return;
    await instance.refreshLayout();
    const layout = instance.getLayout();
    setPreviewLayout({
      contentX: layout.contentX,
      contentY: layout.contentY,
      contentWidth: layout.contentWidth,
      contentHeight: layout.contentHeight,
    });
  }, []);

  const seekPreview = useCallback(
    (timeMs: number) => {
      const clamped = Math.min(timelineEndMs - 1, Math.max(timelineStartMs, timeMs));
      previewTimeRef.current = clamped;
      setPreviewTimeMs(clamped);
      const video = videoRef.current;
      if (canVideo && video && video.readyState >= 1) {
        video.currentTime = clamped / 1000;
      } else {
        previewRef.current?.draw(clamped, true);
      }
    },
    [canVideo, timelineEndMs, timelineStartMs],
  );

  // Keep the preview source valid when the selection changes.
  useEffect(() => {
    if (!sourceEntries.length) {
      setPreviewSourceId(null);
      return;
    }
    if (!previewSourceId || !sourceEntries.some((entry) => entry.line.id === previewSourceId)) {
      const next =
        selection.activeId && sourceIds.includes(selection.activeId)
          ? selection.activeId
          : (sourceIds[0] ?? null);
      setPreviewSourceId(next);
    }
  }, [previewSourceId, selection.activeId, sourceEntries, sourceIds, sourceIdsKey]);

  // Debounced read-only preview. A sequence guard prevents stale responses from
  // overwriting a newer position/alignment/source-content state.
  useEffect(() => {
    if (result || !sourceIds.length) return;
    const ticket = ++previewSeq.current;
    const timer = window.setTimeout(() => {
      setPreviewLoading(true);
      void previewVerticalText({
        spacingRatio: spacing,
        mode,
        allowMissingGlyphs: allowMissing,
        alignment: alignment ?? undefined,
        centerX: centerX ?? undefined,
        centerY: centerY ?? undefined,
      })
        .then((next) => {
          if (ticket !== previewSeq.current) return;
          setPreview(next);
          setPreviewError(null);
        })
        .catch((error: unknown) => {
          if (ticket !== previewSeq.current) return;
          setPreviewError(error instanceof Error ? error.message : '竖排预览失败');
        })
        .finally(() => {
          if (ticket === previewSeq.current) setPreviewLoading(false);
        });
    }, PREVIEW_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [
    alignment,
    allowMissing,
    centerX,
    centerY,
    mode,
    previewVerticalText,
    result,
    sourceIds,
    sourceIdsKey,
    sourceSignature,
    spacing,
  ]);

  // Seek to a sensible frame inside the current preview source line. This runs
  // on source switch, line-time updates and after video metadata is available.
  useEffect(() => {
    if (!currentSourceId) return;
    const target = lineTargetMs(
      { startMs: currentStartMs, endMs: currentEndMs } as SubtitleLine,
      media?.durationMs,
      useEditorStore.getState().videoTimeMs,
    );
    previewTimeRef.current = target;
    setPreviewTimeMs(target);
    const video = videoRef.current;
    if (canVideo && video && video.readyState >= 1) {
      video.currentTime = target / 1000;
    }
  }, [
    canVideo,
    currentEndMs,
    currentSourceId,
    currentStartMs,
    media?.durationMs,
    videoSize?.height,
    videoSize?.width,
  ]);

  // Real libass/JASSUB preview canvas. getIntrinsic follows the actual video
  // size; loadedmetadata/resize/HLS level changes call refreshPreviewLayout.
  useEffect(() => {
    if (typeof ResizeObserver === 'undefined' || !jassubLayerRef.current || !meta) return;
    const container = jassubLayerRef.current;
    let cancelled = false;
    let instance: JassubPreview | null = null;
    setRendererReady(false);
    setRendererNote(null);
    void (async () => {
      let fonts: Uint8Array[] = [];
      if (isRemoteMode()) {
        try {
          const loaded = await getRemoteBackend().loadProjectFonts();
          fonts = loaded.fonts;
          if (loaded.diagnostics.length) setRendererNote(loaded.diagnostics.join('；'));
        } catch (error) {
          if (!cancelled) {
            setRendererNote(error instanceof Error ? error.message : '项目字体加载失败');
          }
        }
      }
      if (cancelled) return;
      const initial = buildPreviewDocument(meta, styles, []);
      try {
        instance = new JassubPreview({
          container,
          ass: initial.ass,
          playRes: initial.playRes,
          fonts,
          getIntrinsic: () => {
            const video = videoRef.current;
            if (video && video.videoWidth > 0 && video.videoHeight > 0) {
              return { width: video.videoWidth, height: video.videoHeight };
            }
            return null;
          },
          onDiagnostic: (message) => setRendererNote((old) => old ?? message),
        });
        previewRef.current = instance;
        await instance.ready;
        if (cancelled) {
          await instance.destroy();
          return;
        }
        setRendererReady(true);
        setPreviewLayout(instance.getLayout());
        instance.draw(previewTimeRef.current, true);
        if (latestAss.current) {
          assQueue.current = assQueue.current.then(() => instance?.setAss(latestAss.current));
        }
      } catch (error) {
        if (!cancelled) {
          setRendererNote(error instanceof Error ? error.message : 'JASSUB 预览初始化失败');
        }
      }
    })();
    const observer = new ResizeObserver(() => void refreshPreviewLayout());
    observer.observe(container);
    return () => {
      cancelled = true;
      observer.disconnect();
      previewRef.current = null;
      setRendererReady(false);
      if (instance) void instance.destroy();
    };
  }, [meta, refreshPreviewLayout, styles]);

  // Isolated HLS video for the dialog. It is always muted/paused and never
  // writes playback state back to the main player.
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    setVideoError(null);
    setVideoSize(null);
    setVideoStatus(canVideo ? 'loading' : 'idle');
    if (!canVideo || !assetId) return;
    video.muted = true;
    video.playsInline = true;
    video.pause();
    const refresh = () => {
      if (video.videoWidth > 0 && video.videoHeight > 0) {
        setVideoSize({ width: video.videoWidth, height: video.videoHeight });
      }
      void refreshPreviewLayout();
    };
    const onLoaded = () => {
      setVideoStatus('ready');
      refresh();
      const target = lineTargetMs(
        currentLineRef.current as SubtitleLine,
        media?.durationMs,
        useEditorStore.getState().videoTimeMs,
      );
      video.currentTime = target / 1000;
    };
    const onSeeked = () => {
      const timeMs = video.currentTime * 1000;
      previewTimeRef.current = timeMs;
      setPreviewTimeMs(timeMs);
      previewRef.current?.draw(timeMs, true);
    };
    const onTimeUpdate = () => {
      const timeMs = video.currentTime * 1000;
      previewTimeRef.current = timeMs;
      setPreviewTimeMs(timeMs);
      previewRef.current?.draw(timeMs);
    };
    const onError = () => {
      setVideoStatus('error');
      setVideoError('视频加载失败，请检查媒体状态或编码');
    };
    video.addEventListener('loadedmetadata', onLoaded);
    video.addEventListener('resize', refresh);
    video.addEventListener('seeked', onSeeked);
    video.addEventListener('timeupdate', onTimeUpdate);
    video.addEventListener('error', onError);
    const cleanup = attachPreviewVideo({
      video,
      assetId,
      cacheKey,
      onError: (message) => {
        setVideoStatus('error');
        setVideoError(message);
      },
      onLevelChange: refresh,
    });
    hlsCleanupRef.current = cleanup;
    return () => {
      hlsCleanupRef.current = null;
      cleanup();
      video.pause();
      video.removeEventListener('loadedmetadata', onLoaded);
      video.removeEventListener('resize', refresh);
      video.removeEventListener('seeked', onSeeked);
      video.removeEventListener('timeupdate', onTimeUpdate);
      video.removeEventListener('error', onError);
    };
  }, [assetId, cacheKey, canVideo, media?.durationMs, refreshPreviewLayout]);

  // Feed only the currently selected source row into the JASSUB renderer. The
  // generated rows keep their real source times; video.currentTime and libass
  // therefore share one timeline.
  useEffect(() => {
    if (!rendererReady || !previewRef.current || !meta) return;
    const document = buildPreviewDocument(
      meta,
      styles,
      previewLines(preview, currentSourceId),
    );
    latestAss.current = document.ass;
    const ticket = ++assSeq.current;
    assQueue.current = assQueue.current
      .then(async () => {
        if (ticket !== assSeq.current || !previewRef.current) return;
        await previewRef.current.setAss(document.ass);
        previewRef.current.draw(previewTimeRef.current, true);
      })
      .catch((error: unknown) => {
        if (ticket === assSeq.current) {
          setRendererNote(error instanceof Error ? error.message : '预览更新失败');
        }
      });
  }, [currentSourceId, meta, preview, rendererReady, styles]);

  useEffect(() => {
    previewTimeRef.current = previewTimeMs;
    previewRef.current?.draw(previewTimeMs);
  }, [previewTimeMs, rendererReady]);

  useEffect(() => {
    return () => {
      previewSeq.current += 1;
      assSeq.current += 1;
      dragRef.current = null;
      hlsCleanupRef.current?.();
      hlsCleanupRef.current = null;
    };
  }, []);

  const submit = async () => {
    setApplyBusy(true);
    setApplyError(null);
    try {
      const next = await runVerticalText({
        spacingRatio: spacing,
        mode,
        allowMissingGlyphs: allowMissing,
        alignment: alignment ?? undefined,
        centerX: centerX ?? undefined,
        centerY: centerY ?? undefined,
      });
      previewSeq.current += 1;
      setResult(next);
      const instance = previewRef.current;
      previewRef.current = null;
      setRendererReady(false);
      hlsCleanupRef.current?.();
      hlsCleanupRef.current = null;
      videoRef.current?.pause();
      if (instance) void instance.destroy();
    } catch (error) {
      setApplyError(error instanceof Error ? error.message : '竖排文字转换失败');
    } finally {
      setApplyBusy(false);
    }
  };

  const onPointerDown = (event: React.PointerEvent<HTMLButtonElement>) => {
    const frame = previewFrameRef.current;
    if (!frame) return;
    const rect = frame.getBoundingClientRect();
    const originX = displayCenter.x ?? rect.width / 2;
    const originY = displayCenter.y ?? rect.height / 2;
    dragRef.current = {
      pointerId: event.pointerId,
      clientX: event.clientX,
      clientY: event.clientY,
      originX,
      originY,
      width: previewLayout?.contentWidth ?? rect.width,
      height: previewLayout?.contentHeight ?? rect.height,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
    event.preventDefault();
  };

  const onPointerMove = (event: React.PointerEvent<HTMLButtonElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const playResX = Number(meta?.scriptInfo.PlayResX ?? 384);
    const playResY = Number(meta?.scriptInfo.PlayResY ?? 288);
    if (!Number.isFinite(event.clientX) || !Number.isFinite(event.clientY)) return;
    const dx = ((event.clientX - drag.clientX) * playResX) / Math.max(1, drag.width);
    const dy = ((event.clientY - drag.clientY) * playResY) / Math.max(1, drag.height);
    if (!Number.isFinite(dx) || !Number.isFinite(dy)) return;
    setCenterX(Math.round((drag.originX + dx) * 10) / 10);
    setCenterY(Math.round((drag.originY + dy) * 10) / 10);
  };

  const onPointerUp = (event: React.PointerEvent<HTMLButtonElement>) => {
    if (dragRef.current?.pointerId === event.pointerId) {
      dragRef.current = null;
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  };

  const playResX = Number(meta?.scriptInfo.PlayResX ?? 384);
  const playResY = Number(meta?.scriptInfo.PlayResY ?? 288);
  const markerLeft =
    displayCenter.x === null
      ? null
      : previewLayout
        ? `${previewLayout.contentX + (displayCenter.x / playResX) * previewLayout.contentWidth}px`
        : `${(displayCenter.x / playResX) * 100}%`;
  const markerTop =
    displayCenter.y === null
      ? null
      : previewLayout
        ? `${previewLayout.contentY + (displayCenter.y / playResY) * previewLayout.contentHeight}px`
        : `${(displayCenter.y / playResY) * 100}%`;
  const warnings = result?.warnings ?? preview?.warnings ?? [];

  return (
    <DialogShell
      title="竖排文字"
      wide
      testId="vertical-text-dialog"
      className="vertical-text-dialog"
    >
      <div className="dialog-body vertical-text-body">
        {!result ? (
          <>
            <p className="hint">
              将当前选中的 {sourceEntries.length} 行按 Unicode grapheme / HarfBuzz shaping
              转换为逐字纵向排列。预览是只读请求，不改 revision、历史或广播；坐标使用项目
              PlayRes {playResX}×{playResY}。
            </p>

            {sourceEntries.length === 0 && (
              <p className="hint warn" data-testid="vertical-no-selection">
                请先在字幕表格中选择要转换的行。
              </p>
            )}

            {currentEntry && (
              <div className="vertical-source-card" data-testid="vertical-source-card">
                <div className="vertical-source-head">
                  <strong>第 {currentEntry.index + 1} 行</strong>
                  <span>样式 {currentEntry.line.style}</span>
                  <span>
                    原对齐 {sourceAlignment ?? '?'}
                    {alignment === null ? '（跟随原行）' : `（整块覆盖 ${alignment}）`}
                  </span>
                </div>
                <div className="vertical-source-text">{currentEntry.line.text || '（空文本）'}</div>
                {sourceEntries.length > 1 && (
                  <label className="vertical-source-switch">
                    预览行
                    <select
                      data-testid="vertical-preview-line"
                      value={previewSourceId ?? ''}
                      onChange={(event) => setPreviewSourceId(event.target.value)}
                    >
                      {sourceEntries.map((entry) => (
                        <option key={entry.line.id} value={entry.line.id}>
                          #{entry.index + 1} {entry.line.text.replace(/\{[^}]*\}/g, '').slice(0, 24)}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
              </div>
            )}

            <div className="vertical-text-layout">
              <div className="vertical-preview-column">
                <div
                  className="vertical-preview-frame"
                  data-testid="vertical-preview-frame"
                  ref={previewFrameRef}
                >
                  {canVideo && (
                    <video
                      ref={videoRef}
                      data-testid="vertical-preview-video"
                      className="vertical-preview-video"
                      muted
                      playsInline
                      preload="metadata"
                    />
                  )}
                  <div className="vertical-jassub-layer" ref={jassubLayerRef} />
                  {markerLeft !== null && markerTop !== null && (
                    <button
                      type="button"
                      className="vertical-position-handle"
                      data-testid="vertical-position-handle"
                      aria-label="拖动整块中心"
                      style={{ left: markerLeft, top: markerTop }}
                      onPointerDown={onPointerDown}
                      onPointerMove={onPointerMove}
                      onPointerUp={onPointerUp}
                      onPointerCancel={onPointerUp}
                    >
                      <span />
                    </button>
                  )}
                  {previewLoading && (
                    <div className="vertical-preview-loading" data-testid="vertical-preview-loading">
                      预览计算中…
                    </div>
                  )}
                  {videoNote && (
                    <div className="vertical-video-note" data-testid="vertical-video-note">
                      {videoNote}
                    </div>
                  )}
                  {canVideo && videoStatus === 'loading' && (
                    <div className="vertical-video-note" data-testid="vertical-video-loading">
                      视频加载中…
                    </div>
                  )}
                  {videoError && (
                    <div className="vertical-video-note warn" data-testid="vertical-video-error">
                      {videoError}
                    </div>
                  )}
                </div>
                <div className="vertical-preview-meta">
                  <span data-testid="vertical-block-center">
                    当前实际整块中心：
                    {displayCenter.x === null
                      ? '—'
                      : `X ${displayCenter.x.toFixed(1)} / Y ${displayCenter.y?.toFixed(1)}`}
                  </span>
                  <span>
                    预览 {preview ? `${preview.textUnits} 文本 / ${preview.drawingUnits} 矢量` : '—'}
                  </span>
                </div>
                {videoSize && (
                  <span className="hint" data-testid="vertical-video-meta">
                    视频 {videoSize.width}×{videoSize.height}
                  </span>
                )}
                <div className="vertical-time-row">
                  <button
                    type="button"
                    className="btn"
                    data-testid="vertical-jump-line"
                    onClick={() =>
                      seekPreview(
                        lineTargetMs(
                          currentEntry?.line ?? ({ startMs: 0, endMs: 1 } as SubtitleLine),
                          media?.durationMs,
                          useEditorStore.getState().videoTimeMs,
                        ),
                      )
                    }
                  >
                    跳到当前行
                  </button>
                  <input
                    type="range"
                    data-testid="vertical-preview-time"
                    min={timelineStartMs}
                    max={timelineEndMs}
                    step={10}
                    value={Math.min(timelineEndMs, Math.max(timelineStartMs, previewTimeMs))}
                    onChange={(event) => seekPreview(Number(event.target.value))}
                  />
                  <span className="hint">
                    {formatClockMs(previewTimeMs)} / {formatClockMs(timelineEndMs)}
                  </span>
                </div>
                {rendererNote && <p className="hint warn">{rendererNote}</p>}
                {previewError && (
                  <p className="hint warn" role="alert" data-testid="vertical-preview-error">
                    {previewError}
                  </p>
                )}
              </div>

              <div className="vertical-controls">
                <div className="vertical-control-block">
                  <span className="vertical-control-label">整块位置</span>
                  <button
                    type="button"
                    className={`btn vertical-follow${alignment === null ? ' primary' : ''}`}
                    data-testid="vertical-follow-alignment"
                    onClick={() => setAlignment(null)}
                  >
                    跟随原行
                  </button>
                  <AlignmentGrid
                    value={alignment}
                    onChange={setAlignment}
                    testIdPrefix="vertical-alignment"
                  />
                </div>

                <div className="vertical-control-block">
                  <span className="vertical-control-label">整块中心精确覆盖</span>
                  <div className="vertical-position-fields">
                    <NumberField
                      id="vertical-center-x"
                      label="X"
                      value={centerX}
                      placeholder={blockCenter ? blockCenter.x.toFixed(1) : '自动'}
                      onChange={setCenterX}
                    />
                    <NumberField
                      id="vertical-center-y"
                      label="Y"
                      value={centerY}
                      placeholder={blockCenter ? blockCenter.y.toFixed(1) : '自动'}
                      onChange={setCenterY}
                    />
                  </div>
                  <button
                    type="button"
                    className="btn"
                    data-testid="vertical-reset-position"
                    onClick={() => {
                      setCenterX(null);
                      setCenterY(null);
                    }}
                  >
                    重置位置
                  </button>
                </div>

                <div className="vertical-control-block">
                  <div className="form-row">
                    <label htmlFor="vertical-spacing">字间距比例</label>
                    <input
                      id="vertical-spacing"
                      data-testid="vertical-spacing"
                      type="number"
                      min={-1}
                      max={2}
                      step={0.05}
                      value={spacing}
                      onChange={(event) => setSpacing(Number(event.target.value))}
                    />
                    <span className="hint">负值压缩字距，0 为默认间距</span>
                  </div>
                  <div className="form-row">
                    <label htmlFor="vertical-mode">模式</label>
                    <select
                      id="vertical-mode"
                      data-testid="vertical-mode"
                      value={mode}
                      onChange={(event) => setMode(event.target.value as VerticalTextMode)}
                    >
                      <option value="auto">自动（复杂字形自动转矢量）</option>
                      <option value="text">仅文本（复杂字形直接报错）</option>
                    </select>
                  </div>
                  <label className="hint vertical-check">
                    <input
                      type="checkbox"
                      data-testid="vertical-allow-missing"
                      checked={allowMissing}
                      onChange={(event) => setAllowMissing(event.target.checked)}
                    />
                    允许缺字（仅警告；默认任何缺字都会使整体失败）
                  </label>
                </div>

                <p className="hint warn">
                  含来源 \p 矢量绘图、karaoke 计时、\org、或 \t 几何动画的行会被明确拒绝；
                  任一行失败时不会写入任何行。
                </p>
                {applyError && (
                  <p className="hint warn" role="alert" data-testid="vertical-error">
                    {applyError}
                  </p>
                )}
              </div>
            </div>

            {warnings.length > 0 && (
              <div className="warning-list" data-testid="vertical-warnings">
                <strong>预览提示</strong>
                <ul>
                  {warnings.map((warning) => (
                    <li key={warning}>{warning}</li>
                  ))}
                </ul>
              </div>
            )}
          </>
        ) : (
          <>
            <p className="hint" data-testid="vertical-summary">
              已生成 {result.generatedLines.length} 行（文本 {result.textUnits} / 矢量{' '}
              {result.drawingUnits}）。源行已由一次原子操作替换，可用一次撤销恢复。
            </p>
            {result.warnings.length > 0 && (
              <div className="warning-list" data-testid="vertical-warnings">
                <strong>转换提示</strong>
                <ul>
                  {result.warnings.map((warning) => (
                    <li key={warning}>{warning}</li>
                  ))}
                </ul>
              </div>
            )}
            {result.warnings.length === 0 && <p className="hint">未发现需要特别提示的项。</p>}
          </>
        )}
      </div>
      <div className="dialog-footer">
        {result ? (
          <button className="btn primary" onClick={closeDialog} data-testid="vertical-done">
            完成
          </button>
        ) : (
          <>
            <button className="btn" onClick={closeDialog} data-testid="vertical-cancel">
              取消
            </button>
            <button
              className="btn primary"
              onClick={() => void submit()}
              disabled={applyBusy || sourceEntries.length === 0}
              data-testid="vertical-submit"
            >
              {applyBusy ? '转换中…' : '转换选中行'}
            </button>
          </>
        )}
      </div>
    </DialogShell>
  );
}
