import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SubtitleLine } from '../../src/types';
import type { Mutation } from '../../src/services/api';
import { useEditorStore } from '../../src/store/editorStore';
import { getMockBackend } from '../../src/services/mock/mockBackend';
import {
  planPairCompletion,
  resolvePairStyles,
  type PairStyleConfig,
} from '../../src/utils/pairCompletion';

let seq = 0;

function makeLine(
  style: string,
  startMs: number,
  overrides: Partial<SubtitleLine> = {},
): SubtitleLine {
  seq += 1;
  return {
    id: `pair-${seq}-${Math.random().toString(36).slice(2, 8)}`,
    comment: false,
    layer: 2,
    startMs,
    endMs: startMs + 1000,
    style,
    actor: '源说话人',
    marginL: 11,
    marginR: 12,
    marginV: 13,
    effect: 'fade',
    text: `原文 ${seq}`,
    version: 3,
    updatedBy: 'seed',
    updatedAt: 123,
    ...overrides,
  };
}

function roleOfLine(line: SubtitleLine, config: PairStyleConfig): 'C' | 'F' | 'O' {
  if (line.style === config.chineseStyle) return 'C';
  if (line.style === config.foreignStyle) return 'F';
  return 'O';
}

function roleString(lines: SubtitleLine[], config: PairStyleConfig): string {
  return lines.map((line) => roleOfLine(line, config)).join('');
}

async function loadDemo(): Promise<{ config: PairStyleConfig }> {
  await getMockBackend().resetDemo();
  await useEditorStore.getState().init();
  const meta = useEditorStore.getState().meta!;
  return { config: { chineseStyle: meta.chineseStyle, foreignStyle: meta.foreignStyle } };
}

async function setup(lines: SubtitleLine[]): Promise<{ config: PairStyleConfig }> {
  const { config } = await loadDemo();
  // 自定义行只存在于 store，避免真实 mock 后端在 resetDemo 后收到旧测试的异步插入。
  vi.spyOn(getMockBackend(), 'apply').mockResolvedValue({ ok: true, revision: 1 });
  useEditorStore.setState({
    lines,
    selection: { ids: [], activeId: null, anchorId: null },
    undoStack: [],
    redoStack: [],
    toasts: [],
    clipboard: null,
    saveState: 'saved',
  });
  return { config };
}

function select(ids: string[]): void {
  useEditorStore.setState({
    selection: { ids, activeId: ids[0] ?? null, anchorId: ids[0] ?? null },
  });
}

describe('配对空轴规划器', () => {
  it('已配对时不插入；同时间的重复同语言行共享一个配对', () => {
    const config = { chineseStyle: '中文', foreignStyle: '外文' };
    const cn = makeLine('中文', 1000);
    const fo = makeLine('外文', 1000);
    expect(planPairCompletion([cn, fo], null, config)).toEqual([]);

    const cn2 = makeLine('中文', 3000);
    const plan = planPairCompletion([cn2, makeLine('中文', 3000)], null, config);
    expect(plan).toEqual([{ sourceId: cn2.id, role: 'foreign', before: false }]);
  });

  it('样式缺失或相同会拒绝配置', () => {
    const styles = [{ name: '中文' }, { name: '外文' }];
    expect(resolvePairStyles(null, styles).ok).toBe(false);
    expect(resolvePairStyles({ chineseStyle: '', foreignStyle: '外文' }, styles).ok).toBe(false);
    expect(
      resolvePairStyles({ chineseStyle: '中文', foreignStyle: '中文' }, styles),
    ).toMatchObject({ ok: false, message: expect.stringContaining('相同') });
    expect(
      resolvePairStyles({ chineseStyle: '中文', foreignStyle: '缺失' }, styles),
    ).toMatchObject({ ok: false, message: expect.stringContaining('已删除') });
    expect(resolvePairStyles({ chineseStyle: '中文', foreignStyle: '外文' }, styles).ok).toBe(true);
  });
});

describe('补全配对空轴（store / mutations）', () => {
  afterEach(() => vi.restoreAllMocks());

  describe('全文件顺序', () => {
    it('仅有中文行：每个中文后插入外文，形成交替顺序', async () => {
      const { config } = await loadDemo();
      const a = makeLine(config.chineseStyle, 1000);
      const b = makeLine(config.chineseStyle, 3000);
      const c = makeLine(config.chineseStyle, 5000, { actor: '另一人', layer: 5, comment: true });
      await setup([a, b, c]);

      useEditorStore.getState().completePairs('project');
      const lines = useEditorStore.getState().lines;

      expect(roleString(lines, config)).toBe('CFCFCF');
      for (let i = 0; i < lines.length; i += 2) {
        expect(lines[i].startMs).toBe(lines[i + 1].startMs);
        expect(lines[i].endMs).toBe(lines[i + 1].endMs);
      }
      const inserted = lines.filter((line) => ![a.id, b.id, c.id].includes(line.id));
      expect(inserted).toHaveLength(3);
      expect(inserted.every((line) => line.style === config.foreignStyle)).toBe(true);
      expect(inserted.every((line) => line.text === '' && line.version === 1)).toBe(true);
      expect(inserted[0]).toMatchObject({
        actor: '源说话人',
        layer: 2,
        marginL: 11,
        marginR: 12,
        marginV: 13,
        effect: 'fade',
      });
      expect(inserted[2]).toMatchObject({ actor: '另一人', layer: 5, comment: true });
    });

    it('仅有外文行：每个外文前插入中文，连续外文也交错', async () => {
      const { config } = await loadDemo();
      const a = makeLine(config.foreignStyle, 1000);
      const b = makeLine(config.foreignStyle, 2000);
      const c = makeLine(config.foreignStyle, 3000);
      await setup([a, b, c]);

      useEditorStore.getState().completePairs('project');
      const lines = useEditorStore.getState().lines;

      expect(roleString(lines, config)).toBe('CFCFCF');
      expect(lines[1].id).toBe(a.id);
      expect(lines[3].id).toBe(b.id);
      expect(lines[5].id).toBe(c.id);
      for (let i = 0; i < lines.length; i += 2) {
        expect(lines[i].style).toBe(config.chineseStyle);
        expect(lines[i].startMs).toBe(lines[i + 1].startMs);
      }
    });

    it('中/外混合行：按时间轴逐个配对，不追加语言块', async () => {
      const { config } = await loadDemo();
      const cn1 = makeLine(config.chineseStyle, 1000);
      const fo2 = makeLine(config.foreignStyle, 2000);
      const cn3 = makeLine(config.chineseStyle, 3000);
      await setup([cn1, fo2, cn3]);

      useEditorStore.getState().completePairs('project');
      const lines = useEditorStore.getState().lines;

      expect(roleString(lines, config)).toBe('CFCFCF');
      expect(lines[0].id).toBe(cn1.id);
      expect(lines[3].id).toBe(fo2.id);
      expect(lines[4].id).toBe(cn3.id);
      expect(lines[2].startMs).toBe(fo2.startMs);
      expect(lines[3].startMs).toBe(fo2.startMs);
    });

    it('已有配对不重复插入；非相邻配对也保持原顺序', async () => {
      const { config } = await loadDemo();
      const cnA = makeLine(config.chineseStyle, 1000);
      const foA = makeLine(config.foreignStyle, 1000);
      const other = makeLine('旁白', 2000);
      const cnB = makeLine(config.chineseStyle, 3000);
      await setup([cnA, foA, other, cnB]);

      useEditorStore.getState().completePairs('project');
      let lines = useEditorStore.getState().lines;
      expect(roleString(lines, config)).toBe('CFOCF');
      expect(lines.filter((line) => line.startMs === 1000)).toHaveLength(2);

      const cnC = makeLine(config.chineseStyle, 5000);
      const foC = makeLine(config.foreignStyle, 5000);
      await setup([cnC, other, foC]);
      const before = useEditorStore.getState().lines.map((line) => line.id);
      useEditorStore.getState().completePairs('project');
      lines = useEditorStore.getState().lines;
      expect(lines.map((line) => line.id)).toEqual(before);
    });

    it('末尾中文行补全后，新外文行位于文件末尾', async () => {
      const { config } = await loadDemo();
      const cn = makeLine(config.chineseStyle, 9000);
      await setup([makeLine('旁白', 1000), cn]);

      useEditorStore.getState().completePairs('project');
      const lines = useEditorStore.getState().lines;

      expect(roleString(lines, config)).toBe('OCF');
      expect(lines[lines.length - 1].style).toBe(config.foreignStyle);
      expect(lines[lines.length - 1].startMs).toBe(cn.startMs);
    });

    it('空项目不报错也不生成行', async () => {
      await setup([]);
      useEditorStore.getState().completePairs('project');
      expect(useEditorStore.getState().lines).toEqual([]);
      expect(useEditorStore.getState().toasts.at(-1)).toMatchObject({ kind: 'info' });
    });
  });

  describe('选择集与整项目', () => {
    it('selection 只处理选择集，仍按时间轴顺序插入', async () => {
      const { config } = await loadDemo();
      const a = makeLine(config.chineseStyle, 1000);
      const b = makeLine(config.chineseStyle, 2000);
      const c = makeLine(config.chineseStyle, 3000);
      await setup([a, b, c]);
      // 故意倒序传入选择集，规划仍按 lines 顺序处理
      select([c.id, a.id]);

      useEditorStore.getState().completePairs('selection');
      const lines = useEditorStore.getState().lines;

      expect(roleString(lines, config)).toBe('CFCCF');
      expect(lines[0].id).toBe(a.id);
      expect(lines[1].startMs).toBe(a.startMs);
      expect(lines[2].id).toBe(b.id);
      expect(lines[3].id).toBe(c.id);
      expect(lines[4].startMs).toBe(c.startMs);
    });

    it('空选择集给出提示，不改动文件', async () => {
      const { config } = await loadDemo();
      const a = makeLine(config.chineseStyle, 1000);
      await setup([a]);
      useEditorStore.getState().completePairs('selection');
      expect(useEditorStore.getState().lines).toHaveLength(1);
      expect(useEditorStore.getState().toasts.at(-1)).toMatchObject({ kind: 'info' });
    });

    it('补全后选中所有新增行，活动行为时间轴上的第一个新增行', async () => {
      const { config } = await loadDemo();
      const a = makeLine(config.chineseStyle, 1000);
      const b = makeLine(config.foreignStyle, 2000);
      await setup([a, b]);
      useEditorStore.getState().completePairs('project');
      const s = useEditorStore.getState();
      const inserted = s.lines.filter((line) => line.id !== a.id && line.id !== b.id);
      expect(s.selection.ids).toEqual(inserted.map((line) => line.id));
      expect(s.selection.activeId).toBe(inserted[0].id);
      expect(s.selection.anchorId).toBe(inserted[0].id);
    });
  });

  describe('样式配置与失败保护', () => {
    it('中文/外文默认样式相同或缺失时阻止批量操作', async () => {
      const { config } = await loadDemo();
      const line = makeLine(config.chineseStyle, 1000);
      await setup([line]);
      const meta = useEditorStore.getState().meta!;

      useEditorStore.setState({ meta: { ...meta, foreignStyle: meta.chineseStyle } });
      useEditorStore.getState().completePairs('project');
      expect(useEditorStore.getState().lines).toHaveLength(1);
      expect(useEditorStore.getState().toasts.at(-1)).toMatchObject({
        kind: 'error',
        message: expect.stringContaining('相同'),
      });

      useEditorStore.setState({ meta: { ...meta, foreignStyle: '不存在的样式' } });
      useEditorStore.getState().completePairs('project');
      expect(useEditorStore.getState().lines).toHaveLength(1);
      expect(useEditorStore.getState().toasts.at(-1)).toMatchObject({
        kind: 'error',
        message: expect.stringContaining('已删除'),
      });
    });

    it('手动空轴也不会在已有中/外配对的时间重复插入', async () => {
      const { config } = await loadDemo();
      const cn = makeLine(config.chineseStyle, 1000);
      const fo = makeLine(config.foreignStyle, 1000);
      await setup([cn, fo]);
      select([cn.id]);

      useEditorStore.getState().duplicateEmptyAxis('foreign');
      expect(useEditorStore.getState().lines).toHaveLength(2);
      expect(useEditorStore.getState().toasts.at(-1)).toMatchObject({
        kind: 'info',
        message: expect.stringContaining('未重复插入'),
      });
    });

    it('单个“复制为中文空轴”遵守中文在外文源行之前', async () => {
      const { config } = await loadDemo();
      const source = makeLine(config.foreignStyle, 5000);
      await setup([source]);
      select([source.id]);

      useEditorStore.getState().duplicateEmptyAxis('chinese');
      const lines = useEditorStore.getState().lines;
      expect(lines.map((line) => line.style)).toEqual([config.chineseStyle, config.foreignStyle]);
      expect(lines[0].startMs).toBe(source.startMs);
      expect(lines[0].text).toBe('');
    });
  });

  describe('撤销/重做与服务端 mutation', () => {
    it('一次撤销移除全部新增行，重做恢复相同的完整顺序', async () => {
      const { config } = await loadDemo();
      const a = makeLine(config.chineseStyle, 1000);
      const b = makeLine(config.foreignStyle, 2000);
      await setup([a, b]);

      useEditorStore.getState().completePairs('project');
      const afterComplete = useEditorStore.getState().lines.map((line) => line.id);
      expect(afterComplete).toHaveLength(4);
      expect(useEditorStore.getState().undoStack).toHaveLength(1);

      useEditorStore.getState().undo();
      expect(useEditorStore.getState().lines.map((line) => line.id)).toEqual([a.id, b.id]);
      let s = useEditorStore.getState();
      expect(s.lines.some((line) => line.id === s.selection.activeId)).toBe(true);
      expect(s.selection.ids.every((id) => s.lines.some((line) => line.id === id))).toBe(true);

      useEditorStore.getState().redo();
      expect(useEditorStore.getState().lines.map((line) => line.id)).toEqual(afterComplete);
      expect(roleString(useEditorStore.getState().lines, config)).toBe('CFCF');
      s = useEditorStore.getState();
      expect(s.lines.some((line) => line.id === s.selection.activeId)).toBe(true);
    });

    it('forward 是逐条 insert-lines，逆操作一次删除所有新增行', async () => {
      const { config } = await loadDemo();
      const cn = makeLine(config.chineseStyle, 1000);
      const fo = makeLine(config.foreignStyle, 2000);
      await setup([cn, fo]);
      const apply = vi.mocked(getMockBackend().apply);
      apply.mockClear();

      useEditorStore.getState().completePairs('project');

      expect(apply).toHaveBeenCalledTimes(1);
      const [mutations, meta] = apply.mock.calls[0];
      const inserts = mutations.filter(
        (mutation): mutation is Extract<Mutation, { kind: 'insert-lines' }> =>
          mutation.kind === 'insert-lines',
      );
      expect(inserts).toHaveLength(2);
      // 中文后插外文；随后“外文前插中文”的锚点已经是刚插入的外文行。
      expect(inserts[0].afterId).toBe(cn.id);
      expect(inserts[1].afterId).toBe(inserts[0].lines[0].id);
      expect(meta.summary).toContain('补全项目配对空轴');
      expect(meta.inverseMutations).toHaveLength(1);
      expect(meta.inverseMutations?.[0]).toMatchObject({
        kind: 'delete-lines',
        lines: expect.arrayContaining(inserts.map((mutation) => mutation.lines[0])),
      });
    });

    it('mock 服务端按顺序应用后，快照顺序与本地一致', async () => {
      const { config } = await loadDemo();
      // 使用演示项目真实行，确保 afterId 在服务端存在
      const demo = useEditorStore.getState();
      const before = demo.lines.length;
      demo.completePairs('project');
      expect(useEditorStore.getState().lines.length).toBeGreaterThan(before);
      expect(roleString(useEditorStore.getState().lines, config)).toContain('CF');

      await new Promise((resolve) => setTimeout(resolve, 450));
      const snapshot = await getMockBackend().loadSnapshot();
      expect(snapshot.lines.map((line) => line.id)).toEqual(
        useEditorStore.getState().lines.map((line) => line.id),
      );
      const operations = await getMockBackend().listOperations(0);
      expect(operations.at(-1)?.summary).toContain('补全项目配对空轴');
    });
  });
});
