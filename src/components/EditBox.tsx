/**
 * 大文本编辑框：
 * - 编辑活动行文本；多选时明确提示并应用到所有选中行；
 * - 500ms 防抖保存；Enter 由快捷键分发器按 “Subtitle Edit Box” 上下文处理
 *   （提交并下一行，最后一行时创建）；Shift+Enter 保持原生换行；
 * - 显示原文（只读）；协作者编辑软锁提示。
 */
import { useEffect, useRef } from 'react';
import { useEditorStore } from '../store/editorStore';
import { registerEditBoxApi } from './editBoxApi';

export function EditBox() {
  const selection = useEditorStore((s) => s.selection);
  const lines = useEditorStore((s) => s.lines);
  const presence = useEditorStore((s) => s.presence);
  const setDraftText = useEditorStore((s) => s.setDraftText);
  const showOriginal = useEditorStore((s) => s.prefs.showOriginal);
  const originalCache = useEditorStore((s) => s.originalCache);
  const ref = useRef<HTMLTextAreaElement>(null);

  const active = lines.find((l) => l.id === selection.activeId) ?? null;
  const targetIds = selection.ids.length > 1 ? selection.ids : active ? [active.id] : [];
  const multi = selection.ids.length > 1;

  useEffect(() => {
    registerEditBoxApi({
      wrapSelection(open, close) {
        const el = ref.current;
        if (!el) return;
        const { selectionStart: a, selectionEnd: b, value } = el;
        const next = value.slice(0, a) + open + value.slice(a, b) + close + value.slice(b);
        setDraftText(targetIds, next);
        requestAnimationFrame(() => {
          el.focus();
          el.setSelectionRange(a + open.length, b + open.length);
        });
      },
      insertAtCursor(text) {
        const el = ref.current;
        if (!el) return;
        const { selectionStart: a, selectionEnd: b, value } = el;
        const next = value.slice(0, a) + text + value.slice(b);
        setDraftText(targetIds, next);
        requestAnimationFrame(() => {
          el.focus();
          el.setSelectionRange(a + text.length, a + text.length);
        });
      },
      focus() {
        ref.current?.focus();
      },
    });
    return () => registerEditBoxApi(null);
  });

  const peerEditing = presence.find(
    (p) => !p.isSelf && p.editingLineId && targetIds.includes(p.editingLineId),
  );

  return (
    <div className="edit-box-wrap" data-focus-context="editbox">
      {multi && (
        <div className="multi-edit-hint" data-testid="multi-edit-hint">
          正在编辑 {selection.ids.length} 个选中行：输入内容将应用到所有选中行
        </div>
      )}
      {peerEditing && (
        <div className="editing-by">⚠ {peerEditing.name} 正在编辑此行（软锁提示，注意冲突）</div>
      )}
      <textarea
        ref={ref}
        className="edit-box"
        data-testid="edit-box"
        placeholder={active ? '' : '选择一行开始编辑'}
        disabled={!active}
        value={active?.text ?? ''}
        onChange={(e) => setDraftText(targetIds, e.target.value)}
      />
      {showOriginal && active && (
        <div className="hint" style={{ marginTop: 2 }}>
          原文：{originalCache.get(active.id) ?? (active.text || '（空）')}
        </div>
      )}
    </div>
  );
}
