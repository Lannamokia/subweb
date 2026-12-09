/**
 * 视频整体播放进度条。
 *
 * - 轨道定位通过 playback.seek 统一进入真实 video/mock 时钟，不直接操作 video。
 * - 时间轴标记来自 presence.editingLineId，按行起点映射到总时长。
 * - 标记放在独立 marker lane 中，不覆盖可拖动轨道。
 */
import { useCallback, useMemo, useRef, useState } from 'react';
import type { PresenceUser, SubtitleLine } from '../types';
import { playback } from '../media/playback';
import { useEditorStore } from '../store/editorStore';
import { formatClockMs } from '../utils/time';
import { findNearestKeyframe } from '../utils/keyframes';

const MARKER_CLUSTER_EPSILON = 0.008;

interface MarkerInfo {
  key: string;
  user: PresenceUser;
  line: SubtitleLine;
  lineIndex: number;
  leftPct: number;
  label: string;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function markerLabel(user: PresenceUser, line: SubtitleLine, lineIndex: number): string {
  const name = user.isSelf ? (user.name ? `${user.name}（你）` : '你') : user.name || '协作者';
  return `${name} 正在编辑第 ${lineIndex + 1} 行 · 起点 ${formatClockMs(line.startMs)}`;
}

function buildMarkers(
  presence: PresenceUser[],
  lines: SubtitleLine[],
  duration: number,
): MarkerInfo[] {
  if (!(duration > 0) || !Number.isFinite(duration)) return [];

  const byId = new Map(lines.map((line, index) => [line.id, { line, index }]));
  const raw: Array<{ user: PresenceUser; line: SubtitleLine; lineIndex: number; ratio: number }> = [];

  for (const user of presence) {
    if (!user.editingLineId) continue;
    const hit = byId.get(user.editingLineId);
    if (!hit) continue;
    const start = hit.line.startMs;
    if (!Number.isFinite(start) || start < 0 || start > duration) continue;
    raw.push({
      user,
      line: hit.line,
      lineIndex: hit.index,
      ratio: start / duration,
    });
  }

  raw.sort((a, b) => a.ratio - b.ratio || a.user.id.localeCompare(b.user.id));

  const markers: MarkerInfo[] = [];
  let index = 0;
  while (index < raw.length) {
    let end = index + 1;
    while (
      end < raw.length &&
      raw[end].ratio - raw[index].ratio <= MARKER_CLUSTER_EPSILON
    ) {
      end += 1;
    }

    const group = raw.slice(index, end);
    const step = group.length > 1 ? Math.min(3, 10 / (group.length - 1)) : 0;
    const positions = group.map((item, offset) => item.ratio * 100 + (offset - (group.length - 1) / 2) * step);
    const min = Math.min(...positions);
    const max = Math.max(...positions);
    const shift = min < 0 ? -min : max > 100 ? 100 - max : 0;

    group.forEach((item, offset) => {
      markers.push({
        key: `${item.user.id}:${item.line.id}`,
        user: item.user,
        line: item.line,
        lineIndex: item.lineIndex,
        leftPct: clamp(positions[offset] + shift, 0, 100),
        label: markerLabel(item.user, item.line, item.lineIndex),
      });
    });
    index = end;
  }

  return markers;
}

export function PlaybackProgressBar() {
  const media = useEditorStore((s) => s.media);
  const videoTimeMs = useEditorStore((s) => s.videoTimeMs);
  const lines = useEditorStore((s) => s.lines);
  const presence = useEditorStore((s) => s.presence);

  const duration = media?.durationMs ?? 0;
  const enabled = Number.isFinite(duration) && duration > 0;
  const safeDuration = enabled ? duration : 0;
  const currentMs = enabled && Number.isFinite(videoTimeMs) ? clamp(videoTimeMs, 0, safeDuration) : 0;
  const ratio = enabled ? currentMs / safeDuration : 0;

  const markers = useMemo(
    () => buildMarkers(presence, lines, safeDuration),
    [presence, lines, safeDuration],
  );

  const trackRef = useRef<HTMLDivElement>(null);
  const draggingRef = useRef(false);
  const [dragging, setDragging] = useState(false);

  const seekFromClientX = useCallback(
    (clientX: number) => {
      const track = trackRef.current;
      if (!track || !enabled || safeDuration <= 0) return;
      const rect = track.getBoundingClientRect();
      if (!(rect.width > 0)) return;
      const nextRatio = clamp((clientX - rect.left) / rect.width, 0, 1);
      playback.seek(nextRatio * safeDuration);
    },
    [enabled, safeDuration],
  );

  const onPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!enabled || event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    draggingRef.current = true;
    setDragging(true);
    seekFromClientX(event.clientX);
  };

  const onPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current) return;
    event.preventDefault();
    event.stopPropagation();
    seekFromClientX(event.clientX);
  };

  const finishDrag = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current) return;
    event.preventDefault();
    event.stopPropagation();
    draggingRef.current = false;
    setDragging(false);
    const track = event.currentTarget;
    if (track.hasPointerCapture?.(event.pointerId)) {
      track.releasePointerCapture?.(event.pointerId);
    }
  };

  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (!enabled) return;

    if (event.key === 'Home' || event.key === 'End') {
      event.preventDefault();
      event.stopPropagation();
      playback.seek(event.key === 'Home' ? 0 : safeDuration);
      return;
    }

    // Ctrl/Alt/Meta 组合不映射为逐帧或关键帧，避免和全局命令/原生行为冲突。
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;

    const direction: -1 | 1 = event.key === 'ArrowLeft' ? -1 : 1;
    event.preventDefault();
    event.stopPropagation();

    if (event.shiftKey) {
      const state = useEditorStore.getState();
      const target = findNearestKeyframe(state.keyframes, state.videoTimeMs, direction);
      if (target !== null) playback.seek(target);
      return;
    }

    playback.stepFrame(direction);
  };

  return (
    <div
      className={`playback-progress${enabled ? '' : ' disabled'}${dragging ? ' dragging' : ''}`}
      data-testid="playback-progress"
    >
      <div className="playback-marker-lane" data-testid="playback-marker-lane">
        {markers.map((marker) => (
          <span
            key={marker.key}
            className="playback-presence-marker"
            data-testid="playback-presence-marker"
            data-user-id={marker.user.id}
            style={{ left: `${marker.leftPct}%`, background: marker.user.color || 'var(--accent)' }}
            role="img"
            tabIndex={0}
            aria-label={marker.label}
            title={marker.label}
            data-tooltip={marker.label}
          />
        ))}
      </div>
      <div
        ref={trackRef}
        className="playback-track"
        role="slider"
        aria-label="媒体播放进度"
        aria-valuemin={0}
        aria-valuemax={enabled ? Math.round(safeDuration) : 0}
        aria-valuenow={enabled ? Math.round(currentMs) : 0}
        aria-valuetext={`${formatClockMs(currentMs)} / ${formatClockMs(safeDuration)}`}
        aria-disabled={!enabled}
        aria-orientation="horizontal"
        tabIndex={enabled ? 0 : -1}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={finishDrag}
        onPointerCancel={finishDrag}
        onLostPointerCapture={() => {
          draggingRef.current = false;
          setDragging(false);
        }}
        onKeyDown={onKeyDown}
      >
        <span className="playback-rail" aria-hidden="true" />
        <span
          className="playback-played"
          data-testid="playback-played"
          style={{ width: `${ratio * 100}%` }}
          aria-hidden="true"
        />
        <span
          className="playback-thumb"
          data-testid="playback-thumb"
          style={{ left: `${ratio * 100}%` }}
          aria-hidden="true"
        />
      </div>
    </div>
  );
}
