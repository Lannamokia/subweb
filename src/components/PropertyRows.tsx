/**
 * 字幕属性行 + 时间/边距/格式行（对照截图右下区域）：
 * 行1：注释 / 样式 / 说话人（编辑）/ 特效
 * 行2：Layer / 开始 / 结束 / 时长 / Margin L·R·V / B I U S fn / 颜色 / 提交 /
 *      时间·帧切换 / 显示原始字幕
 * 时间输入支持 Aegisub 格式，非法或 End<Start 拒绝提交并标红。
 */
import { useEffect, useState } from 'react';
import { useEditorStore } from '../store/editorStore';
import { formatAssTime, frameToMs, msToFrame, parseAssTime, validateLineTimes } from '../utils/time';
import { getEditBoxApi } from './editBoxApi';

function useActiveLine() {
  return useEditorStore((s) => s.lines.find((l) => l.id === s.selection.activeId) ?? null);
}

export function PropertyRows() {
  const line = useActiveLine();
  const styles = useEditorStore((s) => s.styles);
  const speakers = useEditorStore((s) => s.speakers);
  const updateLines = useEditorStore((s) => s.updateLines);
  const flushPendingEdit = useEditorStore((s) => s.flushPendingEdit);
  const prefs = useEditorStore((s) => s.prefs);
  const setPrefs = useEditorStore((s) => s.setPrefs);
  const fps = useEditorStore((s) => s.media?.fps ?? 23.976);
  const selectedIds = useEditorStore((s) => s.selection.ids);
  const selCount = selectedIds.length;
  const disabled = !line;

  const patch = (p: Parameters<typeof updateLines>[1], summary: string) => {
    const targetIds = selCount > 1 ? selectedIds : line ? [line.id] : [];
    if (targetIds.length) updateLines(targetIds, p, summary);
  };

  return (
    <>
      <div className="prop-row">
        <label>
          <input
            type="checkbox"
            disabled={disabled}
            checked={line?.comment ?? false}
            onChange={(e) => patch({ comment: e.target.checked }, '切换注释')}
          />
          注释(C)
        </label>
        <select
          aria-label="样式"
          disabled={disabled}
          value={line?.style ?? ''}
          onChange={(e) => patch({ style: e.target.value }, '修改样式')}
          style={{ width: 130 }}
        >
          {styles.map((s) => (
            <option key={s.name} value={s.name}>
              {s.name}
            </option>
          ))}
        </select>
        <label>编辑</label>
        <input
          type="text"
          aria-label="说话人"
          list="speaker-prop-list"
          style={{ width: 110 }}
          disabled={disabled}
          value={line?.actor ?? ''}
          placeholder="说话人"
          onChange={(e) => patch({ actor: e.target.value }, '修改说话人')}
        />
        <datalist id="speaker-prop-list">
          {speakers.map((s) => (
            <option key={s.id} value={s.name} />
          ))}
        </datalist>
        <label>特效</label>
        <input
          type="text"
          aria-label="特效"
          className="grow"
          disabled={disabled}
          value={line?.effect ?? ''}
          onChange={(e) => patch({ effect: e.target.value }, '修改特效')}
        />
        {selCount > 1 && <span className="ctl-label">（{selCount} 行选中）</span>}
      </div>
      <div className="prop-row">
        <input
          type="number"
          className="num-input"
          title="Layer"
          disabled={disabled}
          value={line?.layer ?? 0}
          onChange={(e) => patch({ layer: Number(e.target.value) }, '修改 Layer')}
        />
        <TimeField
          label="开始"
          ms={line?.startMs ?? 0}
          disabled={disabled}
          timeMode={prefs.timeMode}
          fps={fps}
          onCommit={(ms) => line && useEditorStore.getState().setLineTimes(line.id, ms, line.endMs)}
          validate={(ms) =>
            line ? validateLineTimes(ms, line.endMs) : { ok: false as const }
          }
        />
        <TimeField
          label="结束"
          ms={line?.endMs ?? 0}
          disabled={disabled}
          timeMode={prefs.timeMode}
          fps={fps}
          onCommit={(ms) => line && useEditorStore.getState().setLineTimes(line.id, line.startMs, ms)}
          validate={(ms) =>
            line ? validateLineTimes(line.startMs, ms) : { ok: false as const }
          }
        />
        <TimeField
          label="时长"
          ms={line ? line.endMs - line.startMs : 0}
          disabled={disabled}
          timeMode={prefs.timeMode}
          fps={fps}
          onCommit={(dur) =>
            line && useEditorStore.getState().setLineTimes(line.id, line.startMs, line.startMs + dur)
          }
          validate={(dur) =>
            line ? validateLineTimes(line.startMs, line.startMs + dur) : { ok: false as const }
          }
        />
        {[0, 1, 2].map((i) => (
          <input
            key={i}
            type="number"
            className="num-input"
            title={['左边距', '右边距', '垂直边距'][i]}
            disabled={disabled}
            value={line ? [line.marginL, line.marginR, line.marginV][i] : 0}
            onChange={(e) => {
              const key = (['marginL', 'marginR', 'marginV'] as const)[i];
              const n = Number(e.target.value);
              patch(
                key === 'marginL' ? { marginL: n } : key === 'marginR' ? { marginR: n } : { marginV: n },
                '修改边距',
              );
            }}
          />
        ))}
        <button className="fmt-btn" title="粗体 {\b1}" disabled={disabled} onClick={() => getEditBoxApi()?.wrapSelection('{\\b1}', '{\\b0}')}>
          <b>B</b>
        </button>
        <button className="fmt-btn" title="斜体 {\i1}" disabled={disabled} onClick={() => getEditBoxApi()?.wrapSelection('{\\i1}', '{\\i0}')}>
          <i>I</i>
        </button>
        <button className="fmt-btn" title="下划线 {\u1}" disabled={disabled} onClick={() => getEditBoxApi()?.wrapSelection('{\\u1}', '{\\u0}')}>
          <u>U</u>
        </button>
        <button className="fmt-btn" title="删除线 {\s1}" disabled={disabled} onClick={() => getEditBoxApi()?.wrapSelection('{\\s1}', '{\\s0}')}>
          <s>S</s>
        </button>
        <button className="fmt-btn" title="字体 fn" disabled={disabled} onClick={() => getEditBoxApi()?.wrapSelection('{\\fn}', '{}')}>
          <i>fn</i>
        </button>
        <input
          type="color"
          title="主颜色（写入 {\c&H…&}）"
          disabled={disabled}
          style={{ width: 26, height: 22, padding: 0, border: '1px solid #b5b5b5' }}
          onChange={(e) => {
            const hex = e.target.value.slice(1);
            const [r, g, b] = [hex.slice(0, 2), hex.slice(2, 4), hex.slice(4, 6)];
            getEditBoxApi()?.insertAtCursor(`{\\c&H${b}${g}${r}&}`);
          }}
        />
        <button
          className="ctl-btn"
          title="提交 (G)"
          disabled={disabled}
          onClick={() => {
            flushPendingEdit();
            useEditorStore.getState().toast('success', '已提交');
          }}
        >
          ✓
        </button>
        <label className="ctl-label" title="时间/帧显示切换">
          <input
            type="radio"
            name="timemode"
            checked={prefs.timeMode === 'time'}
            onChange={() => setPrefs({ timeMode: 'time' })}
          />
          时间(I)
        </label>
        <label className="ctl-label">
          <input
            type="radio"
            name="timemode"
            checked={prefs.timeMode === 'frame'}
            onChange={() => setPrefs({ timeMode: 'frame' })}
          />
          帧(R)
        </label>
        <label className="ctl-label">
          <input
            type="checkbox"
            checked={prefs.showOriginal}
            onChange={(e) => setPrefs({ showOriginal: e.target.checked })}
          />
          显示原始字幕
        </label>
      </div>
    </>
  );
}

function TimeField({
  label,
  ms,
  disabled,
  timeMode,
  fps,
  onCommit,
  validate,
}: {
  label: string;
  ms: number;
  disabled: boolean;
  timeMode: 'time' | 'frame';
  fps: number;
  onCommit: (ms: number) => void;
  validate: (ms: number) => { ok: boolean; message?: string };
}) {
  const display = timeMode === 'frame' ? String(msToFrame(ms, fps)) : formatAssTime(ms);
  const [value, setValue] = useState(display);
  const [invalid, setInvalid] = useState(false);

  useEffect(() => {
    setValue(display);
    setInvalid(false);
  }, [display]);

  const parse = (v: string): number | null => {
    if (timeMode === 'frame') {
      const f = Number(v);
      return Number.isFinite(f) && f >= 0 ? frameToMs(f, fps) : null;
    }
    return parseAssTime(v);
  };

  return (
    <>
      <label>{label}</label>
      <input
        type="text"
        className={`time-input ${invalid ? 'invalid' : ''}`}
        disabled={disabled}
        value={value}
        title={timeMode === 'frame' ? '帧号' : 'H:MM:SS.cc'}
        onChange={(e) => {
          setValue(e.target.value);
          const ms2 = parse(e.target.value);
          setInvalid(ms2 === null || !validate(ms2).ok);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
          if (e.key === 'Escape') {
            setValue(display);
            setInvalid(false);
          }
        }}
        onBlur={() => {
          const ms2 = parse(value);
          if (ms2 === null || !validate(ms2).ok) {
            setValue(display); // 拒绝提交并还原
            setInvalid(false);
            return;
          }
          onCommit(ms2);
        }}
      />
    </>
  );
}
