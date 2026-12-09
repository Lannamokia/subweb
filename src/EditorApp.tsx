/**
 * 应用主布局（对照 Aegisub 截图）：
 * 菜单栏 → 工具栏 → 冲突/查找横幅 →
 * 主工作区（左：视频+传输控制+紧邻的说话人标签条 ｜ 可拖分隔条 ｜
 * 右：频谱+音频按钮+属性行+编辑框）→ 可拖分隔条 → 底部虚拟化字幕表格 → 状态栏。
 * 说话人标签条始终只渲染一个实例：有视频时贴在传输控制下方；无视频时放在
 * 对应编辑区或字幕表格之前。remote 媒体 ready 时按 intrinsic 比例计算视频舞台，
 * 自动覆盖手动左右比例，右侧频谱/编辑区获得剩余宽度；无媒体/mock 保留手动 split。
 * 四种视图：完整 / 仅字幕 / 视频+字幕 / 音频+字幕。
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { MenuBar } from './components/MenuBar';
import { ToolBar } from './components/ToolBar';
import { SpeakerStrip } from './components/SpeakerStrip';
import { VideoPanel } from './components/VideoPanel';
import { SpectrumPanel } from './components/SpectrumPanel';
import { AudioButtons } from './components/AudioButtons';
import { PropertyRows } from './components/PropertyRows';
import { EditBox } from './components/EditBox';
import { SubtitleGrid } from './components/SubtitleGrid';
import { StatusBar } from './components/StatusBar';
import { ProjectWizard } from './components/ProjectWizard';
import { MediaDialog } from './components/MediaDialog';
import { ProfilesDialog } from './components/ProfilesDialog';
import { ProjectFontsDialog } from './components/ProjectFontsDialog';
import { ProjectSecurityDialog } from './components/ProjectSecurityDialog';
import { HardwareDialog } from './components/HardwareDialog';
import { WatermarkOverlay } from './components/WatermarkOverlay';
import { PlaybackAudit } from './components/PlaybackAudit';
import {
  AboutDialog,
  ConflictBanner,
  ExportDialog,
  FindReplaceDialog,
  ShortcutsDialog,
} from './components/Dialogs';
import { EditHistoryDialog } from './components/EditHistoryDialog';
import { StylesDialog } from './components/StylesDialog';
import { VerticalTextDialog } from './components/VerticalTextDialog';
import { MembersDialog } from './components/MembersDialog';
import { GlobalSettingsPage } from './components/GlobalSettingsPage';
import { useEditorStore } from './store/editorStore';
import { useUiStore } from './store/uiStore';
import { installHotkeys } from './store/hotkeys';
import { loadKeyframes } from './store/commands';
import { isRemoteMode } from './services/service';
import { computeVideoLayout } from './utils/videoLayout';

function Toasts() {
  const toasts = useEditorStore((s) => s.toasts);
  return (
    <div className="toast-stack">
      {toasts.map((t) => (
        <div key={t.id} className={`toast ${t.kind}`}>
          {t.message}
        </div>
      ))}
    </div>
  );
}

export function EditorApp() {
  const ready = useEditorStore((s) => s.ready);
  const viewMode = useEditorStore((s) => s.prefs.viewMode);
  const leftWidthPct = useEditorStore((s) => s.prefs.leftWidthPct);
  const setPrefs = useEditorStore((s) => s.setPrefs);
  const dialog = useUiStore((s) => s.dialog);
  const globalSettings = useUiStore((s) => s.globalSettings);
  const [dragging, setDragging] = useState<'h' | 'v' | null>(null);
  const workspaceRef = useRef<HTMLDivElement>(null);
  const media = useEditorStore((s) => s.media);
  const speakerStripVisible = useEditorStore((s) => s.prefs.speakerStripVisible);
  const [workspaceSize, setWorkspaceSize] = useState({ width: 0, height: 0 });
  const [chromeSize, setChromeSize] = useState({ transport: 34, speaker: 30 });
  const [videoAspect, setVideoAspect] = useState<number | null>(null);

  useEffect(() => {
    void (async () => {
      await useEditorStore.getState().init();
      await loadKeyframes();
    })();
    // 支持 #/settings 直接访问全局设置（页面内部做管理员权限校验）
    if (window.location.hash === '#/settings') {
      useUiStore.getState().openGlobalSettings();
    }
    const uninstall = installHotkeys();
    return uninstall;
  }, []);

  // 分隔条拖拽
  useEffect(() => {
    if (!dragging) return;
    const onMove = (e: PointerEvent) => {
      if (dragging === 'h' && workspaceRef.current) {
        const rect = workspaceRef.current.getBoundingClientRect();
        const pct = ((e.clientX - rect.left) / rect.width) * 100;
        setPrefs({ leftWidthPct: Math.max(20, Math.min(80, pct)) });
      } else if (dragging === 'v') {
        const h = window.innerHeight - e.clientY - 24;
        setPrefs({ gridHeightPx: Math.max(80, Math.min(window.innerHeight - 320, h)) });
      }
    };
    const onUp = () => setDragging(null);
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
  }, [dragging, setPrefs]);

  useEffect(() => {
    if (media?.width && media.width > 0 && media.height > 0) {
      setVideoAspect(media.width / media.height);
    } else {
      setVideoAspect(null);
    }
  }, [media?.assetId, media?.width, media?.height, media?.state]);

  const handleIntrinsicSize = useCallback((width: number, height: number) => {
    if (width > 0 && height > 0) setVideoAspect(width / height);
  }, []);

  useLayoutEffect(() => {
    const workspace = workspaceRef.current;
    if (!workspace) return;
    let frame = 0;
    const observed = new Set<Element>();
    const observer = new ResizeObserver(() => schedule());
    const observe = (element: Element | null) => {
      if (element && !observed.has(element)) {
        observer.observe(element);
        observed.add(element);
      }
    };
    const measure = () => {
      const rect = workspace.getBoundingClientRect();
      const nextWidth = Math.max(0, rect.width);
      const nextHeight = Math.max(0, rect.height);
      setWorkspaceSize((previous) =>
        Math.abs(previous.width - nextWidth) < 0.5 &&
        Math.abs(previous.height - nextHeight) < 0.5
          ? previous
          : { width: nextWidth, height: nextHeight },
      );
      const transport = workspace.querySelector('.transport');
      const progress = workspace.querySelector('.playback-progress');
      const speaker = workspace.querySelector('.speaker-strip');
      observe(transport);
      observe(progress);
      observe(speaker);
      const transportHeight =
        (transport?.getBoundingClientRect().height ?? 0) +
        (progress?.getBoundingClientRect().height ?? 0);
      const speakerHeight = speaker?.getBoundingClientRect().height ?? 0;
      setChromeSize((previous) =>
        Math.abs(previous.transport - transportHeight) < 0.5 &&
        Math.abs(previous.speaker - speakerHeight) < 0.5
          ? previous
          : { transport: transportHeight, speaker: speakerHeight },
      );
    };
    const schedule = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(measure);
    };
    observer.observe(workspace);
    schedule();
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
    };
  }, [ready, viewMode, speakerStripVisible, media?.assetId, media?.state]);

  const autoLayout =
    isRemoteMode() &&
    media?.state === 'ready' &&
    !!videoAspect &&
    workspaceSize.width > 0 &&
    workspaceSize.height > 0;
  const videoLayout = autoLayout
    ? computeVideoLayout({
        workspaceWidth: workspaceSize.width,
        workspaceHeight: workspaceSize.height,
        aspect: videoAspect,
        transportHeight: chromeSize.transport,
        speakerStripHeight: chromeSize.speaker,
        rightMinWidth: viewMode === 'full' ? 420 : 360,
        splitterWidth: 0,
      })
    : null;

  if (!ready) {
    return (
      <div className="loading-screen">
        <div className="spin" />
        <div>{isRemoteMode() ? '正在加载项目…' : '正在加载演示项目（mock 服务）…'}</div>
      </div>
    );
  }

  const showVideo = viewMode === 'full' || viewMode === 'video-subtitles';
  const showSpectrum = viewMode === 'full' || viewMode === 'audio-subtitles';
  const showWorkspace = viewMode !== 'subtitles-only';

  return (
    <div className="app-shell">
      <MenuBar />
      <ToolBar />
      <ConflictBanner />
      {showWorkspace && (
        <div className="workspace" ref={workspaceRef}>
          {showVideo && (
            <div
              className="workspace-col video-workspace-col"
              style={{
                width: videoLayout
                  ? `${videoLayout.leftWidth}px`
                  : viewMode === 'full'
                    ? `${leftWidthPct}%`
                    : '55%',
                flex: 'none',
              }}
            >
              <VideoPanel
                stageWidth={videoLayout?.videoWidth ?? 0}
                stageHeight={videoLayout?.videoHeight ?? 0}
                onIntrinsicSize={handleIntrinsicSize}
              />
              <div className="speaker-strip-slot">
                <SpeakerStrip />
              </div>
            </div>
          )}
          {showVideo && (showSpectrum || viewMode === 'video-subtitles') && !videoLayout && (
            <div
              className={`split-h ${dragging === 'h' ? 'dragging' : ''}`}
              onPointerDown={() => setDragging('h')}
              title="拖动调整视频/频谱比例"
            />
          )}
          {showSpectrum && (
            <div className="workspace-col" style={{ flex: 1 }}>
              <SpectrumPanel />
              {viewMode === 'full' && (
                <div className="edit-panel" style={{ height: 196 }}>
                  <AudioButtons />
                  <PropertyRows />
                  <EditBox />
                </div>
              )}
            </div>
          )}
          {showSpectrum && viewMode === 'audio-subtitles' && (
            <div className="edit-panel workspace-col" style={{ flex: 1, borderTop: 'none', borderLeft: '1px solid var(--panel-border)' }}>
              <div className="speaker-strip-slot">
                <SpeakerStrip />
              </div>
              <AudioButtons />
              <PropertyRows />
              <EditBox />
            </div>
          )}
          {viewMode === 'video-subtitles' && (
            <div className="edit-panel workspace-col" style={{ flex: 1, borderTop: 'none' }}>
              <AudioButtons />
              <PropertyRows />
              <EditBox />
            </div>
          )}
        </div>
      )}
      {viewMode === 'subtitles-only' && (
        <div className="speaker-strip-slot">
          <SpeakerStrip />
        </div>
      )}
      <div
        className={`split-v ${dragging === 'v' ? 'dragging' : ''}`}
        onPointerDown={() => setDragging('v')}
        title="拖动调整表格高度"
      />
      <SubtitleGrid />
      <StatusBar />
      <Toasts />
      <WatermarkOverlay />
      <PlaybackAudit />
      {dialog === 'wizard' && <ProjectWizard />}
      {dialog === 'find' && <FindReplaceDialog />}
      {dialog === 'history' && <EditHistoryDialog />}
      {dialog === 'shortcuts' && <ShortcutsDialog />}
      {dialog === 'export' && <ExportDialog />}
      {dialog === 'about' && <AboutDialog />}
      {dialog === 'media' && <MediaDialog />}
      {dialog === 'profiles' && <ProfilesDialog />}
      {dialog === 'fonts' && <ProjectFontsDialog />}
      {dialog === 'security' && <ProjectSecurityDialog />}
      {dialog === 'hardware' && <HardwareDialog />}
      {dialog === 'styles' && <StylesDialog />}
      {dialog === 'verticalText' && <VerticalTextDialog />}
      {dialog === 'members' && <MembersDialog />}
      {globalSettings && <GlobalSettingsPage />}
    </div>
  );
}
