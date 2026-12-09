import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { PlaybackProgressBar } from '../../src/components/PlaybackProgressBar';
import { playback } from '../../src/media/playback';
import { useEditorStore } from '../../src/store/editorStore';
import { getMockBackend } from '../../src/services/mock/mockBackend';
import type { PresenceUser, SubtitleLine } from '../../src/types';

if (typeof window.PointerEvent === 'undefined') {
  class MockPointerEvent extends MouseEvent {
    pointerId: number;

    constructor(type: string, init: PointerEventInit = {}) {
      super(type, init);
      this.pointerId = init.pointerId ?? 0;
    }
  }
  Object.defineProperty(window, 'PointerEvent', {
    configurable: true,
    value: MockPointerEvent,
  });
}

const DURATION = 10_000;

function makeLine(id: string, startMs: number): SubtitleLine {
  return {
    id,
    comment: false,
    layer: 0,
    startMs,
    endMs: startMs + 900,
    style: 'Default',
    actor: '',
    marginL: 0,
    marginR: 0,
    marginV: 0,
    effect: '',
    text: id,
    version: 1,
    updatedBy: 'seed',
    updatedAt: 1,
  };
}

function user(
  id: string,
  name: string,
  color: string,
  isSelf: boolean,
  editingLineId: string | null,
): PresenceUser {
  return { id, name, color, isSelf, editingLineId, lastActiveAt: 1 };
}

async function setupLines(lines: SubtitleLine[]): Promise<void> {
  await getMockBackend().resetDemo();
  await useEditorStore.getState().init();
  const media = useEditorStore.getState().media;
  if (!media) throw new Error('demo media missing');
  useEditorStore.setState({
    lines,
    media: { ...media, durationMs: DURATION, fps: 25 },
    videoTimeMs: 2500,
    presence: [],
    keyframes: [],
    selection: { ids: [], activeId: null, anchorId: null },
  });
}

function trackSlider(): HTMLElement {
  const track = screen.getByRole('slider', { name: '媒体播放进度' });
  Object.defineProperty(track, 'getBoundingClientRect', {
    configurable: true,
    value: () => ({
      x: 0,
      y: 0,
      left: 0,
      top: 0,
      right: 1000,
      bottom: 11,
      width: 1000,
      height: 11,
      toJSON: () => ({}),
    }),
  });
  Object.defineProperty(track, 'setPointerCapture', { configurable: true, value: vi.fn() });
  Object.defineProperty(track, 'hasPointerCapture', {
    configurable: true,
    value: vi.fn(() => true),
  });
  Object.defineProperty(track, 'releasePointerCapture', {
    configurable: true,
    value: vi.fn(),
  });
  return track;
}

describe('PlaybackProgressBar', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  beforeEach(async () => {
    cleanup();
    await setupLines([makeLine('l0', 1000), makeLine('l1', 5000), makeLine('l2', 8000)]);
  });

  it('显示播放比例与 slider 可访问属性', () => {
    render(<PlaybackProgressBar />);
    const slider = screen.getByRole('slider', { name: '媒体播放进度' });
    expect(slider).toHaveAttribute('aria-valuemin', '0');
    expect(slider).toHaveAttribute('aria-valuemax', '10000');
    expect(slider).toHaveAttribute('aria-valuenow', '2500');
    expect(slider).toHaveAttribute('aria-valuetext', '0:00:02.500 / 0:00:10.000');
    expect(slider).toHaveAttribute('tabindex', '0');
    expect(screen.getByTestId('playback-played')).toHaveStyle({ width: '25%' });
    expect(screen.getByTestId('playback-thumb')).toHaveStyle({ left: '25%' });
  });

  it('pointerdown 立即定位，左右边界 clamp 到 0 和 duration', () => {
    render(<PlaybackProgressBar />);
    const track = trackSlider();
    const seek = vi.spyOn(playback, 'seek');

    fireEvent.pointerDown(track, { button: 0, pointerId: 1, clientX: 0 });
    expect(seek).toHaveBeenLastCalledWith(0);
    fireEvent.pointerUp(track, { pointerId: 1 });

    fireEvent.pointerDown(track, { button: 0, pointerId: 2, clientX: 1000 });
    expect(seek).toHaveBeenLastCalledWith(DURATION);
    fireEvent.pointerUp(track, { pointerId: 2 });
  });

  it('拖动过程连续 seek，pointerup 收尾', () => {
    render(<PlaybackProgressBar />);
    const track = trackSlider();
    const seek = vi.spyOn(playback, 'seek');

    fireEvent.pointerDown(track, { button: 0, pointerId: 7, clientX: 500 });
    fireEvent.pointerMove(track, { pointerId: 7, clientX: 250 });
    fireEvent.pointerMove(track, { pointerId: 7, clientX: 1000 });
    fireEvent.pointerUp(track, { pointerId: 7 });

    expect(seek.mock.calls.map((call) => call[0])).toEqual([5000, 2500, 10000]);
    expect(track.releasePointerCapture).toHaveBeenCalledWith(7);
  });

  it('左右逐帧（fps=25）、Shift 跳关键帧、Home/End 到边界且不冒泡', () => {
    useEditorStore.setState({ keyframes: [1000, 3000, 6000] });
    const parent = vi.fn();
    render(
      <div onKeyDown={parent}>
        <PlaybackProgressBar />
      </div>,
    );
    const track = trackSlider();
    const seek = vi.spyOn(playback, 'seek');

    track.focus();
    fireEvent.keyDown(track, { key: 'ArrowRight' });
    expect(seek).toHaveBeenLastCalledWith(2540);
    fireEvent.keyDown(track, { key: 'ArrowLeft' });
    expect(seek).toHaveBeenLastCalledWith(2500);

    fireEvent.keyDown(track, { key: 'ArrowRight', shiftKey: true });
    expect(seek).toHaveBeenLastCalledWith(3000);
    fireEvent.keyDown(track, { key: 'ArrowLeft', shiftKey: true });
    expect(seek).toHaveBeenLastCalledWith(1000);

    fireEvent.keyDown(track, { key: 'End' });
    expect(seek).toHaveBeenLastCalledWith(DURATION);
    fireEvent.keyDown(track, { key: 'Home' });
    expect(seek).toHaveBeenLastCalledWith(0);
    expect(parent).not.toHaveBeenCalled();
  });

  it('无关键帧时 Shift+左右被消耗但不 seek；上下键与修饰组合不映射', () => {
    render(<PlaybackProgressBar />);
    const track = trackSlider();
    const seek = vi.spyOn(playback, 'seek');

    expect(fireEvent.keyDown(track, { key: 'ArrowRight', shiftKey: true })).toBe(false);
    expect(fireEvent.keyDown(track, { key: 'ArrowLeft', shiftKey: true })).toBe(false);
    expect(seek).not.toHaveBeenCalled();

    expect(fireEvent.keyDown(track, { key: 'ArrowUp' })).toBe(true);
    expect(fireEvent.keyDown(track, { key: 'ArrowDown' })).toBe(true);
    expect(fireEvent.keyDown(track, { key: 'ArrowUp', shiftKey: true })).toBe(true);
    expect(fireEvent.keyDown(track, { key: 'ArrowDown', shiftKey: true })).toBe(true);
    expect(fireEvent.keyDown(track, { key: 'ArrowRight', ctrlKey: true })).toBe(true);
    expect(fireEvent.keyDown(track, { key: 'ArrowLeft', altKey: true })).toBe(true);
    expect(seek).not.toHaveBeenCalled();
  });

  it('duration<=0 时禁用且不产生 NaN/除零', () => {
    const media = useEditorStore.getState().media!;
    useEditorStore.setState({
      media: { ...media, durationMs: 0 },
      videoTimeMs: 5000,
      presence: [user('self', '我', '#22c55e', true, 'l0')],
    });
    render(<PlaybackProgressBar />);
    const slider = screen.getByRole('slider', { name: '媒体播放进度' });
    const seek = vi.spyOn(playback, 'seek');
    const track = trackSlider();

    expect(slider).toHaveAttribute('aria-disabled', 'true');
    expect(slider).toHaveAttribute('aria-valuemax', '0');
    expect(slider).toHaveAttribute('aria-valuenow', '0');
    expect(slider).toHaveAttribute('tabindex', '-1');
    expect(screen.getByTestId('playback-played')).toHaveStyle({ width: '0%' });
    expect(screen.queryAllByTestId('playback-presence-marker')).toHaveLength(0);

    fireEvent.pointerDown(track, { button: 0, pointerId: 1, clientX: 500 });
    fireEvent.keyDown(track, { key: 'End' });
    expect(seek).not.toHaveBeenCalled();
  });

  it('只显示有效 presence，区分自己/他人并过滤 null、删除行和越界时间', () => {
    const lines = [
      makeLine('l0', 1000),
      makeLine('l1', 5000),
      makeLine('too-late', 12000),
    ];
    useEditorStore.setState({
      lines,
      presence: [
        user('self', '我', '#22c55e', true, 'l0'),
        user('peer', '小林', '#3b82f6', false, 'l1'),
        user('idle', '空闲', '#999999', false, null),
        user('ghost', '已离开', '#888888', false, 'missing'),
        user('late', '越界', '#777777', false, 'too-late'),
      ],
    });
    render(<PlaybackProgressBar />);

    const markers = screen.getAllByTestId('playback-presence-marker');
    expect(markers).toHaveLength(2);
    expect(markers[0]).toHaveStyle({ left: '10%', background: '#22c55e' });
    expect(markers[1]).toHaveStyle({ left: '50%', background: '#3b82f6' });
    expect(screen.getByLabelText(/我（你） 正在编辑第 1 行 · 起点 0:00:01.000/)).toBeInTheDocument();
    expect(screen.getByLabelText(/小林 正在编辑第 2 行 · 起点 0:00:05.000/)).toBeInTheDocument();
  });

  it('同一/接近位置的多人标记会横向错开而不是互相覆盖', () => {
    const lines = [makeLine('a', 2000), makeLine('b', 2000), makeLine('c', 2100)];
    useEditorStore.setState({
      lines,
      presence: [
        user('a', '甲', '#ef4444', false, 'a'),
        user('b', '乙', '#22c55e', false, 'b'),
        user('c', '丙', '#3b82f6', false, 'c'),
      ],
    });
    render(<PlaybackProgressBar />);

    const lefts = screen
      .getAllByTestId('playback-presence-marker')
      .map((marker) => parseFloat((marker as HTMLElement).style.left));
    expect(lefts).toHaveLength(3);
    expect(new Set(lefts).size).toBe(3);
  });

  it('presence、行起点和媒体时长变化后标记自动更新', () => {
    useEditorStore.setState({
      presence: [user('peer', '小林', '#3b82f6', false, 'l0')],
    });
    render(<PlaybackProgressBar />);
    expect(screen.getByTestId('playback-presence-marker')).toHaveStyle({ left: '10%' });

    const media = useEditorStore.getState().media!;
    act(() => {
      useEditorStore.setState({ media: { ...media, durationMs: 20_000 } });
    });
    expect(screen.getByTestId('playback-presence-marker')).toHaveStyle({ left: '5%' });

    act(() => {
      useEditorStore.setState({
        presence: [user('peer', '小林', '#3b82f6', false, 'l1')],
      });
    });
    expect(screen.getByLabelText(/小林 正在编辑第 2 行/)).toBeInTheDocument();
  });
});
