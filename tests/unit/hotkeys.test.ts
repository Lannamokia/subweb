import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  contextOf,
  handleKeydown,
  installHotkeys,
  isTextInput,
  normalizeKeyEvent,
} from '../../src/store/hotkeys';
import { commandById } from '../../src/store/commands';
import { audioEngine } from '../../src/media/audioEngine';
import { playback } from '../../src/media/playback';
import { useEditorStore } from '../../src/store/editorStore';
import { getMockBackend } from '../../src/services/mock/mockBackend';

function keyEvent(init: KeyboardEventInit, target?: HTMLElement): KeyboardEvent {
  const e = new KeyboardEvent('keydown', { cancelable: true, ...init });
  if (target) {
    Object.defineProperty(e, 'target', { value: target });
  }
  return e;
}

function contextTarget(context: string): HTMLDivElement {
  const el = document.createElement('div');
  el.setAttribute('data-focus-context', context);
  el.tabIndex = 0;
  document.body.appendChild(el);
  return el;
}

function editBoxInput(): HTMLTextAreaElement {
  const wrap = contextTarget('editbox');
  const input = document.createElement('textarea');
  wrap.appendChild(input);
  document.body.appendChild(wrap);
  return input;
}

function textInput(): HTMLInputElement {
  const input = document.createElement('input');
  document.body.appendChild(input);
  return input;
}

describe('快捷键分发', () => {
  afterEach(() => {
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  beforeEach(async () => {
    await getMockBackend().resetDemo();
    await useEditorStore.getState().init();
    useEditorStore.setState({
      undoStack: [],
      redoStack: [],
      clipboard: null,
      selection: { ids: [], activeId: null, anchorId: null },
    });
  });

  it('normalizeKeyEvent 规范化修饰键', () => {
    expect(normalizeKeyEvent(keyEvent({ key: 's', ctrlKey: true }))).toBe('Ctrl+S');
    expect(normalizeKeyEvent(keyEvent({ key: 'c', ctrlKey: true, altKey: true }))).toBe('Ctrl+Alt+C');
    expect(normalizeKeyEvent(keyEvent({ key: ' ' }))).toBe('Space');
    expect(normalizeKeyEvent(keyEvent({ key: 'ArrowUp', altKey: true }))).toBe('Alt+ArrowUp');
  });

  it('识别文本输入与焦点上下文', () => {
    const input = document.createElement('input');
    expect(isTextInput(input)).toBe(true);
    expect(contextOf(input)).toBe('text');
    const grid = contextTarget('grid');
    const child = document.createElement('div');
    grid.appendChild(child);
    expect(contextOf(child)).toBe('grid');
  });

  describe('文本编辑框（Subtitle Edit Box → Default → 原生）', () => {
    it('Enter 只执行一次“下一行”命令，并阻止原生换行', () => {
      const s = () => useEditorStore.getState();
      const [a, b] = s().lines;
      useEditorStore.setState({ selection: { ids: [a.id], activeId: a.id, anchorId: a.id } });
      const input = editBoxInput();
      const next = commandById('editbox.nextLine')!;
      const run = vi.spyOn(next, 'run');

      const e = keyEvent({ key: 'Enter' }, input);
      expect(handleKeydown(e)).toBe(true);
      expect(e.defaultPrevented).toBe(true);
      expect(run).toHaveBeenCalledTimes(1);
      expect(s().selection.activeId).toBe(b.id);
    });

    it('Shift+Enter、方向键、Space、字母保持原生文本行为', () => {
      const input = editBoxInput();
      expect(handleKeydown(keyEvent({ key: 'Enter', shiftKey: true }, input))).toBe(false);
      expect(handleKeydown(keyEvent({ key: 'ArrowDown' }, input))).toBe(false);
      expect(handleKeydown(keyEvent({ key: 'ArrowLeft', ctrlKey: true }, input))).toBe(false);
      expect(handleKeydown(keyEvent({ key: ' ' }, input))).toBe(false);
      expect(handleKeydown(keyEvent({ key: 'r' }, input))).toBe(false);
      expect(handleKeydown(keyEvent({ key: 'Backspace' }, input))).toBe(false);
    });

    it('Ctrl+C/X/V/A 交给浏览器原生文本编辑，不触发行剪贴板', () => {
      const line = useEditorStore.getState().lines[0];
      useEditorStore.setState({ selection: { ids: [line.id], activeId: line.id, anchorId: line.id } });
      const input = editBoxInput();
      for (const key of ['c', 'x', 'v', 'a']) {
        expect(handleKeydown(keyEvent({ key, ctrlKey: true }, input))).toBe(false);
      }
      expect(useEditorStore.getState().clipboard).toBeNull();
    });

    it('Ctrl+Z / Ctrl+Y 执行文档级撤销重做，而不是浏览器文本撤销', () => {
      const s = () => useEditorStore.getState();
      const line = s().lines[0];
      s().updateLines([line.id], { text: '改过的文本' });
      const input = editBoxInput();

      expect(handleKeydown(keyEvent({ key: 'z', ctrlKey: true }, input))).toBe(true);
      expect(s().lines[0].text).toBe(line.text);
      expect(handleKeydown(keyEvent({ key: 'y', ctrlKey: true }, input))).toBe(true);
      expect(s().lines[0].text).toBe('改过的文本');
    });

    it('尚未 flush 的防抖草稿也能被 Ctrl+Z 撤销', () => {
      const s = () => useEditorStore.getState();
      const line = s().lines[0];
      useEditorStore.setState({ selection: { ids: [line.id], activeId: line.id, anchorId: line.id } });
      const input = editBoxInput();
      s().setDraftText([line.id], '防抖中的草稿');
      expect(s().hasPendingEdit()).toBe(true);
      expect(s().lines[0].text).toBe('防抖中的草稿');

      expect(handleKeydown(keyEvent({ key: 'z', ctrlKey: true }, input))).toBe(true);
      expect(s().hasPendingEdit()).toBe(false);
      expect(s().lines[0].text).toBe(line.text);
    });

    it('编辑框外临时输入控件仍保留原生撤销（原版没有对应控件）', () => {
      const s = () => useEditorStore.getState();
      const line = s().lines[0];
      s().updateLines([line.id], { text: '改过的文本' });
      const input = textInput();
      expect(handleKeydown(keyEvent({ key: 'z', ctrlKey: true }, input))).toBe(false);
      expect(s().lines[0].text).toBe('改过的文本');
    });

    it('命中但命令不可执行时仍消耗按键（不再冒泡到原生撤销）', () => {
      const input = editBoxInput();
      expect(useEditorStore.getState().undoStack).toHaveLength(0);
      expect(handleKeydown(keyEvent({ key: 'z', ctrlKey: true }, input))).toBe(true);
    });

    it('Ctrl+S、Ctrl+P、Ctrl+Shift+S 在文本编辑框中仍然生效', () => {
      const input = editBoxInput();
      const save = vi.spyOn(commandById('project.save')!, 'run');
      const play = vi.spyOn(commandById('video.togglePlay')!, 'run');
      const exportAss = vi.spyOn(commandById('project.export')!, 'run');

      expect(handleKeydown(keyEvent({ key: 's', ctrlKey: true }, input))).toBe(true);
      expect(handleKeydown(keyEvent({ key: 'p', ctrlKey: true }, input))).toBe(true);
      expect(handleKeydown(keyEvent({ key: 's', ctrlKey: true, shiftKey: true }, input))).toBe(true);
      expect(save).toHaveBeenCalledTimes(1);
      expect(play).toHaveBeenCalledTimes(1);
      expect(exportAss).toHaveBeenCalledTimes(1);
    });

    it('Default 行命令（Ctrl+D、Alt+上下）在文本编辑框中同样生效', () => {
      const s = () => useEditorStore.getState();
      const input = editBoxInput();

      const source = s().lines[1];
      useEditorStore.setState({
        selection: { ids: [source.id], activeId: source.id, anchorId: source.id },
      });
      const before = s().lines.length;
      expect(handleKeydown(keyEvent({ key: 'd', ctrlKey: true }, input))).toBe(true);
      expect(s().lines.length).toBe(before + 1);

      const moved = s().lines[3].id;
      useEditorStore.setState({ selection: { ids: [moved], activeId: moved, anchorId: moved } });
      expect(handleKeydown(keyEvent({ key: 'ArrowUp', altKey: true }, input))).toBe(true);
      expect(s().lines[2].id).toBe(moved);
    });
  });

  describe('主界面 Default（非文本焦点）', () => {
    it('Q/W/E/D 在表格/音频/视频/普通按钮都可用，文本控件保持原生输入', () => {
      const s = () => useEditorStore.getState();
      const line = s().lines[0];
      useEditorStore.setState({ selection: { ids: [line.id], activeId: line.id, anchorId: line.id } });

      const grid = contextTarget('grid');
      const audio = contextTarget('audio');
      const video = contextTarget('video');
      const button = document.createElement('button');
      document.body.appendChild(button);

      const before = vi.spyOn(audioEngine, 'playBefore500').mockImplementation(() => {});
      const after = vi.spyOn(audioEngine, 'playAfter500').mockImplementation(() => {});
      const first = vi.spyOn(audioEngine, 'playFirst500').mockImplementation(() => {});
      const last = vi.spyOn(audioEngine, 'playLast500').mockImplementation(() => {});

      for (const target of [grid, audio, video, button]) {
        for (const key of ['q', 'w', 'e', 'd']) {
          expect(handleKeydown(keyEvent({ key }, target))).toBe(true);
        }
      }
      expect(before).toHaveBeenCalledTimes(4);
      expect(after).toHaveBeenCalledTimes(4);
      expect(first).toHaveBeenCalledTimes(4);
      expect(last).toHaveBeenCalledTimes(4);

      const input = textInput();
      const textarea = document.createElement('textarea');
      const select = document.createElement('select');
      const editable = document.createElement('div');
      editable.contentEditable = 'true';
      Object.defineProperty(editable, 'isContentEditable', { value: true });
      document.body.append(textarea, select, editable);

      for (const target of [input, textarea, select, editable]) {
        for (const key of ['q', 'w', 'e', 'd']) {
          expect(handleKeydown(keyEvent({ key }, target))).toBe(false);
        }
      }
      expect(before).toHaveBeenCalledTimes(4);
      expect(after).toHaveBeenCalledTimes(4);
      expect(first).toHaveBeenCalledTimes(4);
      expect(last).toHaveBeenCalledTimes(4);
    });

    it('Enter 在表格/音频/视频/普通按钮统一 next/create，且只执行一次', () => {
      const s = () => useEditorStore.getState();
      const first = s().lines[0];
      const next = vi.spyOn(commandById('editbox.nextLine')!, 'run');
      const commit = vi.spyOn(commandById('timing.commit')!, 'run');
      const targets = [
        contextTarget('grid'),
        contextTarget('audio'),
        contextTarget('video'),
        document.createElement('button'),
      ];
      document.body.appendChild(targets[3]);

      for (const target of targets) {
        useEditorStore.setState({
          selection: { ids: [first.id], activeId: first.id, anchorId: first.id },
        });
        expect(handleKeydown(keyEvent({ key: 'Enter' }, target))).toBe(true);
        expect(s().selection.activeId).toBe(s().lines[1].id);
      }

      expect(next).toHaveBeenCalledTimes(4);
      expect(commit).not.toHaveBeenCalled();
    });

    it('普通文本输入控件保留原生 Enter；弹窗/菜单内不新建行', () => {
      const input = textInput();
      const select = document.createElement('select');
      document.body.appendChild(select);
      const next = vi.spyOn(commandById('editbox.nextLine')!, 'run');

      expect(handleKeydown(keyEvent({ key: 'Enter' }, input))).toBe(false);
      expect(handleKeydown(keyEvent({ key: 'Enter' }, select))).toBe(false);
      expect(next).not.toHaveBeenCalled();

      const dialog = document.createElement('div');
      dialog.setAttribute('data-hotkey-scope', 'dialog');
      document.body.appendChild(dialog);
      expect(handleKeydown(keyEvent({ key: 'Enter' }, dialog))).toBe(false);
      expect(handleKeydown(keyEvent({ key: 'q' }, dialog))).toBe(false);
      dialog.remove();

      const menu = document.createElement('div');
      menu.setAttribute('data-hotkey-scope', 'menu');
      document.body.appendChild(menu);
      expect(handleKeydown(keyEvent({ key: 'Enter' }, menu))).toBe(false);
      expect(handleKeydown(keyEvent({ key: 'q' }, menu))).toBe(false);
      expect(next).not.toHaveBeenCalled();
    });

    it('视频焦点在最后一行按 Enter 会新建一行', () => {
      const s = () => useEditorStore.getState();
      const lines = s().lines;
      const last = lines[lines.length - 1];
      useEditorStore.setState({ selection: { ids: [last.id], activeId: last.id, anchorId: last.id } });
      const video = contextTarget('video');
      const before = lines.length;

      expect(handleKeydown(keyEvent({ key: 'Enter' }, video))).toBe(true);
      expect(s().lines.length).toBe(before + 1);
      expect(s().selection.activeId).toBe(s().lines[before].id);
    });
  });

  describe('字幕表格（Subtitle Grid → Default → Audio 回落）', () => {
    it('Ctrl+C/Ctrl+V 使用行剪贴板；无选择时消耗按键', () => {
      const s = () => useEditorStore.getState();
      const line = s().lines[0];
      const grid = contextTarget('grid');

      expect(handleKeydown(keyEvent({ key: 'c', ctrlKey: true }, grid))).toBe(true);
      expect(s().clipboard).toBeNull();

      useEditorStore.setState({ selection: { ids: [line.id], activeId: line.id, anchorId: line.id } });
      expect(handleKeydown(keyEvent({ key: 'c', ctrlKey: true }, grid))).toBe(true);
      expect(s().clipboard?.lines).toHaveLength(1);
      const before = s().lines.length;

      expect(handleKeydown(keyEvent({ key: 'v', ctrlKey: true }, grid))).toBe(true);
      expect(s().lines.length).toBe(before + 1);
    });

    it('Ctrl+A 全选行（只有表格本地上下文绑定）', () => {
      const s = () => useEditorStore.getState();
      const first = s().lines[0];
      useEditorStore.setState({ selection: { ids: [first.id], activeId: first.id, anchorId: first.id } });
      const grid = contextTarget('grid');
      expect(handleKeydown(keyEvent({ key: 'a', ctrlKey: true }, grid))).toBe(true);
      expect(s().selection.ids).toHaveLength(s().lines.length);
      expect(s().selection.activeId).toBe(s().lines[0].id);
    });

    it('方向键：上下移动选择，Shift 扩选，Ctrl/Alt 只移动活动行', () => {
      const s = () => useEditorStore.getState();
      const [a, b, c] = s().lines;
      const grid = contextTarget('grid');
      useEditorStore.setState({ selection: { ids: [a.id], activeId: a.id, anchorId: a.id } });

      expect(handleKeydown(keyEvent({ key: 'ArrowDown' }, grid))).toBe(true);
      expect(s().selection).toEqual({ ids: [b.id], activeId: b.id, anchorId: b.id });

      expect(handleKeydown(keyEvent({ key: 'ArrowDown', shiftKey: true }, grid))).toBe(true);
      expect(s().selection.ids).toEqual([b.id, c.id]);
      expect(s().selection.activeId).toBe(c.id);
      expect(s().selection.anchorId).toBe(b.id);

      useEditorStore.setState({ selection: { ids: [a.id, b.id], activeId: a.id, anchorId: a.id } });
      expect(handleKeydown(keyEvent({ key: 'ArrowDown', ctrlKey: true }, grid))).toBe(true);
      expect(s().selection.ids).toEqual([a.id, b.id]);
      expect(s().selection.activeId).toBe(b.id);
      expect(s().selection.anchorId).toBe(b.id);
    });

    it('Home/End 跳到首尾；PageUp/PageDown 按可见行数移动', () => {
      const s = () => useEditorStore.getState();
      const lines = s().lines;
      const grid = contextTarget('grid');
      const body = document.createElement('div');
      body.className = 'grid-body';
      Object.defineProperty(body, 'clientHeight', { value: 110 }); // 5 行 → 步长 3
      grid.appendChild(body);

      useEditorStore.setState({ selection: { ids: [lines[0].id], activeId: lines[0].id, anchorId: lines[0].id } });
      expect(handleKeydown(keyEvent({ key: 'PageDown' }, grid))).toBe(true);
      expect(s().selection.activeId).toBe(lines[3].id);

      expect(handleKeydown(keyEvent({ key: 'End' }, grid))).toBe(true);
      expect(s().selection.activeId).toBe(lines[lines.length - 1].id);

      expect(handleKeydown(keyEvent({ key: 'Home' }, grid))).toBe(true);
      expect(s().selection.activeId).toBe(lines[0].id);
    });

    it('Left/Right 是逐帧而不是 Audio 的上一行/下一行', () => {
      const step = vi.spyOn(playback, 'stepFrame').mockImplementation(() => {});
      const grid = contextTarget('grid');
      expect(handleKeydown(keyEvent({ key: 'ArrowRight' }, grid))).toBe(true);
      expect(step).toHaveBeenCalledWith(1);
    });

    it('Space/R 播放当前行；S 播放选区；X 从 Audio 回落切下一行', () => {
      const s = () => useEditorStore.getState();
      const [a, b] = s().lines;
      useEditorStore.setState({ selection: { ids: [a.id], activeId: a.id, anchorId: a.id } });
      const grid = contextTarget('grid');
      const playLine = vi.spyOn(audioEngine, 'playCurrentLine').mockImplementation(() => {});
      const playSelection = vi.spyOn(audioEngine, 'playSelection').mockImplementation(() => {});

      expect(handleKeydown(keyEvent({ key: ' ' }, grid))).toBe(true);
      expect(handleKeydown(keyEvent({ key: 'r' }, grid))).toBe(true);
      expect(handleKeydown(keyEvent({ key: 's' }, grid))).toBe(true);
      expect(playLine).toHaveBeenCalledTimes(2);
      expect(playSelection).toHaveBeenCalledTimes(1);

      expect(handleKeydown(keyEvent({ key: 'x' }, grid))).toBe(true);
      expect(s().selection.activeId).toBe(b.id);
    });

    it('Alt+ArrowUp 在表格上下文中移动行', () => {
      const s = () => useEditorStore.getState();
      const id = s().lines[2].id;
      useEditorStore.setState({ selection: { ids: [id], activeId: id, anchorId: id } });
      const grid = contextTarget('grid');
      expect(handleKeydown(keyEvent({ key: 'ArrowUp', altKey: true }, grid))).toBe(true);
      expect(s().lines[1].id).toBe(id);
    });
  });

  describe('音频与视频上下文', () => {
    it('音频单键 S/R/Space 与 Left/Right 行导航', () => {
      const s = () => useEditorStore.getState();
      const [a, b] = s().lines;
      useEditorStore.setState({ selection: { ids: [a.id], activeId: a.id, anchorId: a.id } });
      const audio = contextTarget('audio');
      const playLine = vi.spyOn(audioEngine, 'playCurrentLine').mockImplementation(() => {});
      const playSelection = vi.spyOn(audioEngine, 'playSelection').mockImplementation(() => {});

      expect(handleKeydown(keyEvent({ key: 'r' }, audio))).toBe(true);
      expect(handleKeydown(keyEvent({ key: ' ' }, audio))).toBe(true);
      expect(handleKeydown(keyEvent({ key: 's' }, audio))).toBe(true);
      expect(playLine).toHaveBeenCalledTimes(2);
      expect(playSelection).toHaveBeenCalledTimes(1);

      expect(handleKeydown(keyEvent({ key: 'ArrowRight' }, audio))).toBe(true);
      expect(s().selection.activeId).toBe(b.id);
      expect(handleKeydown(keyEvent({ key: 'ArrowLeft' }, audio))).toBe(true);
      expect(s().selection.activeId).toBe(a.id);
    });

    it('音频上下文未绑定键、Ctrl+A 不拦截', () => {
      const audio = contextTarget('audio');
      expect(handleKeydown(keyEvent({ key: 'k' }, audio))).toBe(false);
      expect(handleKeydown(keyEvent({ key: 'a', ctrlKey: true }, audio))).toBe(false);
    });

    it('视频上下文不继承 Audio 单键；方向键逐帧', () => {
      const video = contextTarget('video');
      const playLine = vi.spyOn(audioEngine, 'playCurrentLine').mockImplementation(() => {});
      const step = vi.spyOn(playback, 'stepFrame').mockImplementation(() => {});

      expect(handleKeydown(keyEvent({ key: ' ' }, video))).toBe(false);
      expect(handleKeydown(keyEvent({ key: 'r' }, video))).toBe(false);
      expect(handleKeydown(keyEvent({ key: 's' }, video))).toBe(false);
      expect(playLine).not.toHaveBeenCalled();

      expect(handleKeydown(keyEvent({ key: 'ArrowRight' }, video))).toBe(true);
      expect(step).toHaveBeenCalledWith(1);
    });
  });

  it('普通按钮沿用 Default：Space 原生激活、Enter 执行下一行、全局命令仍生效', () => {
    const button = document.createElement('button');
    document.body.appendChild(button);
    const save = vi.spyOn(commandById('project.save')!, 'run');
    const next = vi.spyOn(commandById('editbox.nextLine')!, 'run');
    expect(contextOf(button)).toBe('global');
    expect(handleKeydown(keyEvent({ key: ' ' }, button))).toBe(false);
    expect(handleKeydown(keyEvent({ key: 'Enter' }, button))).toBe(true);
    expect(next).toHaveBeenCalledTimes(1);
    expect(handleKeydown(keyEvent({ key: 's', ctrlKey: true }, button))).toBe(true);
    expect(save).toHaveBeenCalledTimes(1);
  });

  it('弹窗打开时不泄漏全局快捷键', () => {
    const dialog = document.createElement('div');
    dialog.setAttribute('data-hotkey-scope', 'dialog');
    const input = document.createElement('input');
    dialog.appendChild(input);
    document.body.appendChild(dialog);

    const save = vi.spyOn(commandById('project.save')!, 'run');
    expect(handleKeydown(keyEvent({ key: 's', ctrlKey: true }, input))).toBe(false);
    expect(handleKeydown(keyEvent({ key: 'p', ctrlKey: true }, dialog))).toBe(false);
    expect(save).not.toHaveBeenCalled();
  });

  it('菜单展开时不泄漏全局快捷键，Escape 留给菜单处理', () => {
    const menu = document.createElement('div');
    menu.setAttribute('data-hotkey-scope', 'menu');
    document.body.appendChild(menu);
    const grid = contextTarget('grid');
    const toggle = vi.spyOn(playback, 'toggle').mockImplementation(() => {});

    expect(handleKeydown(keyEvent({ key: 'p', ctrlKey: true }, grid))).toBe(false);
    expect(handleKeydown(keyEvent({ key: 'Escape' }, grid))).toBe(false);
    expect(toggle).not.toHaveBeenCalled();
  });

  it('installHotkeys 在捕获阶段只执行一次命令', () => {
    const s = () => useEditorStore.getState();
    const [a, b] = s().lines;
    useEditorStore.setState({ selection: { ids: [a.id], activeId: a.id, anchorId: a.id } });
    const input = editBoxInput();
    const next = commandById('editbox.nextLine')!;
    const run = vi.spyOn(next, 'run');
    const uninstall = installHotkeys();

    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));

    expect(run).toHaveBeenCalledTimes(1);
    expect(s().selection.activeId).toBe(b.id);
    uninstall();
  });
});
