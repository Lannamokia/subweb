import { beforeEach, describe, expect, it } from 'vitest';
import { useEditorStore } from '../../src/store/editorStore';
import { getMockBackend } from '../../src/services/mock/mockBackend';

async function freshStore() {
  await getMockBackend().resetDemo();
  await useEditorStore.getState().init();
  useEditorStore.setState({
    undoStack: [],
    redoStack: [],
    conflicts: [],
    selection: { ids: [], activeId: null, anchorId: null },
  });
  return useEditorStore.getState();
}

describe('editorStore 选择与编辑', () => {
  beforeEach(async () => {
    await freshStore();
  });

  it('单击选择并激活；Ctrl 增选；Shift 范围选择；Alt 只改活动行', () => {
    const s = () => useEditorStore.getState();
    const [a, b, c, d] = s().lines;
    s().clickLine(a.id, { ctrl: false, shift: false, alt: false });
    expect(s().selection.ids).toEqual([a.id]);
    expect(s().selection.activeId).toBe(a.id);

    s().clickLine(c.id, { ctrl: true, shift: false, alt: false });
    expect(s().selection.ids).toEqual([a.id, c.id]);
    expect(s().selection.activeId).toBe(c.id);

    s().clickLine(d.id, { ctrl: false, shift: true, alt: false });
    expect(s().selection.ids).toEqual([c.id, d.id]);

    s().clickLine(b.id, { ctrl: false, shift: false, alt: true });
    expect(s().selection.activeId).toBe(b.id);
    expect(s().selection.ids).toEqual([c.id, d.id]); // 选择集不变
  });

  it('Alt+上下移动选中行（move-lines）', () => {
    const s = () => useEditorStore.getState();
    const ids = [s().lines[3].id, s().lines[4].id];
    useEditorStore.setState({
      selection: { ids, activeId: ids[0], anchorId: ids[0] },
    });
    s().moveLines(ids, -1);
    expect(s().lines[2].id).toBe(ids[0]);
    expect(s().lines[3].id).toBe(ids[1]);
    s().undo();
    expect(s().lines[3].id).toBe(ids[0]);
  });

  it('复制空轴（中文/外文）：时间一致、文本为空、样式正确、Actor 保留、一次撤销可删除', () => {
    const s = () => useEditorStore.getState();
    const src = s().lines[5];
    useEditorStore.setState({ selection: { ids: [src.id], activeId: src.id, anchorId: src.id } });

    s().duplicateEmptyAxis('chinese');
    let lines = s().lines;
    let idx = lines.findIndex((l) => l.id === src.id);
    const cn = lines[idx + 1];
    expect(cn.startMs).toBe(src.startMs);
    expect(cn.endMs).toBe(src.endMs);
    expect(cn.text).toBe('');
    expect(cn.style).toBe(s().meta!.chineseStyle);
    expect(cn.actor).toBe(src.actor);
    expect(cn.layer).toBe(src.layer);
    expect(s().selection.activeId).toBe(cn.id);

    s().undo();
    lines = s().lines;
    expect(lines.find((l) => l.id === cn.id)).toBeUndefined();

    // 重新选中源行再复制外文空轴
    useEditorStore.setState({ selection: { ids: [src.id], activeId: src.id, anchorId: src.id } });
    s().duplicateEmptyAxis('foreign');
    lines = s().lines;
    idx = lines.findIndex((l) => l.id === src.id);
    const fo = lines[idx + 1];
    expect(fo.style).toBe(s().meta!.foreignStyle);
    expect(fo.text).toBe('');
    expect(fo.startMs).toBe(src.startMs);
  });

  it('多选时复制空轴被拒绝', () => {
    const s = () => useEditorStore.getState();
    const [a, b] = s().lines;
    useEditorStore.setState({ selection: { ids: [a.id, b.id], activeId: a.id, anchorId: a.id } });
    const before = s().lines.length;
    s().duplicateEmptyAxis('chinese');
    expect(s().lines.length).toBe(before);
  });

  it('时间校验：End <= Start 拒绝提交', () => {
    const s = () => useEditorStore.getState();
    const line = s().lines[0];
    expect(s().setLineTimes(line.id, 5000, 1000)).toBe(false);
    expect(s().lines[0].endMs).toBe(line.endMs);
    expect(s().setLineTimes(line.id, 1000, 5000)).toBe(true);
    expect(s().lines[0].startMs).toBe(1000);
  });

  it('说话人：应用、重命名同步行、合并、删除清空', () => {
    const s = () => useEditorStore.getState();
    const line = s().lines[10];
    useEditorStore.setState({ selection: { ids: [line.id], activeId: line.id, anchorId: line.id } });
    s().applySpeaker('旁白1');
    expect(s().lines[10].actor).toBe('旁白1');

    const sp = s().speakers.find((x) => x.name === '旁白1')!;
    s().renameSpeaker(sp.id, '旁白一号');
    expect(s().lines[10].actor).toBe('旁白一号');
    expect(s().lines.every((l) => l.actor !== '旁白1')).toBe(true);

    const into = s().speakers.find((x) => x.name === '旁白2')!;
    s().mergeSpeakers([sp.id], into.id);
    expect(s().speakers.some((x) => x.name === '旁白一号')).toBe(false);
    expect(s().lines[10].actor).toBe('旁白2');

    s().deleteSpeaker(into.id, 'clear');
    expect(s().lines.every((l) => l.actor !== '旁白2')).toBe(true);
  });

  it('行内输入新说话人名自动创建 Speaker', () => {
    const s = () => useEditorStore.getState();
    const line = s().lines[2];
    s().updateLines([line.id], { actor: '新角色' });
    expect(s().speakers.some((x) => x.name === '新角色')).toBe(true);
    expect(s().lines[2].actor).toBe('新角色');
  });

  it('撤销/重做栈', () => {
    const s = () => useEditorStore.getState();
    const line = s().lines[0];
    s().updateLines([line.id], { text: '第一次修改' });
    s().updateLines([line.id], { text: '第二次修改' });
    expect(s().undoStack.length).toBe(2);
    s().undo();
    expect(s().lines[0].text).toBe('第一次修改');
    s().undo();
    expect(s().lines[0].text).toBe(line.text);
    s().redo();
    expect(s().lines[0].text).toBe('第一次修改');
  });

  it('文本草稿防抖：flush 后生成单个撤销操作', () => {
    const s = () => useEditorStore.getState();
    const line = s().lines[0];
    useEditorStore.setState({ selection: { ids: [line.id], activeId: line.id, anchorId: line.id } });
    s().setDraftText([line.id], '你');
    s().setDraftText([line.id], '你好');
    s().setDraftText([line.id], '你好，世界');
    expect(s().lines[0].text).toBe('你好，世界');
    s().flushPendingEdit();
    const ops = s().undoStack.filter((o) => o.summary === '编辑文本');
    expect(ops.length).toBe(1);
    s().undo();
    expect(s().lines[0].text).toBe(line.text);
  });
});
