/**
 * 视频面板：mock 演示画面 / remote HLS + JASSUB(libass WASM) 字幕。
 *
 * JASSUB 坐标策略：ASS PlayResX/PlayResY 是固定脚本/存储坐标；渲染尺寸按视频
 * 内容矩形（扣除 letterbox/pillarbox）× devicePixelRatio 计算。ABR 切换只改变
 * 视频 intrinsic 尺寸，不改变 PlayRes，也不重写字幕坐标与文本。
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import type HlsType from 'hls.js';
import { playback } from '../media/playback';
import { demoVideoAdapter } from '../media/videoAdapter';
import { JassubPreview } from '../media/jassubPreview';
import { audioEngine } from '../media/audioEngine';
import { useEditorStore } from '../store/editorStore';
import { formatClockMs, msToFrame } from '../utils/time';
import { getRemoteBackend, isRemoteMode } from '../services/service';
import { buildPreviewDocument } from '../utils/previewAss';
import { mediaProgressText } from '../utils/media';
import { Icon } from './Icon';
import { PlaybackProgressBar } from './PlaybackProgressBar';

interface QualityLevel {
  index: number;
  height: number;
  bitrate: number;
  name: string;
}

interface QualityLevelOption extends QualityLevel {
  label: string;
}

function buildQualityOptions(levels: QualityLevel[]): QualityLevelOption[] {
  const sorted = [...levels].sort(
    (a, b) => b.height - a.height || b.bitrate - a.bitrate || a.index - b.index,
  );
  const counts = new Map<string, number>();
  return sorted.map((level) => {
    const key = `${level.height}:${level.bitrate}`;
    const duplicate = counts.get(key) ?? 0;
    counts.set(key, duplicate + 1);
    const resolution = level.height > 0 ? `${level.height}p` : level.name || `档位 ${level.index + 1}`;
    const mbps = level.bitrate / 1_000_000;
    const rate = level.bitrate > 0
      ? `${Number.isInteger(mbps) ? mbps.toFixed(0) : mbps.toFixed(1)} Mbps`
      : '未知码率';
    return {
      ...level,
      label: `${resolution} · ${rate}${duplicate > 0 ? ` · 备选${duplicate + 1}` : ''}`,
    };
  });
}

export function VideoPanel({
  stageWidth = 0,
  stageHeight = 0,
  onIntrinsicSize,
}: {
  stageWidth?: number;
  stageHeight?: number;
  onIntrinsicSize?: (width: number, height: number) => void;
} = {}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const jassubLayerRef = useRef<HTMLDivElement>(null);
  const previewRef = useRef<JassubPreview | null>(null);
  const hlsRef = useRef<HlsType | null>(null);
  const playing = useEditorStore((s) => s.playing);
  const media = useEditorStore((s) => s.media);
  const metaId = useEditorStore((s) => s.meta?.id);
  const fontRevision = useEditorStore((s) => s.fontRevision);
  const videoTimeMs = useEditorStore((s) => s.videoTimeMs);
  const [zoom, setZoom] = useState(62.5);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [playResDiagnostics, setPlayResDiagnostics] = useState<string[]>([]);
  const [fontDiagnostics, setFontDiagnostics] = useState<string[]>([]);
  const [qualityLevels, setQualityLevels] = useState<QualityLevel[]>([]);
  const [selectedQuality, setSelectedQuality] = useState<'auto' | number>('auto');
  const [activeLevel, setActiveLevel] = useState<number | null>(null);
  const [qualityMode, setQualityMode] = useState<'loading' | 'hls' | 'native' | 'none'>('loading');
  const qualityOptions = useMemo(() => buildQualityOptions(qualityLevels), [qualityLevels]);
  const assetId = media?.assetId;
  const cacheKey = media?.cacheKey ?? '';
  const remote = isRemoteMode();
  const canHls = remote && media?.state === 'ready' && !!assetId;
  const remoteWaiting = remote && !canHls;
  const placeholder =
    media?.state === 'none' || !media
      ? '未添加视频；通过“文件 → 媒体与转码档位…”上传'
      : mediaProgressText(media);

  // mock 演示画面。remote 使用真实 HLS + JASSUB，不再使用简化文本覆盖层。
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || remote || remoteWaiting) return;
    demoVideoAdapter.setLineProvider(() => useEditorStore.getState().lines);
    demoVideoAdapter.setMedia(useEditorStore.getState().media);
    demoVideoAdapter.attach(canvas);
    playback.attach(demoVideoAdapter);
    const ro = new ResizeObserver(() => {
      const wrap = wrapRef.current;
      if (!wrap || !canvas) return;
      const ww = wrap.clientWidth;
      const wh = wrap.clientHeight;
      const scale = Math.min(ww / 16, wh / 9);
      canvas.width = Math.max(2, Math.floor(scale * 16 * (zoom / 100)));
      canvas.height = Math.max(2, Math.floor(scale * 9 * (zoom / 100)));
      demoVideoAdapter.drawFrame(useEditorStore.getState().videoTimeMs);
    });
    if (wrapRef.current) ro.observe(wrapRef.current);
    const unsub = useEditorStore.subscribe((state, prev) => {
      if (state.videoTimeMs !== prev.videoTimeMs || state.lines !== prev.lines) {
        demoVideoAdapter.drawFrame(state.videoTimeMs);
      }
    });
    return () => {
      ro.disconnect();
      unsub();
      demoVideoAdapter.detach();
    };
  }, [zoom, remote, remoteWaiting]);

  // JASSUB 实例：每个内容区域只创建一个；项目切换/卸载时显式销毁 worker。
  useEffect(() => {
    if (!remote || !canHls) return;
    const container = jassubLayerRef.current;
    const state = useEditorStore.getState();
    if (!container || !state.meta) return;
    let cancelled = false;
    let preview: JassubPreview | null = null;
    let editTimer: number | null = null;
    setPreviewError(null);
    setPreviewLoading(true);
    setFontDiagnostics([]);
    setPlayResDiagnostics([]);

    const initial = buildPreviewDocument(state.meta, state.styles, state.lines);
    setPlayResDiagnostics(initial.playRes.diagnostics);

    const unsubscribe = useEditorStore.subscribe((next, prev) => {
      if (next.videoTimeMs !== prev.videoTimeMs) {
        preview?.draw(next.videoTimeMs);
      }
      if (
        next.lines !== prev.lines ||
        next.styles !== prev.styles ||
        next.meta !== prev.meta
      ) {
        if (editTimer !== null) window.clearTimeout(editTimer);
        editTimer = window.setTimeout(() => {
          const current = useEditorStore.getState();
          if (!current.meta || !preview) return;
          const document = buildPreviewDocument(current.meta, current.styles, current.lines);
          setPlayResDiagnostics(document.playRes.diagnostics);
          void preview.setAss(document.ass).catch((error: unknown) => {
            setPreviewError(error instanceof Error ? error.message : 'ASS 预览更新失败');
          });
        }, 150);
      }
    });

    void (async () => {
      const fonts = await getRemoteBackend().loadProjectFonts();
      if (cancelled) return;
      setFontDiagnostics(fonts.diagnostics);
      preview = new JassubPreview({
        container,
        ass: initial.ass,
        playRes: initial.playRes,
        fonts: fonts.fonts,
        getIntrinsic: () => {
          const video = videoRef.current;
          if (video && video.videoWidth > 0 && video.videoHeight > 0) {
            return { width: video.videoWidth, height: video.videoHeight };
          }
          return null;
        },
        onDiagnostic: (message) => {
          setPlayResDiagnostics((previous) =>
            previous.includes(message) ? previous : [...previous, message],
          );
        },
      });
      previewRef.current = preview;
      await preview.ready;
      if (cancelled) {
        await preview.destroy();
        return;
      }
      setPreviewLoading(false);
      preview.draw(useEditorStore.getState().videoTimeMs, true);
      if (new URLSearchParams(window.location.search).has('jassub-debug')) {
        const debugPreview = preview;
        (window as unknown as Record<string, unknown>).__subwebJassubApp = {
          ready: true,
          info: () => ({
            layout: debugPreview.getLayout(),
            diagnostics: debugPreview.diagnostics,
          }),
          measure: async (timeMs: number) => {
            const capture = await debugPreview.capture(timeMs);
            if (!capture)
              return { alpha: 0, red: 0, width: 0, height: 0, ax0: 0, ay0: 0, ax1: 0, ay1: 0 };
            let alpha = 0;
            let red = 0;
            let ax0 = capture.width;
            let ay0 = capture.height;
            let ax1 = 0;
            let ay1 = 0;
            for (let index = 0; index < capture.data.length; index += 4) {
              if ((capture.data[index + 3] ?? 0) > 32) {
                alpha += 1;
                const pixel = index / 4;
                const x = pixel % capture.width;
                const y = Math.floor(pixel / capture.width);
                ax0 = Math.min(ax0, x);
                ay0 = Math.min(ay0, y);
                ax1 = Math.max(ax1, x);
                ay1 = Math.max(ay1, y);
              }
              if (
                (capture.data[index] ?? 0) > 150 &&
                (capture.data[index + 1] ?? 0) < 100 &&
                (capture.data[index + 2] ?? 0) < 100
              ) {
                red += 1;
              }
            }
            return { alpha, red, width: capture.width, height: capture.height, ax0, ay0, ax1, ay1 };
          },
        };
      }
    })().catch((error: unknown) => {
      if (cancelled) return;
      setPreviewLoading(false);
      setPreviewError(error instanceof Error ? error.message : 'JASSUB 初始化失败');
      useEditorStore
        .getState()
        .toast('error', error instanceof Error ? `字幕渲染失败：${error.message}` : '字幕渲染失败');
    });

    return () => {
      cancelled = true;
      unsubscribe();
      if (editTimer !== null) window.clearTimeout(editTimer);
      previewRef.current = null;
      delete (window as unknown as Record<string, unknown>).__subwebJassubApp;
      if (preview) void preview.destroy();
      setPreviewLoading(false);
    };
  }, [remote, canHls, metaId, fontRevision]);

  // HLS 播放与 ABR/尺寸同步。
  useEffect(() => {
    const video = videoRef.current;
    if (!video || !assetId || !canHls) {
      playback.attachVideo(null);
      return;
    }
    const url = `/api/media/${assetId}/hls/master.m3u8?v=${encodeURIComponent(cacheKey)}`;
    let hls: HlsType | null = null;
    let cancelled = false;
    setQualityMode('loading');
    setQualityLevels([]);
    setSelectedQuality('auto');
    setActiveLevel(null);
    const reportIntrinsic = () => {
      if (video.videoWidth > 0 && video.videoHeight > 0) {
        onIntrinsicSize?.(video.videoWidth, video.videoHeight);
      }
    };
    const refresh = () => {
      reportIntrinsic();
      void previewRef.current?.refreshLayout();
    };
    const syncLevels = () => {
      if (cancelled || !hls) return;
      const levels = (hls.levels ?? []).map((level, index) => ({
        index,
        height: level.height ?? 0,
        bitrate: level.bitrate ?? 0,
        name: level.name ?? '',
      }));
      setQualityLevels(levels);
      setQualityMode('hls');
      if (hls.currentLevel >= 0) setActiveLevel(hls.currentLevel);
    };
    const drawFromVideo = () => {
      const timeMs = video.currentTime * 1000;
      useEditorStore.getState().setVideoTime(timeMs);
      previewRef.current?.draw(timeMs);
    };
    video.addEventListener('loadedmetadata', refresh);
    video.addEventListener('resize', refresh);
    video.addEventListener('timeupdate', drawFromVideo);
    video.addEventListener('seeked', drawFromVideo);
    video.addEventListener('pause', drawFromVideo);
    void (async () => {
      try {
        const module = await import('hls.js');
        if (cancelled) return;
        const Hls = module.default;
        if (Hls.isSupported()) {
          hls = new Hls({ enableWorker: true, lowLatencyMode: false, backBufferLength: 90 });
          hlsRef.current = hls;
          const instance = hls;
          instance.on(Hls.Events.MANIFEST_PARSED, syncLevels);
          instance.on(Hls.Events.LEVELS_UPDATED, syncLevels);
          instance.on(Hls.Events.LEVEL_SWITCHED, (_event, data) => {
            if (cancelled || hlsRef.current !== instance) return;
            setActiveLevel(data.level);
            window.setTimeout(refresh, 0);
          });
          instance.on(Hls.Events.FRAG_CHANGED, refresh);
          // -1 keeps ABR in control until the user selects a concrete level.
          instance.currentLevel = -1;
          instance.loadSource(url);
          instance.attachMedia(video);
        } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
          setQualityMode('native');
          setQualityLevels([]);
          video.src = url;
        } else {
          setQualityMode('none');
        }
        playback.attachVideo(video);
      } catch (error) {
        useEditorStore
          .getState()
          .toast(
            'error',
            error instanceof Error ? `HLS 加载失败：${error.message}` : 'HLS 加载失败',
          );
      }
    })();
    return () => {
      cancelled = true;
      playback.attachVideo(null);
      video.removeEventListener('loadedmetadata', refresh);
      video.removeEventListener('resize', refresh);
      video.removeEventListener('timeupdate', drawFromVideo);
      video.removeEventListener('seeked', drawFromVideo);
      video.removeEventListener('pause', drawFromVideo);
      if (hlsRef.current === hls) hlsRef.current = null;
      hls?.destroy();
      video.removeAttribute('src');
      video.load();
    };
  }, [assetId, canHls, cacheKey, onIntrinsicSize]);

  const selectQuality = (value: string) => {
    if (value === 'auto') {
      setSelectedQuality('auto');
      if (hlsRef.current) hlsRef.current.currentLevel = -1;
      return;
    }
    const level = Number(value);
    if (!Number.isInteger(level)) return;
    setSelectedQuality(level);
    // hls.js switches level without reloading media, preserving currentTime
    // and the play/pause state; JASSUB PlayRes is unaffected.
    if (hlsRef.current) hlsRef.current.currentLevel = level;
  };

  const activeQuality = qualityOptions.find((level) => level.index === activeLevel);
  const autoQualityLabel =
    qualityMode === 'native'
      ? '自动（浏览器管理）'
      : qualityMode === 'loading'
        ? '自动（加载中…）'
        : qualityOptions.length > 1
          ? '自动（ABR）'
          : '自动';
  const qualityDisabled =
    qualityMode !== 'hls' || qualityOptions.length <= 1 || !canHls;

  const diagnostics = [...playResDiagnostics, ...fontDiagnostics];

  return (
    <div className="video-panel" data-testid="video-panel">
      <div className="video-canvas-wrap" ref={wrapRef} tabIndex={0} data-focus-context="video">
        {canHls ? (
          <div
            className="video-stage"
            data-testid="video-stage"
            style={{
              background: 'transparent',
              width: stageWidth > 0 ? `${stageWidth}px` : '100%',
              height: stageHeight > 0 ? `${stageHeight}px` : 'auto',
              aspectRatio:
                stageWidth > 0 && stageHeight > 0 ? `${stageWidth}/${stageHeight}` : '16 / 9',
            }}
          >
            <video
              ref={videoRef}
              className="video-el"
              data-testid="video-el"
              style={{ background: 'transparent' }}
              playsInline
              preload="metadata"
            />
            <div ref={jassubLayerRef} className="jassub-layer" data-testid="jassub-layer" />
            {previewLoading && (
              <div className="video-placeholder" data-testid="jassub-loading">
                正在加载 libass/JASSUB 字幕渲染器…
              </div>
            )}
            {previewError && (
              <div className="video-placeholder warn-text" data-testid="jassub-error">
                字幕预览渲染失败：{previewError}
              </div>
            )}
            {!previewError && diagnostics.length > 0 && (
              <div className="preview-diagnostics" title={diagnostics.join('\n')}>
                预览诊断：{diagnostics[0]}
                {diagnostics.length > 1 ? `（另 ${diagnostics.length - 1} 条）` : ''}
              </div>
            )}
          </div>
        ) : (
          <>
            {!remote && !remoteWaiting && <canvas ref={canvasRef} />}
            {remoteWaiting && <div className="video-placeholder">{placeholder}</div>}
          </>
        )}
      </div>
      <PlaybackProgressBar />
      <div className="transport">
        <button
          className="tool-btn"
          title="后退一帧 (←)"
          onClick={() => playback.stepFrame(-1)}
        >
          ⏮
        </button>
        <button
          className="tool-btn"
          title={playing ? '全局暂停 (Ctrl+P)' : '全局播放 (Ctrl+P)'}
          onClick={() => {
            audioEngine.stop();
            playback.toggle();
          }}
        >
          <Icon name={playing ? 'pause' : 'play'} />
        </button>
        <button
          className="tool-btn"
          title="停止"
          onClick={() => {
            playback.pause();
            playback.seek(0);
          }}
        >
          <Icon name="stop" />
        </button>
        <button className="tool-btn" title="前进一帧 (→)" onClick={() => playback.stepFrame(1)}>
          ⏭
        </button>
        <span className="time-display" title="当前时间 / 帧号">
          {formatClockMs(videoTimeMs)} · {msToFrame(videoTimeMs, media?.fps ?? 23.976)}
        </span>
        <span className="ctl-label">
          {media?.width}×{media?.height} @{media?.fps.toFixed(3)}
        </span>
        <span className="spacer" style={{ flex: 1 }} />
        {canHls && (
          <span className="quality-control">
            <span className="ctl-label">画质</span>
            <select
              value={selectedQuality === 'auto' ? 'auto' : String(selectedQuality)}
              disabled={qualityDisabled}
              title={
                qualityDisabled
                  ? qualityMode === 'native'
                    ? 'Safari 原生 HLS 由浏览器管理画质'
                    : '当前媒体没有可选的多档画质'
                  : '选择播放画质；自动模式使用 ABR'
              }
              data-testid="quality-select"
              onChange={(event) => selectQuality(event.target.value)}
            >
              <option value="auto">{autoQualityLabel}</option>
              {qualityMode === 'hls' &&
                qualityOptions.map((level) => (
                  <option key={level.index} value={String(level.index)}>
                    {level.label}
                  </option>
                ))}
            </select>
            {activeQuality && (
              <span className="quality-current" data-testid="quality-current">
                当前 {activeQuality.label}
              </span>
            )}
          </span>
        )}
        <span className="ctl-label">缩放</span>
        <select value={zoom} onChange={(e) => setZoom(Number(e.target.value))}>
          {[25, 50, 62.5, 75, 100].map((z) => (
            <option key={z} value={z}>
              {z}%
            </option>
          ))}
        </select>
      </div>
    </div>
  );
}
