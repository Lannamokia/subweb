/**
 * 底部虚拟化字幕表格。
 * 列：# / 开始时间 / 结束时间 / 字/秒 / 样式 / 说话人 / 文本（规划 6 节）。
 * 支持：单击/Ctrl/Shift/Alt 选择、双击行内编辑、右键菜单、说话人拖拽投放、
 * 协作者编辑标记、冲突标记、活动行滚动跟随。
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useEditorStore } from '../store/editorStore';
import { runCommand } from '../store/commands';
import { clickLineAndSeek } from '../media/lineNavigation';
import { formatAssTime, parseAssTime, validateLineTimes } from '../utils/time';
import { SPEAKER_DRAG_MIME } from './SpeakerStrip';
import type { SubtitleLine } from '../types';

const ROW_H = 22;

interface MenuState {
  x: number;
  y: number;
  lineId: string;
}

type InlineEdit =
  | { lineId: string; field: 'text' | 'actor' | 'start' | 'end' }
  | null;

export function SubtitleGrid() {
  const lines = useEditorStore((s) => s.lines);
  const selection = useEditorStore((s) => s.selection);
  const playingLineKey = useEditorStore((s) =>
    s.playing
      ? s.lines
          .filter((line) => !line.comment && s.videoTimeMs >= line.startMs && s.videoTimeMs < line.endMs)
          .map((line) => line.id)
          .join('|')
      : '',
  );
  const speakers = useEditorStore((s) => s.speakers);
  const meta = useEditorStore((s) => s.meta);
  const presence = useEditorStore((s) => s.presence);
  const conflicts = useEditorStore((s) => s.conflicts);
  const setPrefs = useEditorStore((s) => s.setPrefs);
  const gridHeight = useEditorStore((s) => s.prefs.gridHeightPx);

  const bodyRef = useRef<HTMLDivElement>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewH, setViewH] = useState(200);
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [inline, setInline] = useState<InlineEdit>(null);
  const [dropLineId, setDropLineId] = useState<string | null>(null);

  const speakerColor = useMemo(() => {
    const m = new Map<string, string>();
    for (const s of speakers) m.set(s.name, s.color);
    return m;
  }, [speakers]);

  const editingBy = useMemo(() => {
    const m = new Map<string, string>();
    for (const p of presence) {
      if (!p.isSelf && p.editingLineId) m.set(p.editingLineId, p.name);
    }
    return m;
  }, [presence]);

  const conflictIds = useMemo(() => new Set(conflicts.map((c) => c.lineId)), [conflicts]);
  const playingLineIds = useMemo(
    () => new Set(playingLineKey ? playingLineKey.split('|') : []),
    [playingLineKey],
  );
  const timingPairIds = useMemo(() => {
    const active = lines.find((line) => line.id === selection.activeId);
    if (!active || !meta) return new Set<string>();
    const preferredStyle =
      active.style === meta.chineseStyle
        ? meta.foreignStyle
        : active.style === meta.foreignStyle
          ? meta.chineseStyle
          : null;
    if (!preferredStyle) return new Set<string>();
    const sameTiming = lines.filter(
      (line) =>
        line.id !== active.id && line.startMs === active.startMs && line.endMs === active.endMs,
    );
    const preferred = sameTiming.filter((line) => line.style === preferredStyle);
    return new Set((preferred.length > 0 ? preferred : sameTiming).map((line) => line.id));
  }, [lines, meta, selection.activeId]);

  useEffect(() => {
    const el = bodyRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setViewH(el.clientHeight));
    ro.observe(el);
    setViewH(el.clientHeight);
    return () => ro.disconnect();
  }, []);

  // 活动行滚动跟随
  useEffect(() => {
    const el = bodyRef.current;
    if (!el || !selection.activeId) return;
    const idx = lines.findIndex((l) => l.id === selection.activeId);
    if (idx < 0) return;
    const top = idx * ROW_H;
    if (top < el.scrollTop || top + ROW_H > el.scrollTop + el.clientHeight) {
      el.scrollTop = Math.max(0, top - el.clientHeight / 2);
    }
  }, [selection.activeId, lines]);

  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setMenu(null);
      }
    };
    window.addEventListener('mousedown', close);
    window.addEventListener('blur', close);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('mousedown', close);
      window.removeEventListener('blur', close);
      window.removeEventListener('keydown', onKey);
    };
  }, [menu]);

  const start = Math.max(0, Math.floor(scrollTop / ROW_H) - 5);
  const end = Math.min(lines.length, Math.ceil((scrollTop + viewH) / ROW_H) + 5);
  const visible = lines.slice(start, end);

  const onDropToLine = useCallback(
    (lineId: string, speakerName: string) => {
      const st = useEditorStore.getState();
      // 拖到多选中的任意一行 → 应用到整个选择，否则只应用目标行（规划 7 节）
      const targets = st.selection.ids.includes(lineId) ? st.selection.ids : [lineId];
      st.applySpeaker(speakerName, targets);
    },
    [],
  );

  return (
    <div
      className="grid-wrap"
      style={{ height: gridHeight }}
      data-focus-context="grid"
      data-testid="subtitle-grid"
      tabIndex={0}
    >
      <div className="grid-header">
        <div>#</div>
        <div>开始时间</div>
        <div>结束时间</div>
        <div>字/秒</div>
        <div>样式</div>
        <div>说话人</div>
        <div>文本</div>
      </div>
      <div
        className="grid-body"
        ref={bodyRef}
        onScroll={(e) => setScrollTop((e.target as HTMLDivElement).scrollTop)}
      >
        <div style={{ height: lines.length * ROW_H, position: 'relative' }}>
          {visible.map((line, i) => {
            const idx = start + i;
            const isActive = line.id === selection.activeId;
            const isSelected = selection.ids.includes(line.id);
            const cps =
              line.endMs > line.startMs
                ? (line.text.replace(/\{[^}]*\}/g, '').length / ((line.endMs - line.startMs) / 1000)).toFixed(1)
                : '0';
            return (
              <div
                key={line.id}
                className={[
                  'grid-row',
                  isActive ? 'active' : '',
                  isSelected ? 'selected' : '',
                  timingPairIds.has(line.id) ? 'timing-pair' : '',
                  playingLineIds.has(line.id) ? 'playing-line' : '',
                  line.comment ? 'comment-row' : '',
                  dropLineId === line.id ? 'drop-target' : '',
                ].join(' ')}
                style={{ top: idx * ROW_H }}
                data-line-id={line.id}
                data-testid={`grid-row-${idx}`}
                onMouseDown={(e) => {
                  if (e.button !== 0) return;
                  if ((e.target as HTMLElement).tagName === 'INPUT') return;
                  clickLineAndSeek(line.id, {
                    ctrl: e.ctrlKey || e.metaKey,
                    shift: e.shiftKey,
                    alt: e.altKey,
                  });
                }}
                onContextMenu={(e) => {
                  e.preventDefault();
                  const current = useEditorStore.getState().selection;
                  if (!current.ids.includes(line.id)) {
                    clickLineAndSeek(line.id, { ctrl: false, shift: false, alt: false });
                  }
                  setMenu({ x: e.clientX, y: e.clientY, lineId: line.id });
                }}
                onDragOver={(e) => {
                  if (e.dataTransfer.types.includes(SPEAKER_DRAG_MIME)) {
                    e.preventDefault();
                    e.dataTransfer.dropEffect = 'copy';
                    setDropLineId(line.id);
                  }
                }}
                onDragLeave={() => setDropLineId((d) => (d === line.id ? null : d))}
                onDrop={(e) => {
                  e.preventDefault();
                  setDropLineId(null);
                  const name = e.dataTransfer.getData(SPEAKER_DRAG_MIME);
                  if (name) onDropToLine(line.id, name);
                }}
              >
                <div className="row-num">{idx + 1}</div>
                <TimeCell
                  line={line}
                  field="start"
                  editing={inline?.lineId === line.id && inline.field === 'start'}
                  onDoubleClick={() => setInline({ lineId: line.id, field: 'start' })}
                  onDone={() => setInline(null)}
                />
                <TimeCell
                  line={line}
                  field="end"
                  editing={inline?.lineId === line.id && inline.field === 'end'}
                  onDoubleClick={() => setInline({ lineId: line.id, field: 'end' })}
                  onDone={() => setInline(null)}
                />
                <div className="mono">{cps}</div>
                <div>{line.style}</div>
                <ActorCell
                  line={line}
                  color={speakerColor.get(line.actor)}
                  editing={inline?.lineId === line.id && inline.field === 'actor'}
                  onDoubleClick={() => setInline({ lineId: line.id, field: 'actor' })}
                  onDone={() => setInline(null)}
                />
                <div
                  onDoubleClick={() => setInline({ lineId: line.id, field: 'text' })}
                  title={line.text}
                >
                  {inline?.lineId === line.id && inline.field === 'text' ? (
                    <InlineInput
                      initial={line.text}
                      onCommit={(v) => {
                        useEditorStore.getState().updateLines([line.id], { text: v }, '行内编辑文本');
                        setInline(null);
                      }}
                      onCancel={() => setInline(null)}
                    />
                  ) : (
                    <>
                      {line.text || ' '}
                      {editingBy.has(line.id) && (
                        <span className="peer-editing">{editingBy.get(line.id)}编辑中</span>
                      )}
                      {conflictIds.has(line.id) && <span className="conflict-mark">⚠冲突</span>}
                    </>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </div>
      <div
        className="status-bar"
        style={{ borderTop: '1px solid #ddd' }}
        data-focus-context="global"
      >
        <span>共 {lines.length} 行，选中 {selection.ids.length} 行</span>
        <span className="spacer" />
        <button className="ctl-btn" onClick={() => setPrefs({ gridHeightPx: Math.min(500, gridHeight + 40) })}>
          ▲ 加高
        </button>
        <button className="ctl-btn" onClick={() => setPrefs({ gridHeightPx: Math.max(80, gridHeight - 40) })}>
          ▼ 降低
        </button>
      </div>
      {menu && <GridContextMenu menu={menu} onClose={() => setMenu(null)} />}
    </div>
  );
}

function InlineInput({
  initial,
  onCommit,
  onCancel,
}: {
  initial: string;
  onCommit: (v: string) => void;
  onCancel: () => void;
}) {
  const [v, setV] = useState(initial);
  return (
    <input
      className="grid-inline-input"
      autoFocus
      value={v}
      onChange={(e) => setV(e.target.value)}
      onMouseDown={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        if (e.key === 'Enter') onCommit(v);
        if (e.key === 'Escape') onCancel();
      }}
      onBlur={() => onCommit(v)}
    />
  );
}

function TimeCell({
  line,
  field,
  editing,
  onDoubleClick,
  onDone,
}: {
  line: SubtitleLine;
  field: 'start' | 'end';
  editing: boolean;
  onDoubleClick: () => void;
  onDone: () => void;
}) {
  const ms = field === 'start' ? line.startMs : line.endMs;
  if (!editing) {
    return (
      <div className="mono" onDoubleClick={onDoubleClick}>
        {formatAssTime(ms)}
      </div>
    );
  }
  return (
    <div>
      <TimeInput
        initial={formatAssTime(ms)}
        validate={(v) => {
          const parsed = parseAssTime(v);
          if (parsed === null) return '时间格式非法';
          const startMs = field === 'start' ? parsed : line.startMs;
          const endMs = field === 'end' ? parsed : line.endMs;
          return validateLineTimes(startMs, endMs).ok ? null : '结束必须大于开始';
        }}
        onCommit={(v) => {
          const parsed = parseAssTime(v)!;
          const startMs = field === 'start' ? parsed : line.startMs;
          const endMs = field === 'end' ? parsed : line.endMs;
          useEditorStore.getState().setLineTimes(line.id, startMs, endMs);
          onDone();
        }}
        onCancel={onDone}
      />
    </div>
  );
}

function TimeInput({
  initial,
  validate,
  onCommit,
  onCancel,
}: {
  initial: string;
  validate: (v: string) => string | null;
  onCommit: (v: string) => void;
  onCancel: () => void;
}) {
  const [v, setV] = useState(initial);
  const [err, setErr] = useState<string | null>(null);
  return (
    <input
      className={`grid-inline-input ${err ? 'invalid' : ''}`}
      autoFocus
      value={v}
      title={err ?? undefined}
      onChange={(e) => {
        setV(e.target.value);
        setErr(validate(e.target.value));
      }}
      onMouseDown={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        if (e.key === 'Enter' && !err) onCommit(v);
        if (e.key === 'Escape') onCancel();
      }}
      onBlur={() => {
        if (!err) onCommit(v);
        else onCancel();
      }}
    />
  );
}

function ActorCell({
  line,
  color,
  editing,
  onDoubleClick,
  onDone,
}: {
  line: SubtitleLine;
  color?: string;
  editing: boolean;
  onDoubleClick: () => void;
  onDone: () => void;
}) {
  const speakers = useEditorStore((s) => s.speakers);
  if (!editing) {
    return (
      <div className="actor-cell" onDoubleClick={onDoubleClick}>
        {color && <span className="actor-dot" style={{ background: color }} />}
        {line.actor || ' '}
      </div>
    );
  }
  return (
    <div>
      <input
        className="grid-inline-input"
        autoFocus
        defaultValue={line.actor}
        list="speaker-datalist"
        onMouseDown={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            useEditorStore
              .getState()
              .updateLines([line.id], { actor: (e.target as HTMLInputElement).value.trim() }, '行内修改说话人');
            onDone();
          }
          if (e.key === 'Escape') onDone();
        }}
        onBlur={(e) => {
          const v = e.target.value.trim();
          if (v !== line.actor) {
            useEditorStore.getState().updateLines([line.id], { actor: v }, '行内修改说话人');
          }
          onDone();
        }}
      />
      <datalist id="speaker-datalist">
        {speakers.map((s) => (
          <option key={s.id} value={s.name} />
        ))}
      </datalist>
    </div>
  );
}

function GridContextMenu({ menu, onClose }: { menu: MenuState; onClose: () => void }) {
  const s = useEditorStore.getState();
  const selCount = s.selection.ids.length;
  const menuRef = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState<{
    left: number;
    top: number;
    maxHeight: number;
    maxWidth: number;
  } | null>(null);

  useLayoutEffect(() => {
    const updatePosition = () => {
      const el = menuRef.current;
      if (!el) return;
      const margin = 8;
      const viewportWidth = window.innerWidth;
      const viewportHeight = window.innerHeight;
      const maxWidth = Math.max(0, viewportWidth - margin * 2);
      const maxHeight = Math.max(0, viewportHeight - margin * 2);
      const width = Math.min(el.offsetWidth, maxWidth);
      const height = Math.min(el.offsetHeight, maxHeight);
      const spaceAbove = Math.max(0, menu.y - margin);
      const spaceBelow = Math.max(0, viewportHeight - menu.y - margin);
      const opensUp = height > spaceBelow && spaceAbove > spaceBelow;
      const availableHeight = opensUp ? spaceAbove : spaceBelow;
      const top = opensUp
        ? Math.max(margin, menu.y - Math.min(height, availableHeight))
        : Math.min(menu.y, Math.max(margin, viewportHeight - margin - Math.min(height, availableHeight)));
      const left = Math.max(margin, Math.min(menu.x, viewportWidth - width - margin));
      setPosition({
        left,
        top,
        maxHeight: Math.min(maxHeight, availableHeight),
        maxWidth,
      });
    };
    updatePosition();
    window.addEventListener('resize', updatePosition);
    return () => window.removeEventListener('resize', updatePosition);
  }, [menu.x, menu.y]);

  const item = (
    label: string,
    cmd: string | null,
    action?: () => void,
    disabled = false,
    key?: string,
  ) => (
    <button
      className="dd-item"
      disabled={disabled}
      onClick={() => {
        onClose();
        if (cmd) runCommand(cmd);
        else action?.();
      }}
    >
      <span>{label}</span>
      {key && <span className="dd-key">{key}</span>}
    </button>
  );
  return (
    <div
      className="context-menu"
      data-testid="context-menu"
      data-hotkey-scope="menu"
      ref={menuRef}
      style={{
        left: position?.left ?? menu.x,
        top: position?.top ?? menu.y,
        maxHeight: position?.maxHeight,
        maxWidth: position?.maxWidth,
        visibility: position ? 'visible' : 'hidden',
      }}
      onMouseDown={(e) => e.stopPropagation()}
    >
      {item('在前面插入行', 'sub.insertBefore')}
      {item('在后面插入行', 'sub.insertAfter', undefined, false, 'Ctrl+Enter')}
      <div className="dd-sep" />
      {item('复制行', 'grid.copy', undefined, selCount === 0, 'Ctrl+C')}
      {item('剪切行', 'grid.cut', undefined, selCount === 0, 'Ctrl+X')}
      {item('粘贴行', 'grid.paste', undefined, !s.clipboard?.lines.length, 'Ctrl+V')}
      {item('复制行（完整）', 'sub.duplicate', undefined, selCount === 0, 'Ctrl+D')}
      <div className="dd-sep" />
      {item('复制为中文样式空轴', 'sub.duplicateEmptyCN', undefined, selCount !== 1, 'Ctrl+Alt+C')}
      {item('复制为外文样式空轴', 'sub.duplicateEmptyForeign', undefined, selCount !== 1, 'Ctrl+Alt+F')}
      {item(
        '补全选中行的配对空轴（自动中/外）',
        'sub.completePairsSelection',
        undefined,
        selCount === 0,
      )}
      {item(
        '补全整个项目的配对空轴（自动中/外）',
        'sub.completePairsProject',
        undefined,
        s.lines.length === 0,
      )}
      <div className="dd-sep" />
      {item('分割行', 'sub.split', undefined, selCount !== 1, 'Ctrl+Shift+D')}
      {item('连接行', 'sub.join', undefined, selCount < 2, 'Ctrl+J')}
      {item(
        '连续时间（结束=下一行开始）',
        null,
        () => {
          const st = useEditorStore.getState();
          const idxs = st.selection.ids
            .map((id) => st.lines.findIndex((l) => l.id === id))
            .sort((a, b) => a - b);
          for (let i = 0; i < idxs.length - 1; i++) {
            const cur = st.lines[idxs[i]];
            const next = st.lines[idxs[i] + 1];
            if (next && cur.endMs !== next.startMs && next.startMs > cur.startMs) {
              st.updateLines([cur.id], { endMs: next.startMs }, '连续时间');
            }
          }
        },
        selCount < 2,
      )}
      <div className="dd-sep" />
      {item('显示原文', 'sub.showOriginal')}
      {item('还原原文', 'sub.restoreOriginal')}
      {item('清空文本', 'sub.clearText')}
      <div className="dd-sep" />
      {item('删除行', 'sub.delete', undefined, selCount === 0, 'Delete')}
    </div>
  );
}
