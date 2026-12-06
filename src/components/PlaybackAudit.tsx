/**
 * 播放心跳审计：仅在项目启用审计时上报 start/heartbeat/stop。
 * 页面隐藏、关闭、项目切换或组件卸载时停止；失败静默，不影响播放。
 */
import { useEffect } from 'react';
import { getRemoteBackend, isRemoteMode } from '../services/service';
import { useEditorStore } from '../store/editorStore';

const HEARTBEAT_MS = 30_000;

export function PlaybackAudit() {
  const enabled = useEditorStore((s) => isRemoteMode() && !!s.meta?.auditEnabled);

  useEffect(() => {
    if (!enabled) return;
    const remote = getRemoteBackend();
    let started = false;
    let timer: number | undefined;
    let resumeWhenVisible = false;

    const position = () => useEditorStore.getState().videoTimeMs;
    const lineId = () => useEditorStore.getState().selection.activeId;

    const stop = (report = true) => {
      if (timer) window.clearInterval(timer);
      timer = undefined;
      if (started && report) void remote.reportPlayback('stop', position(), lineId());
      started = false;
    };

    const begin = () => {
      if (started) return;
      started = true;
      void remote.reportPlayback('start', position(), lineId()).then((ok) => {
        if (!ok) {
          started = false;
          return;
        }
        if (timer) window.clearInterval(timer);
        timer = window.setInterval(() => {
          if (!started) return;
          void remote.reportPlayback('heartbeat', position(), lineId()).then((alive) => {
            if (!alive) stop(false);
          });
        }, HEARTBEAT_MS);
      });
    };

    const onVisibility = () => {
      if (document.visibilityState === 'hidden') {
        resumeWhenVisible = started;
        stop();
      } else if (resumeWhenVisible && useEditorStore.getState().playing) {
        resumeWhenVisible = false;
        begin();
      }
    };

    const onPageHide = () => stop();

    const unsubscribe = useEditorStore.subscribe((state, previous) => {
      if (state.playing === previous.playing) return;
      if (state.playing) begin();
      else stop();
    });

    window.addEventListener('pagehide', onPageHide);
    window.addEventListener('beforeunload', onPageHide);
    document.addEventListener('visibilitychange', onVisibility);
    if (useEditorStore.getState().playing) begin();

    return () => {
      unsubscribe();
      window.removeEventListener('pagehide', onPageHide);
      window.removeEventListener('beforeunload', onPageHide);
      document.removeEventListener('visibilitychange', onVisibility);
      stop();
    };
  }, [enabled]);

  return null;
}
