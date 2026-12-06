/**
 * 横向说话人标签条（规划 7 节）：
 * - 点击标签应用到活动行/全部选中行；
 * - 拖拽标签到字幕表格行（拖到多选中的行则应用到整个选择）；
 * - 新建、改色、重命名、合并、删除（清空相关行）；
 * - 键盘替代：Tab 聚焦标签后按 Enter 应用。
 */
import { useMemo, useState } from 'react';
import { useEditorStore } from '../store/editorStore';
import { SPEAKER_COLORS } from '../services/sampleAss';

export const SPEAKER_DRAG_MIME = 'application/x-subweb-speaker';

export function SpeakerStrip() {
  const speakers = useEditorStore((s) => s.speakers);
  const selection = useEditorStore((s) => s.selection);
  const visible = useEditorStore((s) => s.prefs.speakerStripVisible);
  const applySpeaker = useEditorStore((s) => s.applySpeaker);
  const addSpeaker = useEditorStore((s) => s.addSpeaker);
  const [manageOpen, setManageOpen] = useState(false);
  const [filter, setFilter] = useState('');
  const [newName, setNewName] = useState('');
  const [newColor, setNewColor] = useState(SPEAKER_COLORS[0]);

  const sorted = useMemo(() => {
    const list = [...speakers].sort((a, b) => b.lineCount - a.lineCount || a.order - b.order);
    return filter ? list.filter((s) => s.name.includes(filter)) : list;
  }, [speakers, filter]);

  if (!visible) return null;

  const selCount = selection.ids.length;

  return (
    <div className="speaker-strip" data-testid="speaker-strip">
      <span className="strip-label">说话人</span>
      {sorted.map((sp) => (
        <button
          key={sp.id}
          className="speaker-tag"
          draggable
          title={`点击应用到${selCount > 1 ? ` ${selCount} 个选中行` : '活动行'}；可拖拽到表格行`}
          onClick={() => applySpeaker(sp.name)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') applySpeaker(sp.name);
          }}
          onDragStart={(e) => {
            e.dataTransfer.setData(SPEAKER_DRAG_MIME, sp.name);
            e.dataTransfer.effectAllowed = 'copy';
          }}
        >
          <span className="dot" style={{ background: sp.color }} />
          {sp.name}
          <span className="count">{sp.lineCount}</span>
        </button>
      ))}
      <input
        className="strip-btn"
        style={{ width: 90, cursor: 'text' }}
        placeholder="筛选…"
        value={filter}
        onChange={(e) => setFilter(e.target.value)}
      />
      <button className="strip-btn" onClick={() => setManageOpen(true)}>
        管理说话人…
      </button>
      {manageOpen && (
        <div className="dialog-backdrop" onClick={() => setManageOpen(false)}>
          <div className="dialog" style={{ minWidth: 560 }} onClick={(e) => e.stopPropagation()}>
            <div className="dialog-title">
              <span>管理说话人</span>
              <button onClick={() => setManageOpen(false)}>✕</button>
            </div>
            <div className="dialog-body">
              <div className="form-row">
                <label>新建说话人</label>
                <input
                  type="text"
                  value={newName}
                  placeholder="名称（不能含逗号/换行）"
                  onChange={(e) => setNewName(e.target.value)}
                />
                <input
                  type="color"
                  value={newColor}
                  onChange={(e) => setNewColor(e.target.value)}
                  title="标签颜色（不写入 ASS）"
                />
                <button
                  className="btn primary"
                  disabled={!newName.trim()}
                  onClick={() => {
                    if (addSpeaker(newName, newColor)) setNewName('');
                  }}
                >
                  新建
                </button>
              </div>
              <table className="preview-table">
                <thead>
                  <tr>
                    <th>颜色</th>
                    <th>名称</th>
                    <th>行数</th>
                    <th>操作</th>
                  </tr>
                </thead>
                <tbody>
                  {speakers.map((sp) => (
                    <SpeakerRow key={sp.id} id={sp.id} />
                  ))}
                </tbody>
              </table>
              <p className="hint">
                重命名会在一个事务中更新所有引用行并广播；合并把多个说话人的行改到目标说话人；删除前请选择“清空相关行”。
                标签颜色仅为 Web 元数据，导出 ASS 时只写回 Actor 文本。
              </p>
            </div>
            <div className="dialog-footer">
              <button className="btn" onClick={() => setManageOpen(false)}>
                关闭
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function SpeakerRow({ id }: { id: string }) {
  const sp = useEditorStore((s) => s.speakers.find((x) => x.id === id));
  const speakers = useEditorStore((s) => s.speakers);
  const renameSpeaker = useEditorStore((s) => s.renameSpeaker);
  const setSpeakerColor = useEditorStore((s) => s.setSpeakerColor);
  const mergeSpeakers = useEditorStore((s) => s.mergeSpeakers);
  const deleteSpeaker = useEditorStore((s) => s.deleteSpeaker);
  const [name, setName] = useState(sp?.name ?? '');
  const [mergeInto, setMergeInto] = useState('');
  if (!sp) return null;
  return (
    <tr>
      <td>
        <input
          type="color"
          value={sp.color}
          onChange={(e) => setSpeakerColor(sp.id, e.target.value)}
        />
      </td>
      <td>
        <input
          type="text"
          value={name}
          style={{ width: 120, border: '1px solid #ccc', padding: '2px 4px' }}
          onChange={(e) => setName(e.target.value)}
          onBlur={() => name !== sp.name && renameSpeaker(sp.id, name)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') renameSpeaker(sp.id, name);
          }}
        />
      </td>
      <td>{sp.lineCount}</td>
      <td style={{ whiteSpace: 'nowrap' }}>
        <select value={mergeInto} onChange={(e) => setMergeInto(e.target.value)}>
          <option value="">合并到…</option>
          {speakers
            .filter((x) => x.id !== sp.id)
            .map((x) => (
              <option key={x.id} value={x.id}>
                {x.name}
              </option>
            ))}
        </select>
        <button
          className="btn"
          disabled={!mergeInto}
          onClick={() => {
            mergeSpeakers([sp.id], mergeInto);
            setMergeInto('');
          }}
        >
          合并
        </button>{' '}
        <button
          className="btn danger"
          onClick={() => {
            if (window.confirm(`删除「${sp.name}」并清空 ${sp.lineCount} 行的 Actor？`)) {
              deleteSpeaker(sp.id, 'clear');
            }
          }}
        >
          删除
        </button>
      </td>
    </tr>
  );
}
