/**
 * 快捷键分发：命令注册表 + 焦点上下文。
 *
 * 对齐 Aegisub 的事件链（src/frame_main.cpp、base_grid.cpp、subs_edit_box.cpp）：
 * - 焦点控件自己的上下文优先，然后回落到 Default（本项目用 `global` 表示）；
 * - 字幕表格在没有表格/默认定时再回落到 Audio（base_grid.cpp OnCharHook），
 *   但 Up/Down/Page/Home/End 属于表格自身的行导航，不进入 Audio；
 * - 文本编辑框先看 “Subtitle Edit Box”，再看 Default。Ctrl+C/X/V/A 在原版
 *   命令里被委托给原生文本控件，因此这里保留浏览器原生行为；
 * - 模态对话框/菜单打开时，原版按键由该窗口自己处理，主窗口热键不参与。
 */
import type { FocusContext } from '../types';
import { commands, type Command } from './commands';
import { useEditorStore } from './editorStore';

const MAC = typeof navigator !== 'undefined' && /Mac/i.test(navigator.platform);

/** 字幕表格行高，与 SubtitleGrid 保持一致（仅用于 PageUp/PageDown 步长） */
const GRID_ROW_HEIGHT = 22;

export function normalizeKeyEvent(e: KeyboardEvent): string {
  const parts: string[] = [];
  if (e.ctrlKey || (MAC && e.metaKey)) parts.push('Ctrl');
  if (e.altKey) parts.push('Alt');
  if (e.shiftKey) parts.push('Shift');
  let key = e.key;
  if (key === ' ') key = 'Space';
  if (key.length === 1) key = key.toUpperCase();
  parts.push(key);
  return parts.join('+');
}

export function isTextInput(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return (
    tag === 'INPUT' ||
    tag === 'TEXTAREA' ||
    tag === 'SELECT' ||
    target.isContentEditable
  );
}

function closestScope(target: EventTarget | null): FocusContext | null {
  if (!(target instanceof HTMLElement)) return null;
  const el = target.closest('[data-focus-context]');
  return (el?.getAttribute('data-focus-context') as FocusContext | null) ?? null;
}

export function contextOf(target: EventTarget | null): FocusContext {
  if (isTextInput(target)) return 'text';
  return closestScope(target) ?? 'global';
}

/** 模态弹窗或展开的菜单会截获按键，主窗口热键不参与（对应 wxDialog/wxMenu） */
export function hasBlockingLayer(): boolean {
  return typeof document !== 'undefined' && !!document.querySelector('[data-hotkey-scope]');
}

/** 原版 Default 里把 Ctrl+C/X/V 委托给文本控件；Ctrl+A 在文本里没有绑定 */
const TEXT_DELEGATED = new Set(['Ctrl+C', 'Ctrl+X', 'Ctrl+V', 'Ctrl+A']);

/** 文本控件自己处理的导航/编辑键 */
const TEXT_NATIVE_KEYS = new Set([
  'Tab',
  'Backspace',
  'Delete',
  'Escape',
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'Home',
  'End',
  'PageUp',
  'PageDown',
]);

/** 字幕表格行导航键；这些键不会触发 Audio 回落 */
const GRID_NAV_KEYS = new Set([
  'ArrowUp',
  'ArrowDown',
  'PageUp',
  'PageDown',
  'Home',
  'End',
]);

function findCommand(key: string, context: FocusContext): Command | null {
  for (const cmd of commands) {
    if (!cmd.keys?.includes(key)) continue;
    if (!cmd.contexts.includes(context)) continue;
    return cmd;
  }
  return null;
}

/**
 * 原版 hotkey::check 只要命中绑定就消耗按键，即使命令 Validate 失败也不再交给
 * 原生控件。这里同样先消耗，再决定是否执行。
 */
function runCommand(cmd: Command, e: KeyboardEvent): true {
  e.preventDefault();
  e.stopPropagation();
  if (!cmd.enabled || cmd.enabled()) cmd.run();
  return true;
}

function dispatchIn(e: KeyboardEvent, key: string, contexts: FocusContext[]): boolean {
  for (const context of contexts) {
    const cmd = findCommand(key, context);
    if (cmd) return runCommand(cmd, e);
  }
  return false;
}

function hasCtrl(e: KeyboardEvent): boolean {
  return e.ctrlKey || (MAC && e.metaKey);
}

function isNativeTextKey(e: KeyboardEvent, key: string, inEditBox: boolean): boolean {
  if (TEXT_DELEGATED.has(key)) return true;
  // Aegisub 的编辑框撤销/重做是文档级命令，不是文本控件自己的撤销。
  // 网页里编辑框以外的临时输入控件没有对应原版，保留浏览器原生撤销。
  if (!inEditBox && (key === 'Ctrl+Z' || key === 'Ctrl+Y' || key === 'Ctrl+Shift+Z')) {
    return true;
  }
  if (hasCtrl(e) || e.altKey) return false;
  if (e.key === 'Enter') return true;
  if (e.key.length === 1) return true;
  return TEXT_NATIVE_KEYS.has(e.key);
}

function dispatchText(e: KeyboardEvent, key: string, target: EventTarget | null): boolean {
  const inEditBox = closestScope(target) === 'editbox';
  if (inEditBox) {
    const local = findCommand(key, 'editbox');
    if (local) return runCommand(local, e);
  }
  if (isNativeTextKey(e, key, inEditBox)) return false;
  const fallback = findCommand(key, 'global');
  return fallback ? runCommand(fallback, e) : false;
}

function visibleGridRows(target: EventTarget | null): number {
  if (!(target instanceof HTMLElement)) return 10;
  const scope = target.closest('[data-focus-context="grid"]');
  const body = scope?.querySelector<HTMLElement>('.grid-body');
  const height = body?.clientHeight ?? 0;
  return height > 0 ? Math.max(1, Math.floor(height / GRID_ROW_HEIGHT)) : 10;
}

function navigateGrid(e: KeyboardEvent, target: EventTarget | null): void {
  const state = useEditorStore.getState();
  const mods = { ctrl: hasCtrl(e), shift: e.shiftKey, alt: e.altKey };
  let direction: -1 | 1;
  let step: number;

  switch (e.key) {
    case 'ArrowUp':
      direction = -1;
      step = 1;
      break;
    case 'ArrowDown':
      direction = 1;
      step = 1;
      break;
    case 'PageUp':
      direction = -1;
      step = Math.max(1, visibleGridRows(target) - 2);
      break;
    case 'PageDown':
      direction = 1;
      step = Math.max(1, visibleGridRows(target) - 2);
      break;
    case 'Home':
      direction = -1;
      step = state.lines.length;
      break;
    case 'End':
      direction = 1;
      step = state.lines.length;
      break;
    default:
      return;
  }

  state.navigateGrid(direction, step, mods);
}

/**
 * 字幕表格：本地表格绑定 → Default → 行导航 → Audio 回落。
 * 与 BaseGrid::OnCharHook/OnKeyDown 一致：方向/翻页键在此处理，不再检查 Audio。
 */
function dispatchGrid(e: KeyboardEvent, key: string, target: EventTarget | null): boolean {
  const local = findCommand(key, 'grid');
  if (local) return runCommand(local, e);
  const fallback = findCommand(key, 'global');
  if (fallback) return runCommand(fallback, e);

  if (GRID_NAV_KEYS.has(e.key)) {
    e.preventDefault();
    e.stopPropagation();
    navigateGrid(e, target);
    return true;
  }

  const audio = findCommand(key, 'audio');
  return audio ? runCommand(audio, e) : false;
}

export function handleKeydown(e: KeyboardEvent): boolean {
  if (hasBlockingLayer()) return false;

  const key = normalizeKeyEvent(e);
  const context = contextOf(e.target);

  if (context === 'text') return dispatchText(e, key, e.target);
  if (context === 'grid') return dispatchGrid(e, key, e.target);
  if (context === 'audio') return dispatchIn(e, key, ['audio', 'global']);
  if (context === 'video') return dispatchIn(e, key, ['video', 'global']);
  if (context === 'editbox') return dispatchIn(e, key, ['editbox', 'global']);
  return dispatchIn(e, key, ['global']);
}

export function installHotkeys(): () => void {
  // 捕获阶段对应 wxWidgets 的 EVT_CHAR_HOOK：命令先于控件的原生按键处理。
  const listener = (e: KeyboardEvent) => {
    handleKeydown(e);
  };
  window.addEventListener('keydown', listener, true);
  return () => window.removeEventListener('keydown', listener, true);
}
