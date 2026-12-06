/**
 * Mutation 的统一应用逻辑：store（本地）与 mock backend（模拟服务端）共用，
 * 保证两端状态一致；Rust 后端在事务中实现等价语义。
 */
import type { AssStyle, ProjectMeta, Speaker, SubtitleLine } from '../types';
import type { ApplyConflict, LinePatch, Mutation } from './api';

export interface MutableState {
  meta: ProjectMeta;
  styles: AssStyle[];
  speakers: Speaker[];
  lines: SubtitleLine[];
}

export type MutationResult =
  | { ok: true }
  | { ok: false; conflicts: ApplyConflict[] };

export function recomputeSpeakerCounts(speakers: Speaker[], lines: SubtitleLine[]): Speaker[] {
  const counts = new Map<string, number>();
  for (const l of lines) {
    const name = l.actor.trim();
    if (name) counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return speakers.map((s) => ({ ...s, lineCount: counts.get(s.name) ?? 0 }));
}

export function applyMutation(
  state: MutableState,
  mutation: Mutation,
  opts: { checkVersions: boolean; userName: string },
): MutationResult {
  const { lines, speakers } = state;
  const now = Date.now();
  switch (mutation.kind) {
    case 'update-lines': {
      const conflicts: ApplyConflict[] = [];
      if (opts.checkVersions) {
        for (const u of mutation.updates) {
          const line = lines.find((l) => l.id === u.id);
          if (line && line.version !== u.baseVersion) {
            conflicts.push({ lineId: u.id, serverLine: { ...line }, attemptedPatch: u.patch });
          }
        }
        if (conflicts.length) return { ok: false, conflicts };
      }
      for (const u of mutation.updates) {
        const idx = lines.findIndex((l) => l.id === u.id);
        if (idx < 0) continue;
        const patched: SubtitleLine = {
          ...lines[idx],
          ...(u.patch as LinePatch),
          version: lines[idx].version + 1,
          updatedBy: opts.userName,
          updatedAt: now,
        };
        lines[idx] = patched;
      }
      return { ok: true };
    }
    case 'insert-lines': {
      const idx = mutation.afterId ? lines.findIndex((l) => l.id === mutation.afterId) : -1;
      const at = mutation.afterId && idx >= 0 ? idx + 1 : 0;
      lines.splice(at, 0, ...mutation.lines.map((l) => ({ ...l })));
      state.speakers = recomputeSpeakerCounts(speakers, lines);
      return { ok: true };
    }
    case 'delete-lines': {
      const ids = new Set(mutation.lines.map((l) => l.id));
      state.lines = lines.filter((l) => !ids.has(l.id));
      state.speakers = recomputeSpeakerCounts(state.speakers, state.lines);
      return { ok: true };
    }
    case 'move-lines': {
      const ids = new Set(mutation.ids);
      const arr = state.lines;
      if (mutation.direction === -1) {
        for (let i = 1; i < arr.length; i++) {
          if (ids.has(arr[i].id) && !ids.has(arr[i - 1].id)) {
            [arr[i - 1], arr[i]] = [arr[i], arr[i - 1]];
          }
        }
      } else {
        for (let i = arr.length - 2; i >= 0; i--) {
          if (ids.has(arr[i].id) && !ids.has(arr[i + 1].id)) {
            [arr[i + 1], arr[i]] = [arr[i], arr[i + 1]];
          }
        }
      }
      return { ok: true };
    }
    case 'add-speaker': {
      state.speakers = recomputeSpeakerCounts([...speakers, { ...mutation.speaker }], lines);
      return { ok: true };
    }
    case 'update-speaker': {
      state.speakers = speakers.map((s) =>
        s.id === mutation.id ? { ...s, ...mutation.patch } : s,
      );
      return { ok: true };
    }
    case 'rename-speaker': {
      const sp = speakers.find((s) => s.id === mutation.id);
      if (!sp) return { ok: true };
      const oldName = sp.name;
      state.speakers = speakers.map((s) =>
        s.id === mutation.id ? { ...s, name: mutation.name } : s,
      );
      state.lines = lines.map((l) =>
        l.actor === oldName
          ? { ...l, actor: mutation.name, version: l.version + 1, updatedBy: opts.userName, updatedAt: now }
          : l,
      );
      state.speakers = recomputeSpeakerCounts(state.speakers, state.lines);
      return { ok: true };
    }
    case 'merge-speakers': {
      const into = speakers.find((s) => s.id === mutation.intoId);
      if (!into) return { ok: true };
      const fromNames = new Set(
        speakers.filter((s) => mutation.fromIds.includes(s.id)).map((s) => s.name),
      );
      state.lines = lines.map((l) =>
        fromNames.has(l.actor)
          ? { ...l, actor: into.name, version: l.version + 1, updatedBy: opts.userName, updatedAt: now }
          : l,
      );
      state.speakers = recomputeSpeakerCounts(
        speakers.filter((s) => !mutation.fromIds.includes(s.id)),
        state.lines,
      );
      return { ok: true };
    }
    case 'delete-speaker': {
      const sp = speakers.find((s) => s.id === mutation.id);
      if (!sp) return { ok: true };
      if (mutation.mode === 'clear') {
        state.lines = lines.map((l) =>
          l.actor === sp.name
            ? { ...l, actor: '', version: l.version + 1, updatedBy: opts.userName, updatedAt: now }
            : l,
        );
      }
      state.speakers = recomputeSpeakerCounts(
        speakers.filter((s) => s.id !== mutation.id),
        state.lines,
      );
      return { ok: true };
    }
    case 'set-default-styles': {
      if (mutation.chinese !== undefined) state.meta.chineseStyle = mutation.chinese;
      if (mutation.foreign !== undefined) state.meta.foreignStyle = mutation.foreign;
      return { ok: true };
    }
    case 'replace-styles': {
      state.styles = mutation.styles.map((s) => ({ ...s }));
      return { ok: true };
    }
  }
}
