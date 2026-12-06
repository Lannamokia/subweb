import { beforeEach, describe, expect, it } from 'vitest';
import { applyMutation, type MutableState } from '../../src/services/mutations';
import { createDemoSnapshot } from '../../src/services/mock/demoProject';
import type { SubtitleLine } from '../../src/types';

function makeState(): MutableState {
  const snap = createDemoSnapshot();
  return { meta: snap.meta, styles: snap.styles, speakers: snap.speakers, lines: snap.lines };
}

describe('applyMutation', () => {
  let state: MutableState;
  let line: SubtitleLine;

  beforeEach(() => {
    state = makeState();
    line = state.lines[0];
  });

  it('update-lines 应用 patch 并增加版本', () => {
    const r = applyMutation(
      state,
      { kind: 'update-lines', updates: [{ id: line.id, baseVersion: line.version, patch: { text: '新文本' } }] },
      { checkVersions: true, userName: 't' },
    );
    expect(r.ok).toBe(true);
    expect(state.lines[0].text).toBe('新文本');
    expect(state.lines[0].version).toBe(line.version + 1);
  });

  it('版本不匹配返回冲突且不修改', () => {
    const r = applyMutation(
      state,
      { kind: 'update-lines', updates: [{ id: line.id, baseVersion: line.version + 99, patch: { text: 'x' } }] },
      { checkVersions: true, userName: 't' },
    );
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.conflicts[0].lineId).toBe(line.id);
      expect(r.conflicts[0].serverLine.text).toBe(line.text);
    }
    expect(state.lines[0].text).toBe(line.text);
  });

  it('insert-lines 插入到源行之后', () => {
    const newLine: SubtitleLine = { ...line, id: 'new-1', text: '' };
    applyMutation(
      state,
      { kind: 'insert-lines', afterId: line.id, lines: [newLine] },
      { checkVersions: true, userName: 't' },
    );
    expect(state.lines[1].id).toBe('new-1');
  });

  it('delete-lines 删除并更新说话人行数', () => {
    const withActor = state.lines.find((l) => l.actor)!;
    const sp = state.speakers.find((s) => s.name === withActor.actor)!;
    const before = sp.lineCount;
    applyMutation(
      state,
      { kind: 'delete-lines', lines: [withActor] },
      { checkVersions: true, userName: 't' },
    );
    expect(state.lines.find((l) => l.id === withActor.id)).toBeUndefined();
    expect(state.speakers.find((s) => s.id === sp.id)!.lineCount).toBe(before - 1);
  });

  it('move-lines 上移/下移', () => {
    const ids = [state.lines[2].id];
    applyMutation(state, { kind: 'move-lines', ids, direction: -1 }, { checkVersions: true, userName: 't' });
    expect(state.lines[1].id).toBe(ids[0]);
    applyMutation(state, { kind: 'move-lines', ids, direction: 1 }, { checkVersions: true, userName: 't' });
    expect(state.lines[2].id).toBe(ids[0]);
  });

  it('rename-speaker 事务内更新引用行', () => {
    const sp = state.speakers.find((s) => s.name === '旁白1')!;
    applyMutation(
      state,
      { kind: 'rename-speaker', id: sp.id, name: '旁白甲' },
      { checkVersions: true, userName: 't' },
    );
    expect(state.speakers.some((s) => s.name === '旁白甲')).toBe(true);
    expect(state.lines.every((l) => l.actor !== '旁白1')).toBe(true);
  });

  it('merge-speakers 把行合并到目标并移除源', () => {
    const from = state.speakers.find((s) => s.name === '旁白1')!;
    const into = state.speakers.find((s) => s.name === '旁白2')!;
    applyMutation(
      state,
      { kind: 'merge-speakers', fromIds: [from.id], intoId: into.id },
      { checkVersions: true, userName: 't' },
    );
    expect(state.speakers.some((s) => s.name === '旁白1')).toBe(false);
    expect(state.lines.every((l) => l.actor !== '旁白1')).toBe(true);
  });

  it('delete-speaker clear 模式清空相关行 Actor', () => {
    const sp = state.speakers.find((s) => s.name === '少女')!;
    applyMutation(
      state,
      { kind: 'delete-speaker', id: sp.id, mode: 'clear' },
      { checkVersions: true, userName: 't' },
    );
    expect(state.lines.every((l) => l.actor !== '少女')).toBe(true);
  });
});
