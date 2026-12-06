/**
 * 底部状态栏：时间、与活动行起终点的偏移、频谱缩放、媒体状态、视图切换。
 */
import { useEditorStore } from '../store/editorStore';
import { formatClockMs, formatSignedMs } from '../utils/time';
import { mediaProgressText } from '../utils/media';
import type { ViewMode } from '../types';
import { isRemoteMode } from '../services/service';

const VIEWS: { mode: ViewMode; label: string }[] = [
  { mode: 'full', label: '完整' },
  { mode: 'subtitles-only', label: '仅字幕' },
  { mode: 'video-subtitles', label: '视频+字幕' },
  { mode: 'audio-subtitles', label: '音频+字幕' },
];

export function StatusBar() {
  const videoTimeMs = useEditorStore((s) => s.videoTimeMs);
  const active = useEditorStore((s) => s.lines.find((l) => l.id === s.selection.activeId));
  const prefs = useEditorStore((s) => s.prefs);
  const setPrefs = useEditorStore((s) => s.setPrefs);
  const media = useEditorStore((s) => s.media);
  const simulatePeer = useEditorStore((s) => s.simulatePeerEditActiveLine);

  return (
    <div className="status-bar" data-testid="status-bar">
      <span className="mono">{formatClockMs(videoTimeMs)}</span>
      {active && (
        <span className="mono" title="播放位置相对活动行起点/终点">
          {formatSignedMs(videoTimeMs - active.startMs)}; {formatSignedMs(videoTimeMs - active.endMs)}
        </span>
      )}
      <span className="ctl-label" data-testid="media-progress">
        媒体：{mediaProgressText(media)}
      </span>
      <span className="spacer" />
      {!isRemoteMode() && (
        <button
          className="ctl-btn"
          title="演示：让虚拟协作者修改当前活动行，用于触发冲突 UI"
          onClick={simulatePeer}
        >
          模拟协作者修改
        </button>
      )}
      <span className="ctl-label">视图</span>
      {VIEWS.map((v) => (
        <button
          key={v.mode}
          className={`ctl-btn ${prefs.viewMode === v.mode ? 'active' : ''}`}
          onClick={() => setPrefs({ viewMode: v.mode })}
        >
          {v.label}
        </button>
      ))}
      <span className="ctl-label">{Math.round(prefs.pxPerSec)} px/s</span>
    </div>
  );
}
