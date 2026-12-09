/**
 * 其余对话框：查找替换、快捷键表（含冲突检测）、导出、关于。
 * （编辑历史见 EditHistoryDialog.tsx；样式管理见 StylesDialog.tsx；
 * 成员面板见 MembersDialog.tsx。）
 * DialogShell 是所有弹窗的统一外壳：现代圆角/阴影、Escape 关闭、遮罩点击关闭、
 * 焦点管理与焦点返回、aria 语义；新增弹窗必须复用它。
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { allCommands } from '../store/commands';
import { useEditorStore } from '../store/editorStore';
import { isRemoteMode } from '../services/service';
import { useUiStore } from '../store/uiStore';

const FOCUSABLE =
  'a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])';

export function DialogShell({
  title,
  children,
  wide,
  xl,
  testId,
  onClose,
  className,
}: {
  title: string;
  children: React.ReactNode;
  wide?: boolean;
  /** 比 wide 更宽（转码档位/硬件/安全审计等宽表格弹窗） */
  xl?: boolean;
  testId?: string;
  className?: string;
  /** 默认关闭 uiStore 对话框；向导等自管理场景可覆盖 */
  onClose?: () => void;
}) {
  const closeDialog = useUiStore((s) => s.closeDialog);
  const close = onClose ?? closeDialog;
  const dialogRef = useRef<HTMLDivElement>(null);
  const restoreFocusRef = useRef<HTMLElement | null>(null);

  // 打开时记录并转移焦点；关闭时归还给触发元素
  useEffect(() => {
    restoreFocusRef.current = document.activeElement as HTMLElement | null;
    const node = dialogRef.current;
    const target =
      node?.querySelector<HTMLElement>('[data-autofocus]') ??
      node?.querySelector<HTMLElement>(
        '.dialog-body input, .dialog-body select, .dialog-body textarea',
      ) ??
      node?.querySelector<HTMLElement>(FOCUSABLE) ??
      node;
    target?.focus();
    return () => {
      restoreFocusRef.current?.focus?.();
    };
  }, []);

  // Escape 关闭（capture 阶段，避免落入编辑器快捷键）
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      const target = event.target;
      // Popovers/comboboxes can consume Escape locally without closing the dialog.
      if (target instanceof Element && target.closest('[data-escape-local="true"]')) return;
      event.preventDefault();
      event.stopPropagation();
      close();
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [close]);

  // 简单焦点圈定：Tab 在弹窗内循环
  const trapTab = (event: React.KeyboardEvent) => {
    if (event.key !== 'Tab') return;
    const node = dialogRef.current;
    if (!node) return;
    const items = [...node.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(
      (el) => el.offsetParent !== null,
    );
    if (!items.length) return;
    const first = items[0];
    const last = items[items.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  };

  return (
    <div
      className="dialog-backdrop"
      data-hotkey-scope="dialog"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) close();
      }}
    >
      <div
        ref={dialogRef}
        className={`dialog${wide ? ' wide' : ''}${xl ? ' xl' : ''}${className ? ` ${className}` : ''}`}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        tabIndex={-1}
        data-testid={testId}
        onKeyDown={trapTab}
      >
        <div className="dialog-title">
          <span>{title}</span>
          <button className="dialog-close" aria-label="关闭对话框" onClick={close}>
            ✕
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}

export function FindReplaceDialog() {
  const closeDialog = useUiStore((s) => s.closeDialog);
  const [query, setQuery] = useState('');
  const [replacement, setReplacement] = useState('');
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [cursor, setCursor] = useState(0);
  const lines = useEditorStore((s) => s.lines);
  const clickLine = useEditorStore((s) => s.clickLine);

  const matches = useMemo(() => {
    if (!query) return [];
    const q = caseSensitive ? query : query.toLowerCase();
    return lines
      .map((l, i) => ({ line: l, idx: i }))
      .filter(({ line }) =>
        caseSensitive ? line.text.includes(q) : line.text.toLowerCase().includes(q),
      );
  }, [lines, query, caseSensitive]);

  const findNext = () => {
    if (!matches.length) return;
    const m = matches[cursor % matches.length];
    setCursor(cursor + 1);
    clickLine(m.line.id, { ctrl: false, shift: false, alt: false });
  };

  const replaceCurrent = () => {
    if (!matches.length) return;
    const m = matches[cursor % matches.length];
    const text = caseSensitive
      ? m.line.text.replace(query, replacement)
      : m.line.text.replace(new RegExp(escapeRegExp(query), 'i'), replacement);
    useEditorStore.getState().updateLines([m.line.id], { text }, '查找替换');
  };

  const replaceAll = () => {
    const st = useEditorStore.getState();
    let count = 0;
    for (const { line } of matches) {
      const text = caseSensitive
        ? line.text.split(query).join(replacement)
        : line.text.replace(new RegExp(escapeRegExp(query), 'gi'), replacement);
      if (text !== line.text) {
        st.updateLines([line.id], { text }, '全部替换');
        count++;
      }
    }
    st.toast('success', `已在 ${count} 行中替换`);
  };

  return (
    <DialogShell title="查找 / 替换 (Ctrl+F / Ctrl+H)">
      <div className="dialog-body">
        <div className="form-row">
          <label htmlFor="find-input">查找</label>
          <input id="find-input" type="text" data-autofocus value={query} onChange={(e) => { setQuery(e.target.value); setCursor(0); }} />
        </div>
        <div className="form-row">
          <label htmlFor="replace-input">替换为</label>
          <input id="replace-input" type="text" value={replacement} onChange={(e) => setReplacement(e.target.value)} />
        </div>
        <label className="hint">
          <input type="checkbox" checked={caseSensitive} onChange={(e) => setCaseSensitive(e.target.checked)} /> 区分大小写
        </label>
        <p className="hint">匹配 {matches.length} 行</p>
      </div>
      <div className="dialog-footer">
        <button className="btn" onClick={findNext} disabled={!matches.length}>
          查找下一个
        </button>
        <button className="btn" onClick={replaceCurrent} disabled={!matches.length || !replacement}>
          替换当前
        </button>
        <button className="btn" onClick={replaceAll} disabled={!matches.length}>
          全部替换
        </button>
        <button className="btn primary" onClick={closeDialog}>
          关闭
        </button>
      </div>
    </DialogShell>
  );
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function ShortcutsDialog() {
  const rows = allCommands()
    .filter((c) => c.keys?.length)
    .map((c) => ({
      label: c.label,
      keys: c.keys!,
      contexts: c.contexts.join(' / ') || '菜单',
    }));
  // 冲突检测：同一键位出现在上下文有交集的多个命令中
  const conflicts: string[] = [];
  for (let i = 0; i < rows.length; i++) {
    for (let j = i + 1; j < rows.length; j++) {
      const shared = rows[i].keys.filter((k) => rows[j].keys.includes(k));
      const ctxOverlap =
        rows[i].contexts.includes('global') ||
        rows[j].contexts.includes('global') ||
        rows[i].contexts.split(' / ').some((c) => rows[j].contexts.split(' / ').includes(c));
      if (shared.length && ctxOverlap) {
        conflicts.push(`「${shared.join('、')}」同时绑定到「${rows[i].label}」和「${rows[j].label}」`);
      }
    }
  }
  return (
    <DialogShell title="快捷键表与冲突检测" wide>
      <div className="dialog-body" style={{ maxHeight: 440 }}>
        {conflicts.length > 0 ? (
          <p className="hint warn">检测到 {conflicts.length} 处潜在冲突：{conflicts.join('；')}</p>
        ) : (
          <p className="hint">未检测到上下文冲突。文本输入中的复制/剪切/粘贴始终为原生文本行为。</p>
        )}
        <table className="shortcut-table">
          <thead>
            <tr>
              <th>命令</th>
              <th>键位</th>
              <th>上下文</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.label}>
                <td>{r.label}</td>
                <td>
                  {r.keys.map((k) => (
                    <kbd key={k} style={{ marginRight: 4 }}>
                      {k}
                    </kbd>
                  ))}
                </td>
                <td>{r.contexts}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <p className="hint">自定义键位映射将在后续版本提供（规划 6 节：可配置映射）。macOS 下 Ctrl 对应 Cmd。</p>
      </div>
    </DialogShell>
  );
}

export function ExportDialog() {
  const exportAss = useEditorStore((s) => s.exportAss);
  const meta = useEditorStore((s) => s.meta);
  const [text, setText] = useState('生成中…');
  useEffect(() => {
    void exportAss().then(setText);
  }, [exportAss]);
  const download = () => {
    const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${meta?.name ?? 'subtitle'}.ass`;
    a.click();
    URL.revokeObjectURL(url);
  };
  return (
    <DialogShell title="导出 ASS (Ctrl+Shift+S)" wide>
      <div className="dialog-body">
        <p className="hint">
          由当前文档状态重新生成，未知区段与原始 Script Info 一并带回（规划 5 节）。
          {isRemoteMode()
            ? '远程模式由 Rust 后端 GET /api/projects/{id}/export.ass 生成。'
            : 'mock 环境在浏览器内生成；远程模式由后端导出。'}
        </p>
        <textarea
          style={{ width: '100%', height: 320, fontFamily: 'monospace', fontSize: 11 }}
          readOnly
          value={text}
        />
      </div>
      <div className="dialog-footer">
        <button className="btn" onClick={() => void navigator.clipboard?.writeText(text)}>
          复制到剪贴板
        </button>
        <button className="btn primary" onClick={download}>
          下载 .ass
        </button>
      </div>
    </DialogShell>
  );
}

export function AboutDialog() {
  return (
    <DialogShell title="关于 subweb">
      <div className="dialog-body">
        <p>
          Aegisub 风格听译协作 Web 应用 —— React + TypeScript 前端，Rust/Axum 后端。
        </p>
        <p className="hint">
          {isRemoteMode()
            ? '当前连接真实 Rust 后端：SQLite/PostgreSQL/MySQL、FFmpeg HLS/频谱、WebSocket 协作。'
            : '当前为内置 mock 演示（localStorage + 模拟协作者）。设置 VITE_API_MODE=remote 或使用 Docker 镜像可连接真实后端。'}
        </p>
      </div>
    </DialogShell>
  );
}

/** 冲突横幅：同一行被本地与协作者同时修改时显示（规划 10 节） */
export function ConflictBanner() {
  const conflicts = useEditorStore((s) => s.conflicts);
  const resolve = useEditorStore((s) => s.resolveConflict);
  if (!conflicts.length) return null;
  return (
    <>
      {conflicts.map((c) => (
        <div className="conflict-banner" key={c.lineId} data-testid="conflict-banner">
          <strong>行冲突</strong>
          <span>服务端：</span>
          <span className="diff">{c.serverLine.text || '（空）'}</span>
          <span>本地草稿：</span>
          <span className="diff">{c.localText ?? c.localPatch.text ?? '（空）'}</span>
          <button className="btn primary" onClick={() => resolve(c.lineId, 'retry')}>
            基于新版本重试
          </button>
          <button className="btn" onClick={() => resolve(c.lineId, 'discard')}>
            放弃本地修改
          </button>
        </div>
      ))}
    </>
  );
}
