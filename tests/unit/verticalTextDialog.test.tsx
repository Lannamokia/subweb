import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { VerticalTextDialog } from '../../src/components/VerticalTextDialog';
import { allCommands } from '../../src/store/commands';
import { useEditorStore } from '../../src/store/editorStore';
import { useUiStore } from '../../src/store/uiStore';
import type { VerticalTextResult } from '../../src/services/api';
import { getMockBackend } from '../../src/services/mock/mockBackend';

if (typeof window !== 'undefined' && !('PointerEvent' in window)) {
  class TestPointerEvent extends MouseEvent {
    pointerId: number;
    constructor(type: string, params: MouseEventInit & { pointerId?: number } = {}) {
      super(type, params);
      this.pointerId = params.pointerId ?? 0;
    }
  }
  Object.defineProperty(window, 'PointerEvent', { configurable: true, value: TestPointerEvent });
}

async function setup() {
  await getMockBackend().resetDemo();
  await useEditorStore.getState().init();
  useEditorStore.setState({
    undoStack: [],
    redoStack: [],
    selection: { ids: [], activeId: null, anchorId: null },
  });
  useUiStore.setState({ dialog: null });
}

describe('竖排文字 UI', () => {
  beforeEach(async () => {
    cleanup();
    await setup();
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    useEditorStore.getState().teardown();
  });

  it('自动化菜单命令在选中行时可用', () => {
    const command = allCommands().find((item) => item.id === 'tools.verticalText');
    expect(command).toBeTruthy();
    expect(command?.menu).toEqual(['自动化']);
    expect(command?.enabled?.()).toBe(false);
    const line = useEditorStore.getState().lines[0];
    useEditorStore.setState({ selection: { ids: [line.id], activeId: line.id, anchorId: line.id } });
    expect(command?.enabled?.()).toBe(true);
  });

  it('菜单打开前落盘待保存文本，预览使用新 version/revision 与新文本', async () => {
    const state = useEditorStore.getState();
    const source = state.lines[0];
    const oldVersion = source.version;
    const oldRevision = state.revision;
    useEditorStore.setState({
      selection: { ids: [source.id], activeId: source.id, anchorId: source.id },
    });
    useEditorStore.getState().setDraftText([source.id], '菜单新文本');
    expect(useEditorStore.getState().saveState).toBe('dirty');

    const backend = getMockBackend();
    const requests: Array<Parameters<typeof backend.verticalTextPreview>[0]> = [];
    let previewResult: VerticalTextResult | null = null;
    const original = backend.verticalTextPreview.bind(backend);
    vi.spyOn(backend, 'verticalTextPreview').mockImplementation(async (request) => {
      requests.push(request);
      const result = await original(request);
      previewResult = result;
      return result;
    });

    function DialogHost() {
      const open = useUiStore((state) => state.dialog === 'verticalText');
      return open ? <VerticalTextDialog /> : null;
    }

    render(<DialogHost />);
    allCommands()
      .find((command) => command.id === 'tools.verticalText')!
      .run();

    expect(await screen.findByTestId('vertical-text-dialog', {}, { timeout: 5000 })).toBeVisible();
    await waitFor(() => expect(requests.length).toBeGreaterThan(0), { timeout: 3000 });

    const flushed = useEditorStore.getState();
    const flushedSource = flushed.lines.find((line) => line.id === source.id)!;
    expect(flushedSource.version).toBe(oldVersion + 1);
    expect(flushedSource.text).toBe('菜单新文本');
    expect(flushed.revision).toBeGreaterThan(oldRevision);
    expect(requests[0].expectedVersions?.[source.id]).toBe(oldVersion + 1);
    expect(requests[0].baseRevision).toBe(flushed.revision);
    expect(screen.getByTestId('vertical-source-card')).toHaveTextContent('菜单新文本');

    const revision = flushed.revision;
    const undoCount = flushed.undoStack.length;
    await waitFor(() =>
      expect(screen.getByTestId('vertical-block-center')).toHaveTextContent(/X [\d.]+/),
    );
    const resolvedPreview = previewResult as VerticalTextResult | null;
    expect(resolvedPreview).not.toBeNull();
    if (!resolvedPreview) throw new Error('preview result missing');
    const previewText = Object.values(resolvedPreview.generatedBySource)
      .flat()
      .map((line) => line.text.replace(/\{[^}]*\}/g, ''))
      .join('');
    expect(previewText).toContain('菜单新文本');
    expect(useEditorStore.getState().revision).toBe(revision);
    expect(useEditorStore.getState().undoStack.length).toBe(undoCount);
  });

  it('待保存文本失败时显示错误且不打开弹窗', async () => {
    const state = useEditorStore.getState();
    const source = state.lines[0];
    useEditorStore.setState({
      selection: { ids: [source.id], activeId: source.id, anchorId: source.id },
      toasts: [],
    });
    useEditorStore.getState().setDraftText([source.id], '不会保存的文本');
    const backend = getMockBackend();
    vi.spyOn(backend, 'apply').mockResolvedValue({
      ok: false,
      reason: 'invalid',
      message: '模拟保存失败',
    });

    function DialogHost() {
      const open = useUiStore((state) => state.dialog === 'verticalText');
      return open ? <VerticalTextDialog /> : null;
    }

    render(<DialogHost />);
    allCommands()
      .find((command) => command.id === 'tools.verticalText')!
      .run();

    await waitFor(() => expect(useEditorStore.getState().saveState).toBe('error'), {
      timeout: 5000,
    });
    expect(screen.queryByTestId('vertical-text-dialog')).not.toBeInTheDocument();
    await waitFor(() =>
      expect(
        useEditorStore
          .getState()
          .toasts.some((toast) => toast.kind === 'error' && toast.message.includes('取消')),
      ).toBe(true),
    );
  });

  it('协作者更新当前行内容/版本时重新请求预览，且不产生空转循环', async () => {
    const state = useEditorStore.getState();
    const source = state.lines[0];
    useEditorStore.setState({
      selection: { ids: [source.id], activeId: source.id, anchorId: source.id },
    });
    const backend = getMockBackend();
    const requests: Array<Parameters<typeof backend.verticalTextPreview>[0]> = [];
    const original = backend.verticalTextPreview.bind(backend);
    vi.spyOn(backend, 'verticalTextPreview').mockImplementation(async (request) => {
      requests.push(request);
      return original(request);
    });

    render(<VerticalTextDialog />);
    await waitFor(() => expect(requests.length).toBeGreaterThan(0), { timeout: 3000 });

    const nextVersion = source.version + 1;
    useEditorStore.setState((current) => ({
      lines: current.lines.map((line) =>
        line.id === source.id
          ? { ...line, text: '协作者新文本', version: nextVersion }
          : line,
      ),
    }));

    await waitFor(
      () =>
        expect(
          requests.some(
            (request) => request.expectedVersions?.[source.id] === nextVersion,
          ),
        ).toBe(true),
      { timeout: 3000 },
    );
    expect(screen.getByTestId('vertical-source-card')).toHaveTextContent('协作者新文本');

    const count = requests.length;
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(requests.length).toBe(count);
  });

  it('提交后显示统计与 warnings，选中生成行，并可一次撤销恢复', async () => {
    const state = useEditorStore.getState();
    const source = state.lines[0];
    useEditorStore.setState({
      selection: { ids: [source.id], activeId: source.id, anchorId: source.id },
    });
    const beforeCount = state.lines.length;
    render(<VerticalTextDialog />);
    expect(screen.getByTestId('vertical-submit')).not.toBeDisabled();
    fireEvent.change(screen.getByTestId('vertical-spacing'), { target: { value: '0.2' } });
    fireEvent.change(screen.getByTestId('vertical-mode'), { target: { value: 'auto' } });
    fireEvent.click(screen.getByTestId('vertical-submit'));

    await screen.findByTestId('vertical-summary', {}, { timeout: 3000 });
    expect(screen.getByTestId('vertical-summary')).toHaveTextContent(/已生成 \d+ 行/);
    expect(screen.getByTestId('vertical-warnings')).toHaveTextContent(/mock 演示模式/);
    const after = useEditorStore.getState();
    expect(after.lines.length).toBeGreaterThan(beforeCount);
    expect(after.lines.some((line) => line.id === source.id)).toBe(false);
    expect(after.selection.ids.length).toBeGreaterThan(0);
    expect(after.selection.ids.every((id) => after.lines.some((line) => line.id === id))).toBe(true);
    expect(after.lines.find((line) => line.id === after.selection.activeId)?.text).toContain('\\an5');

    after.undo();
    expect(useEditorStore.getState().lines.length).toBe(beforeCount);
    expect(useEditorStore.getState().lines.some((line) => line.id === source.id)).toBe(true);
  });

  it('未选择行时提交按钮禁用，不产生无响应入口', async () => {
    render(<VerticalTextDialog />);
    expect(screen.getByTestId('vertical-submit')).toBeDisabled();
    expect(screen.queryByTestId('vertical-summary')).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getByText(/只读请求/)).toBeInTheDocument());
  });

  it('九宫格与手输坐标更新只读预览，不改 revision/历史', async () => {
    const state = useEditorStore.getState();
    const source = state.lines[0];
    useEditorStore.setState({
      selection: { ids: [source.id], activeId: source.id, anchorId: source.id },
    });
    const before = {
      revision: state.revision,
      ids: state.lines.map((line) => line.id),
      undoCount: state.undoStack.length,
    };
    render(<VerticalTextDialog />);
    await waitFor(
      () => expect(screen.getByTestId('vertical-block-center')).toHaveTextContent(/X [\d.]+/),
      { timeout: 3000 },
    );

    fireEvent.click(screen.getByTestId('vertical-alignment-7'));
    fireEvent.change(screen.getByTestId('vertical-center-x'), { target: { value: '1500.5' } });
    fireEvent.change(screen.getByTestId('vertical-center-y'), { target: { value: '300.25' } });
    await waitFor(() =>
      expect(screen.getByTestId('vertical-block-center')).toHaveTextContent(
        'X 1500.5 / Y 300.3',
      ),
    );

    const after = useEditorStore.getState();
    expect(after.revision).toBe(before.revision);
    expect(after.lines.map((line) => line.id)).toEqual(before.ids);
    expect(after.undoStack.length).toBe(before.undoCount);
  });

  it('默认字间距为 0，负值携带到预览并压紧行距且保持块中心', async () => {
    const state = useEditorStore.getState();
    const source = state.lines[0];
    useEditorStore.setState({
      selection: { ids: [source.id], activeId: source.id, anchorId: source.id },
    });
    const backend = getMockBackend();
    const requests: Array<Parameters<typeof backend.verticalTextPreview>[0]> = [];
    let zeroResult: VerticalTextResult | null = null;
    let negativeResult: VerticalTextResult | null = null;
    const original = backend.verticalTextPreview.bind(backend);
    vi.spyOn(backend, 'verticalTextPreview').mockImplementation(async (request) => {
      requests.push(request);
      const result = await original(request);
      if (request.spacingRatio === 0 && request.centerX === 960) zeroResult = result;
      if (request.spacingRatio === -0.25) negativeResult = result;
      return result;
    });

    render(<VerticalTextDialog />);
    expect(screen.getByTestId('vertical-spacing')).toHaveValue(0);
    fireEvent.change(screen.getByTestId('vertical-center-x'), { target: { value: '960' } });
    fireEvent.change(screen.getByTestId('vertical-center-y'), { target: { value: '540' } });
    await waitFor(
      () =>
        expect(
          requests.some(
            (request) => request.spacingRatio === 0 && request.centerX === 960,
          ),
        ).toBe(true),
      { timeout: 3000 },
    );

    fireEvent.change(screen.getByTestId('vertical-spacing'), { target: { value: '-0.25' } });
    await waitFor(() => expect(negativeResult).not.toBeNull(), { timeout: 3000 });
    expect(requests.some((request) => request.spacingRatio === -0.25)).toBe(true);
    const zero = zeroResult as VerticalTextResult | null;
    const negative = negativeResult as VerticalTextResult | null;
    if (!zero || !negative) throw new Error('spacing preview missing');
    const yOf = (text: string) => Number(/\\pos\([-\d.]+,\s*([-\d.]+)\)/.exec(text)?.[1]);
    const span = (result: VerticalTextResult) => {
      const generated = result.generatedBySource[source.id];
      return yOf(generated[generated.length - 1].text) - yOf(generated[0].text);
    };
    expect(span(zero)).toBeGreaterThan(0);
    expect(span(negative)).toBeGreaterThan(0);
    expect(span(negative)).toBeLessThan(span(zero));
    expect(negative.blockCenters[source.id].x).toBeCloseTo(960, 1);
    expect(negative.blockCenters[source.id].y).toBeCloseTo(540, 1);
  });

  it('多选时切换预览行，只渲染当前源行', async () => {
    const state = useEditorStore.getState();
    const [first, second] = state.lines;
    useEditorStore.setState({
      selection: {
        ids: [first.id, second.id],
        activeId: first.id,
        anchorId: first.id,
      },
    });
    render(<VerticalTextDialog />);
    const select = screen.getByTestId('vertical-preview-line');
    expect(screen.getByTestId('vertical-source-card')).toHaveTextContent('第 1 行');
    fireEvent.change(select, { target: { value: second.id } });
    expect(screen.getByTestId('vertical-source-card')).toHaveTextContent('第 2 行');
    expect(screen.getByTestId('vertical-source-card')).toHaveTextContent(
      second.text.replace(/\{[^}]*\}/g, '').slice(0, 8),
    );
  });

  it('拖动位置手柄按 PlayRes/显示比例换算并同步 X/Y', async () => {
    const state = useEditorStore.getState();
    const source = state.lines[0];
    useEditorStore.setState({
      selection: { ids: [source.id], activeId: source.id, anchorId: source.id },
    });
    render(<VerticalTextDialog />);
    const handle = await screen.findByTestId('vertical-position-handle', {}, { timeout: 3000 });
    const centerText = screen.getByTestId('vertical-block-center').textContent ?? '';
    const match = /X ([\d.]+) \/ Y ([\d.]+)/.exec(centerText);
    expect(match).toBeTruthy();
    const originX = Number(match![1]);
    const originY = Number(match![2]);

    const frame = screen.getByTestId('vertical-preview-frame');
    vi.spyOn(frame, 'getBoundingClientRect').mockReturnValue({
      x: 0,
      y: 0,
      left: 0,
      top: 0,
      right: 960,
      bottom: 540,
      width: 960,
      height: 540,
      toJSON: () => ({}),
    } as DOMRect);
    Object.defineProperty(handle, 'setPointerCapture', { value: () => undefined });
    Object.defineProperty(handle, 'releasePointerCapture', { value: () => undefined });

    fireEvent.pointerDown(handle, { pointerId: 7, clientX: 100, clientY: 100 });
    fireEvent.pointerMove(handle, { pointerId: 7, clientX: 148, clientY: 154 });
    fireEvent.pointerUp(handle, { pointerId: 7, clientX: 148, clientY: 154 });

    // PlayRes is 1920×1080 on a 960×540 frame: 48px/54px become 96/108.
    expect(Number((screen.getByTestId('vertical-center-x') as HTMLInputElement).value)).toBeCloseTo(
      originX + 96,
      1,
    );
    expect(Number((screen.getByTestId('vertical-center-y') as HTMLInputElement).value)).toBeCloseTo(
      originY + 108,
      1,
    );
  });

  it('旧预览响应不会覆盖新坐标', async () => {
    const state = useEditorStore.getState();
    const source = state.lines[0];
    useEditorStore.setState({
      selection: { ids: [source.id], activeId: source.id, anchorId: source.id },
    });
    const backend = getMockBackend();
    const original = backend.verticalTextPreview.bind(backend);
    const pending: Array<{
      request: Parameters<typeof original>[0];
      resolve: (value: Awaited<ReturnType<typeof original>>) => void;
    }> = [];
    vi.spyOn(backend, 'verticalTextPreview').mockImplementation(
      (request) =>
        new Promise((resolve) => {
          pending.push({ request, resolve });
        }),
    );

    render(<VerticalTextDialog />);
    await waitFor(() => expect(pending.length).toBeGreaterThan(0), { timeout: 3000 });
    fireEvent.change(screen.getByTestId('vertical-center-x'), { target: { value: '777' } });
    fireEvent.change(screen.getByTestId('vertical-center-y'), { target: { value: '333' } });
    await waitFor(() => expect(pending.length).toBeGreaterThan(1), { timeout: 3000 });

    const oldValue = await original(pending[0].request);
    const newValue = await original(pending[1].request);
    pending[1].resolve(newValue);
    await waitFor(() =>
      expect(screen.getByTestId('vertical-block-center')).toHaveTextContent('X 777.0 / Y 333.0'),
    );
    pending[0].resolve(oldValue);
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(screen.getByTestId('vertical-block-center')).toHaveTextContent('X 777.0 / Y 333.0');
  });

  it('提交前落定防抖文本草稿，按最新文本与版本转换', async () => {
    const state = useEditorStore.getState();
    const source = state.lines[0];
    useEditorStore.setState({
      selection: { ids: [source.id], activeId: source.id, anchorId: source.id },
    });
    useEditorStore.getState().setDraftText([source.id], '草稿新字');
    expect(useEditorStore.getState().saveState).toBe('dirty');

    render(<VerticalTextDialog />);
    fireEvent.click(screen.getByTestId('vertical-submit'));
    await screen.findByTestId('vertical-summary', {}, { timeout: 3000 });

    const after = useEditorStore.getState();
    expect(after.lines.some((line) => line.id === source.id)).toBe(false);
    expect(after.lines.some((line) => line.text.includes('草'))).toBe(true);
  });
});
