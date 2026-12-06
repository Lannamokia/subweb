/**
 * 项目样式管理（在线 ASS 样式编辑器）。
 *
 * - 列表/新增/编辑/复制/删除，覆盖 ASS V4+ 全部字段；
 * - 保存通过 replace-styles Mutation 走统一 operations 管道（mock 与 remote
 *   真实持久化），JASSUB 预览经 store 订阅 150ms 节流自动刷新；
 * - 删除被引用样式会被拒绝，可选择重映射到其它样式；重命名同步更新引用行；
 * - viewer 只读；字体名使用可搜索 combobox 复用项目字体 family，同时允许手动输入。
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { DialogShell } from './Dialogs';
import { getRemoteBackend, isRemoteMode } from '../services/service';
import { useEditorStore } from '../store/editorStore';
import { useUiStore } from '../store/uiStore';
import type { AssStyle } from '../types';
import {
  assColorToHex,
  defaultStyleTemplate,
  ENCODING_OPTIONS,
  hexToAssColor,
  parseAssColor,
  validateStyle,
} from '../utils/assColor';

function ColorField({
  label,
  value,
  disabled,
  onChange,
}: {
  label: string;
  value: string;
  disabled: boolean;
  onChange: (next: string) => void;
}) {
  const parsed = parseAssColor(value) ?? { alpha: 0, red: 255, green: 255, blue: 255 };
  return (
    <div className="style-color-field">
      <span>{label}</span>
      <div className="style-color-controls">
        <input
          type="color"
          value={assColorToHex(value)}
          disabled={disabled}
          aria-label={`${label}（颜色）`}
          onChange={(event) => onChange(hexToAssColor(event.target.value, parsed.alpha))}
        />
        <input
          type="number"
          min={0}
          max={255}
          value={parsed.alpha}
          disabled={disabled}
          title="透明度 alpha（0=不透明，255=全透明）"
          aria-label={`${label}（alpha）`}
          onChange={(event) =>
            onChange(
              hexToAssColor(assColorToHex(value), Math.max(0, Math.min(255, Number(event.target.value)))),
            )
          }
        />
        <code>{value}</code>
      </div>
    </div>
  );
}

export function FontFamilyCombobox({
  value,
  options,
  disabled,
  loading,
  error,
  onChange,
}: {
  value: string;
  options: string[];
  disabled: boolean;
  loading: boolean;
  error: string;
  onChange: (value: string) => void;
}) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [highlight, setHighlight] = useState(-1);

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return options;
    return options.filter((family) => family.toLowerCase().includes(needle));
  }, [options, query]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!wrapRef.current?.contains(event.target as Node)) {
        setOpen(false);
        setQuery('');
      }
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => document.removeEventListener('pointerdown', onPointerDown, true);
  }, [open]);

  useEffect(() => {
    if (highlight >= filtered.length) {
      setHighlight(filtered.length > 0 ? filtered.length - 1 : -1);
    }
  }, [filtered.length, highlight]);

  const openList = () => {
    if (disabled) return;
    setOpen(true);
    setQuery('');
    setHighlight(options.indexOf(value));
  };

  const choose = (family: string) => {
    onChange(family);
    setOpen(false);
    setQuery('');
    inputRef.current?.focus();
  };

  return (
    <div
      className="font-combobox"
      ref={wrapRef}
      data-escape-local={open ? 'true' : undefined}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && open) {
          event.preventDefault();
          event.stopPropagation();
          setOpen(false);
          setQuery('');
        }
      }}
    >
      <div className="font-combobox-control">
        <input
          ref={inputRef}
          role="combobox"
          aria-expanded={open}
          aria-controls="project-font-options"
          aria-autocomplete="list"
          value={value}
          disabled={disabled}
          placeholder="选择项目字体或手动输入"
          data-testid="font-family-input"
          onChange={(event) => {
            const next = event.target.value;
            onChange(next);
            setQuery(next);
            setOpen(true);
            setHighlight(0);
          }}
          onFocus={openList}
          onClick={openList}
          onKeyDown={(event) => {
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
              event.preventDefault();
              if (!open) {
                openList();
                return;
              }
              if (filtered.length === 0) return;
              const delta = event.key === 'ArrowDown' ? 1 : -1;
              setHighlight((current) => {
                const start = current < 0 ? (delta > 0 ? -1 : 0) : current;
                return (start + delta + filtered.length) % filtered.length;
              });
            } else if (event.key === 'Enter' && open) {
              event.preventDefault();
              const target = filtered[highlight] ?? filtered[0];
              if (target) choose(target);
            } else if (event.key === 'Tab') {
              setOpen(false);
            }
          }}
        />
        <button
          type="button"
          className="font-combobox-toggle"
          aria-label="显示项目字体"
          aria-expanded={open}
          disabled={disabled}
          data-testid="font-combobox-toggle"
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => {
            if (open) {
              setOpen(false);
              setQuery('');
            } else {
              openList();
              inputRef.current?.focus();
            }
          }}
        >
          ▾
        </button>
      </div>
      {open && (
        <div
          className="font-combobox-popup"
          id="project-font-options"
          role="listbox"
          aria-label="项目字体"
          data-testid="font-options"
        >
          {loading ? (
            <p className="font-combobox-empty">正在加载项目字体…</p>
          ) : error ? (
            <p className="font-combobox-empty warn-text">{error}；仍可手动输入字体名。</p>
          ) : filtered.length > 0 ? (
            filtered.map((family, index) => (
              <button
                type="button"
                key={family}
                role="option"
                aria-selected={family === value}
                className={`font-option${family === value ? ' selected' : ''}${
                  index === highlight ? ' highlighted' : ''
                }`}
                data-testid="font-option"
                tabIndex={-1}
                onMouseDown={(event) => event.preventDefault()}
                onMouseEnter={() => setHighlight(index)}
                onClick={() => choose(family)}
              >
                <span>{family}</span>
                {family === value && <span aria-hidden="true">✓</span>}
              </button>
            ))
          ) : (
            <p className="font-combobox-empty">
              {options.length > 0
                ? '没有匹配字体；仍可手动输入任意 ASS 字体名。'
                : '尚未上传项目字体；可手动输入任意 ASS 字体名。'}
            </p>
          )}
        </div>
      )}
    </div>
  );
}

const ALIGN_ROWS = [
  [7, 8, 9],
  [4, 5, 6],
  [1, 2, 3],
];

export function StylesDialog() {
  const closeDialog = useUiStore((s) => s.closeDialog);
  const styles = useEditorStore((s) => s.styles);
  const lines = useEditorStore((s) => s.lines);
  const meta = useEditorStore((s) => s.meta);
  const replaceStyles = useEditorStore((s) => s.replaceStyles);
  const setDefaultStyles = useEditorStore((s) => s.setDefaultStyles);
  const updateLines = useEditorStore((s) => s.updateLines);
  const toast = useEditorStore((s) => s.toast);

  const remote = isRemoteMode();
  const [canEdit, setCanEdit] = useState(!remote);
  const [fontFamilies, setFontFamilies] = useState<string[]>([]);
  const [fontState, setFontState] = useState<'loading' | 'ready' | 'error'>(
    remote ? 'loading' : 'ready',
  );
  const [selectedName, setSelectedName] = useState<string | null>(styles[0]?.name ?? null);
  const [draft, setDraft] = useState<AssStyle | null>(styles[0] ? { ...styles[0] } : null);
  const [errors, setErrors] = useState<string[]>([]);
  const [remapTarget, setRemapTarget] = useState('');

  useEffect(() => {
    if (!remote) {
      setFontState('ready');
      return;
    }
    setFontState('loading');
    void getRemoteBackend()
      .projectRole()
      .then((role) => setCanEdit(role === 'owner' || role === 'editor'))
      .catch(() => setCanEdit(false));
    void getRemoteBackend()
      .listProjectFonts()
      .then((fonts) => {
        setFontFamilies(
          [...new Set(fonts.map((font) => font.family).filter((family): family is string => !!family))].sort(
            (a, b) => a.localeCompare(b),
          ),
        );
        setFontState('ready');
      })
      .catch(() => {
        setFontFamilies([]);
        setFontState('error');
      });
  }, [remote]);

  const usage = useMemo(() => {
    const counts = new Map<string, number>();
    for (const line of lines) counts.set(line.style, (counts.get(line.style) ?? 0) + 1);
    return counts;
  }, [lines]);

  const select = (name: string) => {
    const style = styles.find((s) => s.name === name);
    setSelectedName(name);
    setDraft(style ? { ...style } : null);
    setErrors([]);
    setRemapTarget('');
  };

  const patch = (p: Partial<AssStyle>) => setDraft((d) => (d ? { ...d, ...p } : d));

  const usageCount = draft ? (usage.get(selectedName ?? '') ?? 0) : 0;
  const otherNames = styles.filter((s) => s.name !== selectedName).map((s) => s.name);

  const save = () => {
    if (!draft || !selectedName) return;
    const result = validateStyle(draft, otherNames);
    if (!result.ok) {
      setErrors(result.errors);
      return;
    }
    setErrors([]);
    const next = styles.map((s) => (s.name === selectedName ? { ...draft, name: draft.name.trim() } : s));
    replaceStyles(next, `保存样式「${draft.name.trim()}」`);
    // 重命名：同步更新引用行，避免悬空样式
    if (draft.name.trim() !== selectedName && usageCount > 0) {
      const affected = lines.filter((l) => l.style === selectedName).map((l) => l.id);
      updateLines(affected, { style: draft.name.trim() }, `样式重命名引用（${usageCount} 行）`);
    }
    setSelectedName(draft.name.trim());
    toast('success', `样式「${draft.name.trim()}」已保存，预览已刷新`);
  };

  const addStyle = () => {
    let name = '新样式';
    let n = 2;
    while (styles.some((s) => s.name === name)) name = `新样式${n++}`;
    const style = defaultStyleTemplate(name);
    replaceStyles([...styles, style], `新增样式「${name}」`);
    setSelectedName(name);
    setDraft({ ...style });
    setErrors([]);
  };

  const duplicateStyle = () => {
    if (!draft) return;
    let name = `${draft.name} 副本`;
    let n = 2;
    while (styles.some((s) => s.name === name)) name = `${draft.name} 副本${n++}`;
    const copy = { ...draft, name };
    replaceStyles([...styles, copy], `复制样式「${draft.name}」→「${name}」`);
    setSelectedName(name);
    setDraft({ ...copy });
  };

  const deleteStyle = (remapTo?: string) => {
    if (!draft || !selectedName) return;
    if (styles.length <= 1) {
      setErrors(['至少保留一个样式']);
      return;
    }
    if (usageCount > 0 && !remapTo) {
      setErrors([
        `样式「${selectedName}」正被 ${usageCount} 行引用，不能直接删除；请选择重映射目标样式。`,
      ]);
      return;
    }
    if (remapTo) {
      const affected = lines.filter((l) => l.style === selectedName).map((l) => l.id);
      updateLines(affected, { style: remapTo }, `样式重映射到「${remapTo}」（${affected.length} 行）`);
    }
    const next = styles.filter((s) => s.name !== selectedName);
    replaceStyles(next, `删除样式「${selectedName}」`);
    const fallback = next[0]?.name ?? null;
    setSelectedName(fallback);
    setDraft(fallback ? { ...next[0] } : null);
    setErrors([]);
    toast('success', remapTo ? `已重映射到「${remapTo}」并删除样式` : '样式已删除');
  };

  const styleNames = styles.map((s) => s.name);

  return (
    <DialogShell title="样式管理" xl testId="styles-dialog">
      <div className="dialog-body">
        {!canEdit && (
          <p className="hint warn" data-testid="styles-readonly">
            当前账号为 viewer，样式表只读。
          </p>
        )}
        <div className="styles-layout">
          <div className="styles-list" data-testid="styles-list">
            {styles.map((style) => (
              <button
                key={style.name}
                className={`style-item${style.name === selectedName ? ' active' : ''}`}
                onClick={() => select(style.name)}
              >
                <span className="style-item-name">{style.name}</span>
                <span className="style-item-meta">
                  {style.fontname} {style.fontsize}px · {usage.get(style.name) ?? 0} 行
                  {meta?.chineseStyle === style.name ? ' · 中文默认' : ''}
                  {meta?.foreignStyle === style.name ? ' · 外文默认' : ''}
                </span>
              </button>
            ))}
            {canEdit && (
              <div className="styles-list-actions">
                <button className="btn" onClick={addStyle} data-testid="style-add">
                  新增
                </button>
                <button className="btn" disabled={!draft} onClick={duplicateStyle}>
                  复制
                </button>
                <button
                  className="btn danger"
                  disabled={!draft}
                  data-testid="style-delete"
                  onClick={() => deleteStyle()}
                >
                  删除
                </button>
              </div>
            )}
          </div>
          {draft && (
            <div className="style-editor" data-testid="style-editor">
              <div className="style-grid">
                <label>
                  <span>名称 (Name)</span>
                  <input
                    value={draft.name}
                    disabled={!canEdit}
                    onChange={(e) => patch({ name: e.target.value })}
                  />
                </label>
                <label>
                  <span>字体 (Fontname)</span>
                  <FontFamilyCombobox
                    value={draft.fontname}
                    options={fontFamilies}
                    disabled={!canEdit}
                    loading={fontState === 'loading'}
                    error={fontState === 'error' ? '项目字体加载失败' : ''}
                    onChange={(fontname) => patch({ fontname })}
                  />
                </label>
                <label>
                  <span>字号 (Fontsize)</span>
                  <input
                    type="number"
                    value={draft.fontsize}
                    disabled={!canEdit}
                    onChange={(e) => patch({ fontsize: Number(e.target.value) })}
                  />
                </label>
                <label>
                  <span>编码 (Encoding)</span>
                  <input
                    type="number"
                    value={draft.encoding}
                    disabled={!canEdit}
                    list="encoding-options"
                    onChange={(e) => patch({ encoding: Number(e.target.value) })}
                  />
                  <datalist id="encoding-options">
                    {ENCODING_OPTIONS.map((option) => (
                      <option key={option.value} value={option.value}>
                        {option.label}
                      </option>
                    ))}
                  </datalist>
                </label>
              </div>
              <div className="style-colors">
                <ColorField
                  label="主要颜色"
                  value={draft.primaryColor}
                  disabled={!canEdit}
                  onChange={(v) => patch({ primaryColor: v })}
                />
                <ColorField
                  label="次要颜色"
                  value={draft.secondaryColor}
                  disabled={!canEdit}
                  onChange={(v) => patch({ secondaryColor: v })}
                />
                <ColorField
                  label="边框颜色"
                  value={draft.outlineColor}
                  disabled={!canEdit}
                  onChange={(v) => patch({ outlineColor: v })}
                />
                <ColorField
                  label="阴影颜色"
                  value={draft.backColor}
                  disabled={!canEdit}
                  onChange={(v) => patch({ backColor: v })}
                />
              </div>
              <div className="style-flags">
                {(
                  [
                    ['Bold', 'bold', '粗体'],
                    ['Italic', 'italic', '斜体'],
                    ['Underline', 'underline', '下划线'],
                    ['Strikeout', 'strikeout', '删除线'],
                  ] as const
                ).map(([label, key, title]) => (
                  <label key={key} className="check-inline" title={label}>
                    <input
                      type="checkbox"
                      checked={draft[key]}
                      disabled={!canEdit}
                      onChange={(e) => patch({ [key]: e.target.checked } as Partial<AssStyle>)}
                    />
                    {title}
                  </label>
                ))}
              </div>
              <div className="style-grid">
                <label>
                  <span>横向缩放 % (ScaleX)</span>
                  <input
                    type="number"
                    value={draft.scaleX}
                    disabled={!canEdit}
                    onChange={(e) => patch({ scaleX: Number(e.target.value) })}
                  />
                </label>
                <label>
                  <span>纵向缩放 % (ScaleY)</span>
                  <input
                    type="number"
                    value={draft.scaleY}
                    disabled={!canEdit}
                    onChange={(e) => patch({ scaleY: Number(e.target.value) })}
                  />
                </label>
                <label>
                  <span>字距 (Spacing)</span>
                  <input
                    type="number"
                    value={draft.spacing}
                    disabled={!canEdit}
                    onChange={(e) => patch({ spacing: Number(e.target.value) })}
                  />
                </label>
                <label>
                  <span>旋转角 ° (Angle)</span>
                  <input
                    type="number"
                    value={draft.angle}
                    disabled={!canEdit}
                    onChange={(e) => patch({ angle: Number(e.target.value) })}
                  />
                </label>
                <label>
                  <span>边框样式 (BorderStyle)</span>
                  <select
                    value={draft.borderStyle}
                    disabled={!canEdit}
                    onChange={(e) => patch({ borderStyle: Number(e.target.value) })}
                  >
                    <option value={1}>1 — 描边 + 阴影</option>
                    <option value={3}>3 — 不透明底</option>
                  </select>
                </label>
                <label>
                  <span>描边宽度 (Outline)</span>
                  <input
                    type="number"
                    step={0.5}
                    value={draft.outline}
                    disabled={!canEdit}
                    onChange={(e) => patch({ outline: Number(e.target.value) })}
                  />
                </label>
                <label>
                  <span>阴影深度 (Shadow)</span>
                  <input
                    type="number"
                    step={0.5}
                    value={draft.shadow}
                    disabled={!canEdit}
                    onChange={(e) => patch({ shadow: Number(e.target.value) })}
                  />
                </label>
                <div className="style-align">
                  <span>对齐 (Alignment)</span>
                  <div className="style-align-grid">
                    {ALIGN_ROWS.flat().map((value) => (
                      <button
                        key={value}
                        type="button"
                        className={`align-cell${draft.alignment === value ? ' active' : ''}`}
                        disabled={!canEdit}
                        onClick={() => patch({ alignment: value })}
                      >
                        {value}
                      </button>
                    ))}
                  </div>
                </div>
                <label>
                  <span>左边距 (MarginL)</span>
                  <input
                    type="number"
                    value={draft.marginL}
                    disabled={!canEdit}
                    onChange={(e) => patch({ marginL: Number(e.target.value) })}
                  />
                </label>
                <label>
                  <span>右边距 (MarginR)</span>
                  <input
                    type="number"
                    value={draft.marginR}
                    disabled={!canEdit}
                    onChange={(e) => patch({ marginR: Number(e.target.value) })}
                  />
                </label>
                <label>
                  <span>垂直边距 (MarginV)</span>
                  <input
                    type="number"
                    value={draft.marginV}
                    disabled={!canEdit}
                    onChange={(e) => patch({ marginV: Number(e.target.value) })}
                  />
                </label>
              </div>
              {usageCount > 0 && canEdit && (
                <div className="form-row style-remap-row">
                  <label>删除时重映射</label>
                  <select value={remapTarget} onChange={(e) => setRemapTarget(e.target.value)}>
                    <option value="">（选择替代样式）</option>
                    {styleNames
                      .filter((name) => name !== selectedName)
                      .map((name) => (
                        <option key={name} value={name}>
                          {name}
                        </option>
                      ))}
                  </select>
                  <button
                    className="btn"
                    disabled={!remapTarget}
                    onClick={() => deleteStyle(remapTarget)}
                  >
                    重映射 {usageCount} 行并删除
                  </button>
                </div>
              )}
              {errors.length > 0 && (
                <div className="hint warn" data-testid="style-errors">
                  {errors.map((error) => (
                    <p key={error}>⚠ {error}</p>
                  ))}
                </div>
              )}
              {canEdit && (
                <div className="profile-actions">
                  <button className="btn primary" onClick={save} data-testid="style-save">
                    保存样式
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
        <h3>项目默认样式</h3>
        <p className="hint">
          Ctrl+Alt+C / Ctrl+Alt+F 复制空轴时分别套用中文/外文默认样式；删除默认样式前请先改配。
        </p>
        <div className="style-grid style-defaults">
          <label>
            <span>中文默认样式</span>
            <select
              value={meta?.chineseStyle ?? ''}
              disabled={!canEdit}
              data-testid="default-chinese"
              onChange={(e) => setDefaultStyles({ chinese: e.target.value })}
            >
              {styleNames.map((name) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
            </select>
          </label>
          <label>
            <span>外文默认样式</span>
            <select
              value={meta?.foreignStyle ?? ''}
              disabled={!canEdit}
              data-testid="default-foreign"
              onChange={(e) => setDefaultStyles({ foreign: e.target.value })}
            >
              {styleNames.map((name) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
            </select>
          </label>
        </div>
      </div>
      <div className="dialog-footer">
        <span className="hint" style={{ marginRight: 'auto' }}>
          保存后 JASSUB 预览约 150ms 内自动刷新；样式表通过项目 operations 管道持久化。
        </span>
        <button className="btn primary" onClick={closeDialog}>
          关闭
        </button>
      </div>
    </DialogShell>
  );
}
