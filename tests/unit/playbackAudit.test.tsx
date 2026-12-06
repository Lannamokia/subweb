import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectMeta } from '../../src/types';

const { reportPlayback } = vi.hoisted(() => ({ reportPlayback: vi.fn() }));

vi.mock('../../src/services/service', () => ({
  isRemoteMode: () => true,
  getRemoteBackend: () => ({ reportPlayback }),
}));

import { PlaybackAudit } from '../../src/components/PlaybackAudit';
import { useEditorStore } from '../../src/store/editorStore';

const meta: ProjectMeta = {
  id: 'project-1',
  name: '审计项目',
  chineseStyle: '中文',
  foreignStyle: '外文',
  scriptInfo: {},
  extraSections: [],
  createdBy: '管理员',
  auditEnabled: true,
};

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
  });
}

describe('播放心跳审计', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    reportPlayback.mockClear();
    reportPlayback.mockResolvedValue(true);
    useEditorStore.setState({
      meta,
      playing: false,
      videoTimeMs: 0,
      selection: { ids: [], activeId: null, anchorId: null },
    });
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => 'visible',
    });
  });

  it('播放时上报 start、30 秒 heartbeat，并在停止/卸载时上报 stop', async () => {
    const view = render(<PlaybackAudit />);
    await flush();
    expect(reportPlayback).not.toHaveBeenCalled();

    act(() => useEditorStore.getState().setPlaying(true));
    await flush();
    expect(reportPlayback).toHaveBeenCalledWith('start', 0, null);

    act(() => {
      useEditorStore.setState({ videoTimeMs: 42_000 });
      vi.advanceTimersByTime(30_000);
    });
    await flush();
    expect(reportPlayback).toHaveBeenCalledWith('heartbeat', 42_000, null);

    act(() => useEditorStore.getState().setPlaying(false));
    await flush();
    expect(reportPlayback).toHaveBeenLastCalledWith('stop', 42_000, null);

    act(() => useEditorStore.getState().setPlaying(true));
    await flush();
    const calls = reportPlayback.mock.calls.length;
    view.unmount();
    await flush();
    expect(reportPlayback.mock.calls.length).toBe(calls + 1);
    expect(reportPlayback).toHaveBeenLastCalledWith('stop', 42_000, null);
  });

  it('页面隐藏时停止，重新可见且仍在播放时重新开始', async () => {
    render(<PlaybackAudit />);
    await flush();
    act(() => useEditorStore.getState().setPlaying(true));
    await flush();

    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => 'hidden',
    });
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await flush();
    expect(reportPlayback).toHaveBeenLastCalledWith('stop', 0, null);

    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => 'visible',
    });
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await flush();
    expect(reportPlayback).toHaveBeenCalledWith('start', 0, null);
  });

  it('服务端返回失效后停止心跳，不再无限上报', async () => {
    reportPlayback.mockResolvedValueOnce(true).mockResolvedValue(false);
    render(<PlaybackAudit />);
    await flush();
    act(() => useEditorStore.getState().setPlaying(true));
    await flush();
    act(() => vi.advanceTimersByTime(30_000));
    await flush();
    const calls = reportPlayback.mock.calls.length;
    act(() => vi.advanceTimersByTime(120_000));
    await flush();
    expect(reportPlayback.mock.calls.length).toBe(calls);
  });
});
