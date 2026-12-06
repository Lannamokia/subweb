/** Human-readable media pipeline stages shared by status bar and dialogs. */
import type { MediaState, MediaStatus } from '../types';

const STAGE_LABELS: Record<MediaState, string> = {
  none: '未添加',
  queued: '排队中',
  probing: '分析媒体',
  spectrum: '生成频谱',
  transcoding: '转码中',
  ready: '就绪',
  failed: '处理失败',
  cancelled: '已取消',
};

export function isMediaProcessing(state: MediaState | undefined): boolean {
  return (
    state === 'queued' ||
    state === 'probing' ||
    state === 'spectrum' ||
    state === 'transcoding'
  );
}

export function mediaStageLabel(state: MediaState | undefined): string {
  return state ? STAGE_LABELS[state] : STAGE_LABELS.none;
}

/** Percentage for the backend processing pipeline (never upload progress). */
export function mediaProgressPercent(media: MediaStatus | null): number {
  if (!media) return 0;
  return Math.max(0, Math.min(100, Math.round(media.progress * 100)));
}

export function mediaProgressText(media: MediaStatus | null): string {
  if (!media || media.state === 'none') return '未添加（字幕编辑不受影响）';
  if (media.state === 'ready') {
    return `就绪（${media.backend}${media.qsvLowPowerUsed ? ' · low_power' : ''}${
      media.profileName ? ` · ${media.profileName}` : ''
    }）`;
  }
  if (media.state === 'failed') return `处理失败${media.error ? `：${media.error}` : ''}`;
  if (media.state === 'cancelled') return '已取消';
  return `${mediaStageLabel(media.state)} ${mediaProgressPercent(media)}%`;
}
