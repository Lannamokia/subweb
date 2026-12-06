/**
 * 主工具栏：图标顺序参照 Aegisub 截图；右侧为保存状态与在线成员。
 */
import { commandById, runCommand } from '../store/commands';
import { useEditorStore } from '../store/editorStore';
import { useUiStore } from '../store/uiStore';
import { Icon } from './Icon';
import { isRemoteMode } from '../services/service';

const BUTTONS: { cmd: string; icon: string; title: string }[] = [
  { cmd: 'project.new', icon: 'new', title: '新建项目' },
  { cmd: 'project.save', icon: 'save', title: '保存 (Ctrl+S)' },
  { cmd: 'project.export', icon: 'export', title: '导出 ASS (Ctrl+Shift+S)' },
  { cmd: 'edit.undo', icon: 'undo', title: '撤销 (Ctrl+Z)' },
  { cmd: 'edit.redo', icon: 'redo', title: '重做 (Ctrl+Y)' },
  { cmd: 'grid.copy', icon: 'copy', title: '复制行 (Ctrl+C)' },
  { cmd: 'grid.paste', icon: 'paste', title: '粘贴行 (Ctrl+V)' },
  { cmd: 'edit.find', icon: 'find', title: '查找 (Ctrl+F)' },
  { cmd: 'edit.replace', icon: 'replace', title: '查找替换 (Ctrl+H)' },
  { cmd: 'sub.insertAfter', icon: 'insertAfter', title: '在后面插入行 (Ctrl+Enter)' },
  { cmd: 'sub.insertBefore', icon: 'insertBefore', title: '在前面插入行' },
  { cmd: 'sub.duplicate', icon: 'duplicate', title: '复制行 (Ctrl+D)' },
  { cmd: 'sub.duplicateEmptyCN', icon: 'duplicateCN', title: '复制为中文样式空轴 (Ctrl+Alt+C)' },
  { cmd: 'sub.duplicateEmptyForeign', icon: 'duplicateForeign', title: '复制为外文样式空轴 (Ctrl+Alt+F)' },
  { cmd: 'sub.completePairsSelection', icon: 'completePairs', title: '补全选中行的配对空轴（自动中/外）' },
  { cmd: 'sub.split', icon: 'split', title: '分割行 (Ctrl+Shift+D)' },
  { cmd: 'sub.join', icon: 'join', title: '连接行 (Ctrl+J)' },
  { cmd: 'sub.delete', icon: 'delete', title: '删除行 (Delete)' },
];

const SAVE_TEXT: Record<string, string> = {
  saved: '已保存',
  dirty: '未保存更改',
  saving: '保存中…',
  error: '保存出错',
};

export function ToolBar() {
  const saveState = useEditorStore((s) => s.saveState);
  const presence = useEditorStore((s) => s.presence);
  const undoLen = useEditorStore((s) => s.undoStack.length);
  const redoLen = useEditorStore((s) => s.redoStack.length);
  const clipboard = useEditorStore((s) => s.clipboard);
  const selection = useEditorStore((s) => s.selection);

  const enabledFor = (cmdId: string): boolean => {
    const cmd = commandById(cmdId);
    if (!cmd) return false;
    if (cmdId === 'edit.undo') return undoLen > 0;
    if (cmdId === 'edit.redo') return redoLen > 0;
    if (cmdId === 'grid.paste') return !!clipboard?.lines.length;
    if (cmdId === 'sub.duplicateEmptyCN' || cmdId === 'sub.duplicateEmptyForeign')
      return selection.ids.length === 1;
    return cmd.enabled ? cmd.enabled() : true;
  };

  return (
    <div className="toolbar" role="toolbar">
      {BUTTONS.map((b, i) => (
        <span key={b.cmd} style={{ display: 'inline-flex', alignItems: 'center' }}>
          {(i === 3 || i === 5 || i === 9) && <span className="tool-sep" />}
          <button
            className="tool-btn"
            title={b.title}
            disabled={!enabledFor(b.cmd)}
            onClick={() => runCommand(b.cmd)}
          >
            <Icon name={b.icon} />
          </button>
        </span>
      ))}
      <div className="toolbar-right">
        <button
          className={`save-state ${saveState} save-state-btn`}
          data-testid="save-state"
          title="点击查看编辑历史（单步回溯）"
          onClick={() => useUiStore.getState().openDialog('history')}
        >
          {SAVE_TEXT[saveState]}
        </button>
        <button
          className="presence-list presence-btn"
          data-testid="presence-list"
          title={isRemoteMode() ? '在线成员（点击查看成员面板）' : '在线成员（mock 模拟，点击查看成员面板）'}
          onClick={() => useUiStore.getState().openDialog('members')}
        >
          {presence.map((p, index) => (
            <span
              key={`${p.id}-${index}`}
              className="presence-chip"
              style={{ background: p.color }}
              title={`${p.name}${p.isSelf ? '（我）' : ''}${p.editingLineId ? ' · 正在编辑' : ''}`}
            >
              {p.name.slice(0, 1)}
            </span>
          ))}
        </button>
      </div>
    </div>
  );
}
