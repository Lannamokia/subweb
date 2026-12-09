/**
 * UI 状态：对话框、面板等纯界面状态（与文档数据分离）。
 */
import { create } from 'zustand';

export type DialogKind =
  | 'wizard'
  | 'find'
  | 'history'
  | 'shortcuts'
  | 'export'
  | 'about'
  | 'media'
  | 'profiles'
  | 'fonts'
  | 'security'
  | 'hardware'
  | 'styles'
  | 'members'
  | 'verticalText'
  | null;

interface UiStore {
  dialog: DialogKind;
  findReplace: boolean;
  /** 全局设置页面（仅管理员；与对话框互斥的全屏工作区） */
  globalSettings: boolean;
  openDialog(kind: DialogKind): void;
  closeDialog(): void;
  setFindReplace(open: boolean): void;
  openGlobalSettings(): void;
  closeGlobalSettings(): void;
}

export const useUiStore = create<UiStore>((set) => ({
  dialog: null,
  findReplace: false,
  globalSettings: false,
  openDialog(kind) {
    set({ dialog: kind });
  },
  closeDialog() {
    set({ dialog: null });
  },
  setFindReplace(open) {
    set({ findReplace: open, dialog: open ? 'find' : null });
  },
  openGlobalSettings() {
    try {
      if (window.location.hash !== '#/settings') window.location.hash = '#/settings';
    } catch {
      /* ignore */
    }
    set({ globalSettings: true, dialog: null });
  },
  closeGlobalSettings() {
    try {
      if (window.location.hash === '#/settings') {
        history.replaceState(null, '', window.location.pathname + window.location.search);
      }
    } catch {
      /* ignore */
    }
    set({ globalSettings: false });
  },
}));
