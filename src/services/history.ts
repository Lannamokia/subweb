/**
 * 编辑历史：字段级差异描述与单步回溯规划（纯函数，可单测）。
 *
 * 数据源是项目 operations（编辑操作管道），与“项目安全与审计”
 * （安全/访问事件）完全独立。
 *
 * 回溯语义：把目标操作的 inverse 作为一条**新操作**重新应用，
 * 应用前用当前行版本/存在性做冲突检查——目标操作之后若有后续修改，
 * 拒绝回溯并说明原因，绝不静默覆盖他人工作。回滚本身也会生成
 * 新的历史记录，不删除历史。
 */
import type { Mutation } from './api';
import type { Speaker, SubtitleLine } from '../types';

export interface OperationDetail {
  forward: Mutation[];
  /** 逆操作（含 before 值）；remote 未提供时为 null */
  inverse: Mutation[] | null;
}

/** 后端尚未提供单步回滚/明细接口。 */
export class HistoryRevertUnsupportedError extends Error {
  readonly code = 'HISTORY_REVERT_API_MISSING' as const;
  constructor() {
    super('后端尚未提供单步回滚接口');
    this.name = 'HistoryRevertUnsupportedError';
  }
}

export interface StepDiff {
  target: string;
  field: string;
  before: string;
  after: string;
}

const FIELD_LABELS: Record<string, string> = {
  text: '文本',
  startMs: '开始时间',
  endMs: '结束时间',
  style: '样式',
  actor: '说话人',
  layer: 'Layer',
  marginL: '左边距',
  marginR: '右边距',
  marginV: '垂直边距',
  effect: 'Effect',
  comment: '注释',
  color: '颜色',
  name: '名称',
  order: '排序',
  lineCount: '行数',
};

function formatValue(field: string, value: unknown): string {
  if (value === undefined) return '—';
  if (value === null) return '（空）';
  if (typeof value === 'boolean') return value ? '是' : '否';
  if (typeof value === 'number') {
    if (field === 'startMs' || field === 'endMs') return `${value}ms`;
    return String(value);
  }
  const text = String(value);
  if (!text) return '（空）';
  return text.length > 60 ? `${text.slice(0, 60)}…` : text;
}

export type LineLabelResolver = (lineId: string) => string;

const defaultLineLabel: LineLabelResolver = (lineId) => `行 ${lineId.slice(0, 8)}`;

/**
 * 生成字段级 before → after 差异。
 * inverse 缺失时（remote 现状）before 显示为 “—”。
 */
export function describeStepDiffs(
  forward: Mutation[],
  inverse: Mutation[] | null,
  lineLabel: LineLabelResolver = defaultLineLabel,
): StepDiff[] {
  const rows: StepDiff[] = [];
  const inverseUpdates = new Map<string, Map<string, unknown>>();
  if (inverse) {
    for (const mutation of inverse) {
      if (mutation.kind !== 'update-lines') continue;
      for (const update of mutation.updates) {
        const fields = new Map<string, unknown>();
        for (const [key, value] of Object.entries(update.patch)) fields.set(key, value);
        inverseUpdates.set(update.id, fields);
      }
    }
  }
  for (const mutation of forward) {
    switch (mutation.kind) {
      case 'update-lines': {
        for (const update of mutation.updates) {
          for (const [field, after] of Object.entries(update.patch)) {
            rows.push({
              target: lineLabel(update.id),
              field: FIELD_LABELS[field] ?? field,
              before: inverse ? formatValue(field, inverseUpdates.get(update.id)?.get(field)) : '—',
              after: formatValue(field, after),
            });
          }
        }
        break;
      }
      case 'insert-lines': {
        for (const line of mutation.lines) {
          rows.push({
            target: lineLabel(line.id),
            field: '整行',
            before: '（不存在）',
            after: `新增：${line.text || '（空文本）'} [${line.style}]`,
          });
        }
        break;
      }
      case 'delete-lines': {
        for (const line of mutation.lines) {
          rows.push({
            target: lineLabel(line.id),
            field: '整行',
            before: `删除前：${line.text || '（空文本）'} [${line.style}]`,
            after: '（已删除）',
          });
        }
        break;
      }
      case 'move-lines': {
        rows.push({
          target: `${mutation.ids.length} 行`,
          field: '顺序',
          before: '—',
          after: mutation.direction === -1 ? '上移一位' : '下移一位',
        });
        break;
      }
      case 'add-speaker': {
        rows.push({
          target: `说话人「${mutation.speaker.name}」`,
          field: '说话人',
          before: '（不存在）',
          after: '新增',
        });
        break;
      }
      case 'update-speaker': {
        for (const [field, after] of Object.entries(mutation.patch)) {
          rows.push({
            target: `说话人 ${mutation.id.slice(0, 8)}`,
            field: FIELD_LABELS[field] ?? field,
            before: '—',
            after: formatValue(field, after),
          });
        }
        break;
      }
      case 'rename-speaker': {
        rows.push({
          target: `说话人 ${mutation.id.slice(0, 8)}`,
          field: '名称',
          before: inverse
            ? formatValue('name', inverse.find((m) => m.kind === 'rename-speaker')?.name)
            : '—',
          after: mutation.name,
        });
        break;
      }
      case 'merge-speakers': {
        rows.push({
          target: `${mutation.fromIds.length} 个说话人`,
          field: '合并',
          before: '—',
          after: `合并到 ${mutation.intoId.slice(0, 8)}`,
        });
        break;
      }
      case 'delete-speaker': {
        rows.push({
          target: `说话人 ${mutation.id.slice(0, 8)}`,
          field: '说话人',
          before: '存在',
          after: '删除（相关行已清空）',
        });
        break;
      }
      case 'set-default-styles': {
        if (mutation.chinese !== undefined) {
          rows.push({ target: '项目设置', field: '中文默认样式', before: '—', after: mutation.chinese });
        }
        if (mutation.foreign !== undefined) {
          rows.push({ target: '项目设置', field: '外文默认样式', before: '—', after: mutation.foreign });
        }
        break;
      }
      case 'replace-styles': {
        rows.push({
          target: '样式表',
          field: '样式',
          before: '—',
          after: `${mutation.styles.length} 个样式（${mutation.styles
            .map((s) => s.name)
            .slice(0, 5)
            .join('、')}${mutation.styles.length > 5 ? '…' : ''}）`,
        });
        break;
      }
    }
  }
  return rows;
}

export interface RevertState {
  lines: SubtitleLine[];
  speakers: Speaker[];
}

export type RevertPlan =
  | { ok: true; mutations: Mutation[] }
  | { ok: false; reason: string };

/**
 * 校验目标操作的 inverse 能否安全应用（版本/存在性检查）。
 * 通过则返回可提交的 Mutation 列表；否则返回可读的冲突原因。
 */
export function planRevert(detail: OperationDetail, state: RevertState): RevertPlan {
  const { inverse } = detail;
  if (!inverse) return { ok: false, reason: '缺少逆操作数据，无法回溯' };
  const lineById = new Map(state.lines.map((l) => [l.id, l]));
  for (const mutation of inverse) {
    switch (mutation.kind) {
      case 'update-lines': {
        for (const update of mutation.updates) {
          const line = lineById.get(update.id);
          if (!line) return { ok: false, reason: '目标行已不存在（可能被后续操作删除）' };
          if (line.version !== update.baseVersion) {
            return {
              ok: false,
              reason: `目标行在该操作之后又被修改（当前版本 v${line.version}，回溯预期 v${update.baseVersion}），请先人工确认`,
            };
          }
        }
        break;
      }
      case 'delete-lines': {
        // 回溯“插入”：要求行仍存在且未被修改
        for (const line of mutation.lines) {
          const current = lineById.get(line.id);
          if (!current) return { ok: false, reason: '要撤销的新增行已不存在' };
          if (current.version !== line.version) {
            return { ok: false, reason: '要撤销的新增行之后又被修改，不能静默删除' };
          }
        }
        break;
      }
      case 'insert-lines': {
        // 回溯“删除”：要求行 id 未被占用
        for (const line of mutation.lines) {
          if (lineById.has(line.id)) return { ok: false, reason: '要恢复的行 id 已存在，无法回溯' };
        }
        break;
      }
      case 'move-lines': {
        for (const id of mutation.ids) {
          if (!lineById.has(id)) return { ok: false, reason: '要移动的行已不存在' };
        }
        break;
      }
      case 'add-speaker': {
        if (state.speakers.some((s) => s.name === mutation.speaker.name)) {
          return { ok: false, reason: `说话人「${mutation.speaker.name}」已存在，无法恢复` };
        }
        break;
      }
      case 'delete-speaker': {
        const speaker = state.speakers.find((s) => s.id === mutation.id);
        if (!speaker) return { ok: false, reason: '要删除的说话人已不存在' };
        if (state.lines.some((l) => l.actor === speaker.name)) {
          return {
            ok: false,
            reason: `说话人「${speaker.name}」仍被行引用（该操作之后有人使用），不能静默清空`,
          };
        }
        break;
      }
      case 'rename-speaker': {
        if (!state.speakers.some((s) => s.id === mutation.id)) {
          return { ok: false, reason: '要重命名的说话人已不存在' };
        }
        break;
      }
      case 'update-speaker': {
        if (!state.speakers.some((s) => s.id === mutation.id)) {
          return { ok: false, reason: '要修改的说话人已不存在' };
        }
        break;
      }
      case 'merge-speakers': {
        if (!state.speakers.some((s) => s.id === mutation.intoId)) {
          return { ok: false, reason: '合并目标说话人已不存在' };
        }
        break;
      }
      case 'set-default-styles':
      case 'replace-styles':
        break; // 整表/整值替换，总是可应用
    }
  }
  return { ok: true, mutations: inverse };
}
