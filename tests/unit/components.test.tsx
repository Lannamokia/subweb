import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { SubtitleGrid } from '../../src/components/SubtitleGrid';
import { SpeakerStrip } from '../../src/components/SpeakerStrip';
import { EditBox } from '../../src/components/EditBox';
import { ToolBar } from '../../src/components/ToolBar';
import { PropertyRows } from '../../src/components/PropertyRows';
import { useEditorStore } from '../../src/store/editorStore';
import { installHotkeys } from '../../src/store/hotkeys';
import { getMockBackend } from '../../src/services/mock/mockBackend';

async function setup() {
  await getMockBackend().resetDemo();
  await useEditorStore.getState().init();
  useEditorStore.setState({
    undoStack: [],
    redoStack: [],
    selection: { ids: [], activeId: null, anchorId: null },
  });
}

describe('字幕表格组件', () => {
  afterEach(() => vi.restoreAllMocks());

  beforeEach(async () => {
    cleanup();
    await setup();
  });

  it('渲染虚拟化行并显示列内容', () => {
    render(<SubtitleGrid />);
    expect(screen.getByText('开始时间')).toBeInTheDocument();
    expect(screen.getByText('说话人')).toBeInTheDocument();
    expect(screen.getByTestId('grid-row-0')).toBeInTheDocument();
  });

  it('点击选择、Ctrl 增选、Shift 范围选择', () => {
    render(<SubtitleGrid />);
    const s = () => useEditorStore.getState();
    const rows = screen.getAllByTestId(/^grid-row-/);
    fireEvent.mouseDown(rows[0]);
    expect(s().selection.ids.length).toBe(1);

    fireEvent.mouseDown(rows[2], { ctrlKey: true });
    expect(s().selection.ids.length).toBe(2);

    fireEvent.mouseDown(rows[4], { shiftKey: true });
    expect(s().selection.ids.length).toBe(3); // 从 anchor(row2) 到 row4
  });

  it('点击行后播放头定位到该行起点', () => {
    render(<SubtitleGrid />);
    const line = useEditorStore.getState().lines[2];
    fireEvent.mouseDown(screen.getByTestId('grid-row-2'));
    expect(useEditorStore.getState().videoTimeMs).toBe(line.startMs);
  });

  it('多选后右键已选非活动行：保留 ids/activeId/anchorId，不 seek', () => {
    render(<SubtitleGrid />);
    const s = () => useEditorStore.getState();
    const [a, b, c] = s().lines;
    useEditorStore.setState({
      videoTimeMs: 123,
      selection: { ids: [a.id, b.id, c.id], activeId: a.id, anchorId: a.id },
    });

    const row = screen.getByTestId('grid-row-1');
    fireEvent.mouseDown(row, { button: 2 });
    fireEvent.contextMenu(row);

    expect(s().selection).toEqual({ ids: [a.id, b.id, c.id], activeId: a.id, anchorId: a.id });
    expect(s().videoTimeMs).toBe(123);
    expect(screen.getByTestId('context-menu')).toBeInTheDocument();
  });

  it('多选后右键活动行：选择与活动行完全不变，不 seek', () => {
    render(<SubtitleGrid />);
    const s = () => useEditorStore.getState();
    const [a, b, c] = s().lines;
    useEditorStore.setState({
      videoTimeMs: 456,
      selection: { ids: [a.id, b.id, c.id], activeId: b.id, anchorId: a.id },
    });

    const row = screen.getByTestId('grid-row-1');
    fireEvent.mouseDown(row, { button: 2 });
    fireEvent.contextMenu(row);

    expect(s().selection).toEqual({ ids: [a.id, b.id, c.id], activeId: b.id, anchorId: a.id });
    expect(s().videoTimeMs).toBe(456);
  });

  it('多选后右键未选行：切换为该行单选并定位', () => {
    render(<SubtitleGrid />);
    const s = () => useEditorStore.getState();
    const [a, b, , d] = s().lines;
    useEditorStore.setState({
      videoTimeMs: 0,
      selection: { ids: [a.id, b.id], activeId: a.id, anchorId: a.id },
    });

    const row = screen.getByTestId('grid-row-3');
    fireEvent.mouseDown(row, { button: 2 });
    fireEvent.contextMenu(row);

    expect(s().selection).toEqual({ ids: [d.id], activeId: d.id, anchorId: d.id });
    expect(s().videoTimeMs).toBe(d.startMs);
  });

  it('多选后右键已选行，菜单命令作用于完整选择集', () => {
    render(<SubtitleGrid />);
    const s = () => useEditorStore.getState();
    const [a, b, c] = s().lines;
    useEditorStore.setState({
      selection: { ids: [a.id, b.id, c.id], activeId: a.id, anchorId: a.id },
    });

    const row = screen.getByTestId('grid-row-1');
    fireEvent.mouseDown(row, { button: 2 });
    fireEvent.contextMenu(row);
    fireEvent.click(screen.getByText('复制行', { exact: true }));

    expect(s().clipboard?.lines.map((line) => line.id)).toEqual([a.id, b.id, c.id]);
    expect(s().toasts.at(-1)).toMatchObject({ kind: 'info', message: '已复制 3 行' });
  });

  it('中外文同轴优先配对，缺少对应样式时回退到相同起止时间', () => {
    const state = useEditorStore.getState();
    const lines = state.lines.slice(0, 3).map((line, index) => ({
      ...line,
      startMs: 10_000,
      endMs: 12_000,
      style: index === 0 ? '中文' : index === 1 ? '外文' : '旁白',
    }));
    useEditorStore.setState({
      lines: [...lines, ...state.lines.slice(3)],
      selection: { ids: [lines[0].id], activeId: lines[0].id, anchorId: lines[0].id },
    });
    render(<SubtitleGrid />);
    expect(screen.getByTestId('grid-row-1')).toHaveClass('timing-pair');
    expect(screen.getByTestId('grid-row-2')).not.toHaveClass('timing-pair');

    act(() => {
      useEditorStore.setState((current) => ({
        lines: current.lines.map((line, index) =>
          index === 1 ? { ...line, style: 'Default' } : line,
        ),
      }));
    });
    expect(screen.getByTestId('grid-row-1')).toHaveClass('timing-pair');
    expect(screen.getByTestId('grid-row-2')).toHaveClass('timing-pair');
  });

  it('连续播放时按当前时间码浅蓝高亮对应行', () => {
    const lines = useEditorStore.getState().lines;
    useEditorStore.setState({ videoTimeMs: lines[0].startMs, playing: true });
    render(<SubtitleGrid />);
    expect(screen.getByTestId('grid-row-0')).toHaveClass('playing-line');
    expect(screen.getByTestId('grid-row-1')).not.toHaveClass('playing-line');
    act(() => {
      useEditorStore.setState({ videoTimeMs: lines[1].startMs });
    });
    expect(screen.getByTestId('grid-row-0')).not.toHaveClass('playing-line');
    expect(screen.getByTestId('grid-row-1')).toHaveClass('playing-line');
    act(() => useEditorStore.setState({ playing: false }));
    expect(screen.getByTestId('grid-row-1')).not.toHaveClass('playing-line');
  });

  it('右键打开上下文菜单', () => {
    render(<SubtitleGrid />);
    const rows = screen.getAllByTestId(/^grid-row-/);
    fireEvent.contextMenu(rows[0]);
    expect(screen.getByText('复制为中文样式空轴')).toBeInTheDocument();
    expect(screen.getByText('补全选中行的配对空轴（自动中/外）')).toBeInTheDocument();
    expect(screen.getByText('补全整个项目的配对空轴（自动中/外）')).toBeInTheDocument();
    expect(screen.getByText('连续时间（结束=下一行开始）')).toBeInTheDocument();
  });

  it('工具栏提供补全选中行配对空轴入口', () => {
    render(<ToolBar />);
    expect(screen.getByTitle('补全选中行的配对空轴（自动中/外）')).toBeInTheDocument();
  });

  it('靠近右下边界时向上展开并限制横向位置', () => {
    vi.spyOn(window, 'innerWidth', 'get').mockReturnValue(1000);
    vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(700);
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(function (this: HTMLElement) {
      return this.classList.contains('context-menu') ? 240 : 0;
    });
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return this.classList.contains('context-menu') ? 360 : 0;
    });
    render(<SubtitleGrid />);
    fireEvent.contextMenu(screen.getByTestId('grid-row-0'), { clientX: 960, clientY: 650 });
    expect(screen.getByTestId('context-menu')).toHaveStyle({
      left: '752px',
      top: '290px',
      maxWidth: '984px',
      visibility: 'visible',
    });
  });

  it('上方空间较大但仍放不下时向上展开并限制可滚动高度', () => {
    vi.spyOn(window, 'innerWidth', 'get').mockReturnValue(700);
    vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(400);
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(function (this: HTMLElement) {
      return this.classList.contains('context-menu') ? 240 : 0;
    });
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return this.classList.contains('context-menu') ? 360 : 0;
    });
    render(<SubtitleGrid />);
    fireEvent.contextMenu(screen.getByTestId('grid-row-0'), { clientX: 300, clientY: 360 });
    const menu = screen.getByTestId('context-menu');
    expect(menu).toHaveStyle({ left: '300px', top: '8px', maxHeight: '352px' });
    expect(screen.getByText('删除行')).toBeInTheDocument();
  });

  it('窗口尺寸改变后重新约束菜单位置', () => {
    const width = vi.spyOn(window, 'innerWidth', 'get').mockReturnValue(1000);
    const height = vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(700);
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(function (this: HTMLElement) {
      return this.classList.contains('context-menu') ? 240 : 0;
    });
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return this.classList.contains('context-menu') ? 360 : 0;
    });
    render(<SubtitleGrid />);
    fireEvent.contextMenu(screen.getByTestId('grid-row-0'), { clientX: 300, clientY: 300 });
    expect(screen.getByTestId('context-menu')).toHaveStyle({ top: '300px' });
    width.mockReturnValue(700);
    height.mockReturnValue(400);
    fireEvent(window, new Event('resize'));
    expect(screen.getByTestId('context-menu')).toHaveStyle({ top: '8px', maxHeight: '292px' });
  });
});

describe('说话人标签条', () => {
  beforeEach(async () => {
    cleanup();
    await setup();
  });

  it('点击标签应用到选中行，Actor 列同步', () => {
    render(
      <>
        <SpeakerStrip />
        <SubtitleGrid />
      </>,
    );
    const s = () => useEditorStore.getState();
    const line = s().lines[3];
    useEditorStore.setState({ selection: { ids: [line.id], activeId: line.id, anchorId: line.id } });
    fireEvent.click(screen.getByRole('button', { name: /^旁白2/ }));
    expect(s().lines[3].actor).toBe('旁白2');
  });

  it('多选时应用到全部选中行', () => {
    render(<SpeakerStrip />);
    const s = () => useEditorStore.getState();
    const [a, b] = s().lines;
    useEditorStore.setState({ selection: { ids: [a.id, b.id], activeId: a.id, anchorId: a.id } });
    fireEvent.click(screen.getByRole('button', { name: /^少女/ }));
    expect(s().lines[0].actor).toBe('少女');
    expect(s().lines[1].actor).toBe('少女');
  });
});

describe('多选属性编辑', () => {
  beforeEach(async () => {
    cleanup();
    await setup();
  });

  it('样式、说话人、特效和注释同步到全部选中行', () => {
    const s = () => useEditorStore.getState();
    const [a, b, untouched] = s().lines;
    useEditorStore.setState({
      lines: s().lines.map((line, index) =>
        index < 3 ? { ...line, comment: false, actor: '', effect: '', style: 'Default' } : line,
      ),
      selection: { ids: [a.id, b.id], activeId: a.id, anchorId: a.id },
    });
    render(<PropertyRows />);

    fireEvent.click(screen.getByRole('checkbox', { name: '注释(C)' }));
    fireEvent.change(screen.getByRole('combobox', { name: '样式' }), {
      target: { value: s().styles[1].name },
    });
    fireEvent.change(screen.getByRole('combobox', { name: '说话人' }), {
      target: { value: '多人角色' },
    });
    fireEvent.change(screen.getByRole('textbox', { name: '特效' }), {
      target: { value: '批量特效' },
    });

    for (const id of [a.id, b.id]) {
      const line = s().lines.find((item) => item.id === id)!;
      expect(line.comment).toBe(true);
      expect(line.style).toBe(s().styles[1].name);
      expect(line.actor).toBe('多人角色');
      expect(line.effect).toBe('批量特效');
    }
    const other = s().lines.find((item) => item.id === untouched.id)!;
    expect(other.comment).toBe(false);
    expect(other.style).toBe('Default');
    expect(other.actor).toBe('');
    expect(other.effect).toBe('');
  });
});

describe('编辑框', () => {
  beforeEach(async () => {
    cleanup();
    await setup();
  });

  it('编辑文本同步到活动行（防抖草稿）', () => {
    const s = () => useEditorStore.getState();
    const line = s().lines[0];
    useEditorStore.setState({ selection: { ids: [line.id], activeId: line.id, anchorId: line.id } });
    render(<EditBox />);
    const box = screen.getByTestId('edit-box');
    fireEvent.change(box, { target: { value: '修改后的文本' } });
    expect(s().lines[0].text).toBe('修改后的文本');
    expect(s().saveState).toBe('dirty');
    s().flushPendingEdit();
    expect(s().saveState).not.toBe('dirty');
  });

  it('多选时显示批量编辑提示', () => {
    const s = () => useEditorStore.getState();
    const [a, b] = s().lines;
    useEditorStore.setState({ selection: { ids: [a.id, b.id], activeId: a.id, anchorId: a.id } });
    render(<EditBox />);
    expect(screen.getByTestId('multi-edit-hint')).toHaveTextContent('2 个选中行');
  });

  it('Enter 提交并前进到下一行', () => {
    const s = () => useEditorStore.getState();
    const [a, b] = s().lines;
    useEditorStore.setState({ selection: { ids: [a.id], activeId: a.id, anchorId: a.id } });
    render(<EditBox />);
    const uninstall = installHotkeys();
    try {
      const box = screen.getByTestId('edit-box');
      fireEvent.keyDown(box, { key: 'Enter' });
      expect(s().selection.activeId).toBe(b.id);
    } finally {
      uninstall();
    }
  });
});
