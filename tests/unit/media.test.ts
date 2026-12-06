import { describe, expect, it } from 'vitest';
import {
  isMediaProcessing,
  mediaProgressPercent,
  mediaProgressText,
  mediaStageLabel,
} from '../../src/utils/media';
import type { MediaStatus } from '../../src/types';

function media(patch: Partial<MediaStatus>): MediaStatus {
  return {
    state: 'queued',
    progress: 0,
    backend: 'cpu',
    durationMs: 0,
    width: 0,
    height: 0,
    fps: 0,
    tracks: [],
    ...patch,
  };
}

describe('媒体处理进度展示', () => {
  it('把后端阶段映射为中文并显示真实百分比', () => {
    expect(mediaStageLabel('probing')).toBe('分析媒体');
    expect(mediaStageLabel('spectrum')).toBe('生成频谱');
    expect(mediaStageLabel('transcoding')).toBe('转码中');
    expect(mediaProgressText(media({ state: 'transcoding', progress: 0.42 }))).toBe('转码中 42%');
    expect(mediaProgressPercent(media({ progress: 1.2 }))).toBe(100);
    expect(mediaProgressPercent(media({ progress: -0.2 }))).toBe(0);
  });

  it('终态与未添加不再显示处理百分比', () => {
    expect(mediaProgressText(media({ state: 'none' }))).toContain('未添加');
    expect(mediaProgressText(media({ state: 'ready', backend: 'qsv', progress: 1 }))).toContain(
      '就绪（qsv）',
    );
    expect(mediaProgressText(media({ state: 'failed', error: 'ffmpeg failed' }))).toContain(
      'ffmpeg failed',
    );
    expect(mediaProgressText(media({ state: 'cancelled' }))).toBe('已取消');
  });

  it('只有处理中的状态会触发轮询', () => {
    expect(isMediaProcessing('queued')).toBe(true);
    expect(isMediaProcessing('probing')).toBe(true);
    expect(isMediaProcessing('spectrum')).toBe(true);
    expect(isMediaProcessing('transcoding')).toBe(true);
    expect(isMediaProcessing('ready')).toBe(false);
    expect(isMediaProcessing('failed')).toBe(false);
    expect(isMediaProcessing('cancelled')).toBe(false);
    expect(isMediaProcessing('none')).toBe(false);
  });
});
