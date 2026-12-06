/**
 * 编辑历史（与“项目安全与审计”完全独立的页面/数据源）：
 * 数据源为项目 operations（编辑操作管道），按步骤展示操作者、精确时间、
 * 动作摘要与字段级 before → after；每一步可“回溯此操作”，回溯做版本
 * 冲突检查并生成新的历史记录，不删除历史。
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { DialogShell } from './Dialogs';
import { getEditorService, isRemoteMode } from '../services/service';
import { describeStepDiffs, type OperationDetail } from '../services/history';
import { useEditorStore } from '../store/editorStore';
import { useUiStore } from '../store/uiStore';
import type { OperationEntry } from '../types';

const PAGE_SIZE = 20;

const KIND_FILTERS: { value: string; label: string }[] = [
  { value: '', label: '全部动作' },
  { value: 'update-lines', label: '修改行（文本/时间/说话人等）' },
  { value: 'insert-lines', label: '插入行（含空轴复制）' },
  { value: 'delete-lines', label: '删除行' },
  { value: 'move-lines', label: '移动行' },
  { value: 'speaker', label: '说话人（新建/重命名/合并/删除）' },
  { value: 'styles', label: '样式与默认样式' },
];

function matchesKind(entry: OperationEntry, filter: string): boolean {
  if (!filter) return true;
  if (filter === 'speaker') {
    return /speaker/.test(entry.action);
  }
  if (filter === 'styles') {
    return /styles/.test(entry.action);
  }
  return entry.action.includes(filter);
}

function StepDetail({
  entry,
  onLoaded,
}: {
  entry: OperationEntry;
  onLoaded?: (detail: OperationDetail | null) => void;
}) {
  const lines = useEditorStore((s) => s.lines);
  const [detail, setDetail] = useState<OperationDetail | null | 'loading' | 'error'>('loading');

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const result = (await getEditorService().getOperationDetail?.(entry.id)) ?? null;
        if (!cancelled) {
          setDetail(result);
          onLoaded?.(result);
        }
      } catch {
        if (!cancelled) {
          setDetail('error');
          onLoaded?.(null);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [entry.id]);

  if (detail === 'loading') return <p className="hint">读取明细…</p>;
  if (detail === 'error') return <p className="hint warn">明细读取失败。</p>;
  if (!detail) return <p className="hint">该操作没有保存明细（可能早于明细记录功能）。</p>;

  const lineLabel = (lineId: string) => {
    const index = lines.findIndex((l) => l.id === lineId);
    return index >= 0 ? `第 ${index + 1} 行` : `行 ${lineId.slice(0, 8)}`;
  };
  const rows = describeStepDiffs(detail.forward, detail.inverse, lineLabel);
  return (
    <div className="history-detail" data-testid="history-detail">
      {!detail.inverse && (
        <p className="hint warn">
          该操作没有保存逆操作数据（可能早于明细记录功能），before 值显示为 “—”。
        </p>
      )}
      {rows.length === 0 ? (
        <p className="hint">无字段级变化。</p>
      ) : (
        <table className="preview-table">
          <thead>
            <tr>
              <th>目标</th>
              <th>字段</th>
              <th>修改前</th>
              <th>修改后</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row, index) => (
              <tr key={index}>
                <td>{row.target}</td>
                <td>{row.field}</td>
                <td>{row.before}</td>
                <td>{row.after}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

export function EditHistoryDialog() {
  const closeDialog = useUiStore((s) => s.closeDialog);
  const operations = useEditorStore((s) => s.operations);
  const refresh = useEditorStore((s) => s.refreshOperations);
  const revertStep = useEditorStore((s) => s.revertStep);
  const [userFilter, setUserFilter] = useState('');
  const [kindFilter, setKindFilter] = useState('');
  const [page, setPage] = useState(1);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [reverting, setReverting] = useState<string | null>(null);
  const remote = isRemoteMode();

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const filtered = useMemo(() => {
    const q = userFilter.trim().toLowerCase();
    return [...operations]
      .reverse()
      .filter((entry) => (!q || entry.userName.toLowerCase().includes(q)))
      .filter((entry) => matchesKind(entry, kindFilter));
  }, [operations, userFilter, kindFilter]);

  const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const pageItems = filtered.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);

  const revert = useCallback(
    (entry: OperationEntry) => {
      setReverting(entry.id);
      void revertStep(entry.id).finally(() => {
        setReverting(null);
        void refresh();
      });
    },
    [revertStep, refresh],
  );

  return (
    <DialogShell title="编辑历史（单步回溯）" xl testId="edit-history">
      <div className="dialog-body">
        <p className="hint">
          这里展示项目的<strong>编辑操作历史</strong>（字幕/说话人/样式修改，来自 operations
          管道），与“文件 → 项目安全与审计”的安全/访问审计完全独立。
          “回溯此操作”会以一条<strong>新记录</strong>撤销该步骤，并做版本冲突检查——
          之后若有人再改过同一目标，会拒绝回溯而不是静默覆盖。
        </p>
        <div className="form-row history-filters">
          <label>操作者</label>
          <input
            value={userFilter}
            placeholder="按操作者筛选…"
            data-testid="history-user-filter"
            onChange={(event) => {
              setUserFilter(event.target.value);
              setPage(1);
            }}
          />
          <label>动作</label>
          <select
            value={kindFilter}
            data-testid="history-kind-filter"
            onChange={(event) => {
              setKindFilter(event.target.value);
              setPage(1);
            }}
          >
            {KIND_FILTERS.map((filter) => (
              <option key={filter.value} value={filter.value}>
                {filter.label}
              </option>
            ))}
          </select>
        </div>
        {pageItems.length === 0 && <p className="hint">暂无符合条件的编辑记录。</p>}
        <div className="history-list" data-testid="history-list">
          {pageItems.map((entry) => (
            <div className="history-step" key={entry.id} data-testid="history-step">
              <div className="history-step-head">
                <span className="rev">r{entry.revision}</span>
                <span className="who">{entry.userName}</span>
                <span className="history-summary">
                  {entry.summary}
                  {entry.isUndo && <span className="undo-mark">（撤销/回溯）</span>}
                </span>
                <span className="hint mono">
                  {new Date(entry.at).toLocaleString('zh-CN', { hour12: false })}
                </span>
                <button
                  className="btn"
                  onClick={() => setExpanded(expanded === entry.id ? null : entry.id)}
                >
                  {expanded === entry.id ? '收起' : '明细'}
                </button>
                <button
                  className="btn primary"
                  disabled={reverting === entry.id}
                  data-testid={`history-revert-${entry.revision}`}
                  title="以一条新记录撤销该步骤；之后有修改时会拒绝并提示冲突"
                  onClick={() => revert(entry)}
                >
                  {reverting === entry.id ? '回溯中…' : '回溯此操作'}
                </button>
              </div>
              {expanded === entry.id && <StepDetail entry={entry} />}
            </div>
          ))}
        </div>
        <div className="form-row">
          <button className="btn" disabled={page <= 1} onClick={() => setPage(page - 1)}>
            上一页
          </button>
          <span className="hint">
            第 {page}/{totalPages} 页 · 共 {filtered.length} 条
          </span>
          <button
            className="btn"
            disabled={page >= totalPages}
            onClick={() => setPage(page + 1)}
          >
            下一页
          </button>
          <button className="btn" onClick={() => void refresh()}>
            刷新
          </button>
        </div>
      </div>
      <div className="dialog-footer">
        <span className="hint" style={{ marginRight: 'auto' }}>
          {remote
            ? '明细来自 GET /operations/{id}/payload；回溯由服务端事务校验并追加新历史记录。'
            : 'mock 环境：明细与逆操作保存在 localStorage，回溯真实可用。'}
        </span>
        <button className="btn primary" onClick={closeDialog}>
          关闭
        </button>
      </div>
    </DialogShell>
  );
}
