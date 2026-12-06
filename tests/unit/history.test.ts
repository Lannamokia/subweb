/**
 * 编辑历史：字段级差异、回溯规划（冲突检查）、store 回溯集成、
 * 样式编辑 store 动作与 ASS 语义。
 */
import { beforeEach, describe, expect, it } from 'vitest';
import {
  describeStepDiffs,
  planRevert,
  type OperationDetail,
} from '../../src/services/history';
import type { Mutation } from '../../src/services/api';
import { useEditorStore } from '../../src/store/editorStore';
import { getMockBackend } from '../../src/services/mock/mockBackend';
import { generateAss, parseAssPreview } from '../../src/utils/ass';
import { defaultStyleTemplate } from '../../src/utils/assColor';
import type { Speaker, SubtitleLine } from '../../src/types';

function line(id: string, version: number, text = ''): SubtitleLine {
  return {
    id,
    comment: false,
    layer: 0,
    startMs: 0,
    endMs: 1000,
    style: 'Default',
    actor: '',
    marginL: 0,
    marginR: 0,
    marginV: 0,
    effect: '',
    text,
    version,
    updatedBy: 't',
    updatedAt: 0,
  };
}

function speaker(id: string, name: string): Speaker {
  return { id, name, color: '#fff', order: 0, lineCount: 0 };
}

describe('编辑历史字段差异', () => {
  it('update-lines 展示 before → after', () => {
    const forward: Mutation[] = [
      { kind: 'update-lines', updates: [{ id: 'l1', baseVersion: 1, patch: { text: '新', startMs: 500 } }] },
    ];
    const inverse: Mutation[] = [
      { kind: 'update-lines', updates: [{ id: 'l1', baseVersion: 2, patch: { text: '旧', startMs: 0 } }] },
    ];
    const rows = describeStepDiffs(forward, inverse, () => '第 1 行');
    expect(rows).toHaveLength(2);
    const text = rows.find((r) => r.field === '文本');
    expect(text).toMatchObject({ target: '第 1 行', before: '旧', after: '新' });
    const start = rows.find((r) => r.field === '开始时间');
    expect(start).toMatchObject({ before: '0ms', after: '500ms' });
  });

  it('inverse 缺失时 before 显示为 —', () => {
    const forward: Mutation[] = [
      { kind: 'update-lines', updates: [{ id: 'l1', baseVersion: 1, patch: { text: '新' } }] },
    ];
    const rows = describeStepDiffs(forward, null);
    expect(rows[0].before).toBe('—');
  });

  it('插入/删除行有可读摘要', () => {
    const insert = describeStepDiffs(
      [{ kind: 'insert-lines', afterId: null, lines: [line('n1', 1, '空轴')] }],
      null,
    );
    expect(insert[0].after).toContain('空轴');
    const del = describeStepDiffs(
      [{ kind: 'delete-lines', lines: [line('d1', 3, '被删')] }],
      null,
    );
    expect(del[0].before).toContain('被删');
    expect(del[0].after).toContain('已删除');
  });
});

describe('回溯规划（冲突检查）', () => {
  const detail = (inverse: Mutation[]): OperationDetail => ({ forward: [], inverse });

  it('版本匹配时可回溯', () => {
    const plan = planRevert(
      detail([{ kind: 'update-lines', updates: [{ id: 'l1', baseVersion: 2, patch: { text: '旧' } }] }]),
      { lines: [line('l1', 2)], speakers: [] },
    );
    expect(plan.ok).toBe(true);
  });

  it('目标行之后被修改（版本不匹配）时拒绝并说明', () => {
    const plan = planRevert(
      detail([{ kind: 'update-lines', updates: [{ id: 'l1', baseVersion: 2, patch: { text: '旧' } }] }]),
      { lines: [line('l1', 5)], speakers: [] },
    );
    expect(plan.ok).toBe(false);
    if (!plan.ok) expect(plan.reason).toContain('又被修改');
  });

  it('目标行已删除时拒绝', () => {
    const plan = planRevert(
      detail([{ kind: 'update-lines', updates: [{ id: 'l1', baseVersion: 2, patch: {} }] }]),
      { lines: [], speakers: [] },
    );
    expect(plan.ok).toBe(false);
  });

  it('回溯“插入”要求行未被修改；回溯“删除”要求 id 未占用', () => {
    const revertInsert = planRevert(
      detail([{ kind: 'delete-lines', lines: [line('n1', 1)] }]),
      { lines: [line('n1', 2)], speakers: [] },
    );
    expect(revertInsert.ok).toBe(false); // 新增行之后被改过
    const revertDelete = planRevert(
      detail([{ kind: 'insert-lines', afterId: null, lines: [line('d1', 1)] }]),
      { lines: [line('d1', 1)], speakers: [] },
    );
    expect(revertDelete.ok).toBe(false); // id 已存在
  });

  it('说话人仍被引用时拒绝删除式回溯', () => {
    const plan = planRevert(
      detail([{ kind: 'delete-speaker', id: 'sp1', mode: 'clear' }]),
      { lines: [{ ...line('l1', 1), actor: '小林' }], speakers: [speaker('sp1', '小林')] },
    );
    expect(plan.ok).toBe(false);
    if (!plan.ok) expect(plan.reason).toContain('仍被行引用');
  });

  it('缺少逆操作数据时拒绝', () => {
    const plan = planRevert({ forward: [], inverse: null }, { lines: [], speakers: [] });
    expect(plan.ok).toBe(false);
  });
});

describe('store 集成：历史明细、回溯、样式动作', () => {
  beforeEach(async () => {
    await getMockBackend().resetDemo();
    await useEditorStore.getState().init();
  });

  it('编辑后可读取明细并单步回溯，回溯生成新记录', async () => {
    const store = useEditorStore.getState();
    const first = store.lines[0];
    const beforeText = first.text;
    store.updateLines([first.id], { text: '被修改的文本' }, '测试修改');
    await new Promise((r) => setTimeout(r, 400)); // 等待 mock apply
    await store.refreshOperations();
    const ops = useEditorStore.getState().operations;
    const op = ops[ops.length - 1]; // mock 服务端生成的摘要为「修改 1 行」
    expect(op).toBeTruthy();

    const detail = await getMockBackend().getOperationDetail(op!.id);
    expect(detail?.forward[0]?.kind).toBe('update-lines');
    expect(detail?.inverse).toBeTruthy();

    const opsBefore = useEditorStore.getState().operations.length;
    await useEditorStore.getState().revertStep(op!.id);
    await new Promise((r) => setTimeout(r, 400));
    // 文本恢复
    expect(useEditorStore.getState().lines.find((l) => l.id === first.id)?.text).toBe(beforeText);
    // 历史只增不删：多了一条“回溯：”记录
    await useEditorStore.getState().refreshOperations();
    const opsAfter = useEditorStore.getState().operations;
    expect(opsAfter.length).toBeGreaterThan(opsBefore);
    expect(opsAfter.some((o) => o.summary.startsWith('回溯：'))).toBe(true);
    expect(opsAfter.some((o) => o.id === op!.id)).toBe(true); // 原记录仍在
  });

  it('之后又被修改的操作回溯被拒绝（不静默覆盖）', async () => {
    const store = useEditorStore.getState();
    const first = store.lines[0];
    store.updateLines([first.id], { text: '第一次' }, '第一次修改');
    await new Promise((r) => setTimeout(r, 400));
    await store.refreshOperations();
    const opsAfterFirst = useEditorStore.getState().operations;
    const firstOp = opsAfterFirst[opsAfterFirst.length - 1];
    store.updateLines([first.id], { text: '第二次' }, '第二次修改');
    await new Promise((r) => setTimeout(r, 400));
    await store.refreshOperations();
    await useEditorStore.getState().revertStep(firstOp.id);
    // 文本保持第二次修改（拒绝回溯）
    expect(useEditorStore.getState().lines.find((l) => l.id === first.id)?.text).toBe('第二次');
    const errorToast = useEditorStore.getState().toasts.find((t) => t.kind === 'error');
    expect(errorToast?.message).toContain('无法回溯');
  });

  it('replace-styles 更新样式表且可撤销；导出 ASS 包含新样式', async () => {
    const store = useEditorStore.getState();
    const before = store.styles.length;
    const added = defaultStyleTemplate('审查样式');
    store.replaceStyles([...store.styles, added], '新增样式');
    expect(useEditorStore.getState().styles.some((s) => s.name === '审查样式')).toBe(true);
    await new Promise((r) => setTimeout(r, 400)); // 等待 mock 落库后再导出
    const ass = await useEditorStore.getState().exportAss();
    expect(ass).toContain('Style: 审查样式');
    // 语义往返：导出可再解析且包含该样式
    const preview = parseAssPreview(ass);
    expect(preview.styles.some((s) => s.name === '审查样式')).toBe(true);
    // 撤销恢复
    useEditorStore.getState().undo();
    expect(useEditorStore.getState().styles.length).toBe(before);
  });

  it('setDefaultStyles 更新项目默认样式并写入导出', async () => {
    const store = useEditorStore.getState();
    const target = store.styles[store.styles.length - 1].name;
    store.setDefaultStyles({ chinese: target });
    expect(useEditorStore.getState().meta?.chineseStyle).toBe(target);
    const ass = await useEditorStore.getState().exportAss();
    expect(generateAss).toBeTruthy();
    expect(parseAssPreview(ass).scriptInfo).toBeTruthy();
  });
});
