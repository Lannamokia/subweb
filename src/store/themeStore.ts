/**
 * 主题（浅色/深色）：默认跟随系统 prefers-color-scheme，用户可手动切换并持久化。
 * 手动选择写入 localStorage；未手动选择时持续跟随系统变化。
 */
import { create } from 'zustand';

export type ThemeMode = 'light' | 'dark';

const THEME_KEY = 'subweb-theme';

function systemTheme(): ThemeMode {
  try {
    return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  } catch {
    return 'light';
  }
}

function storedTheme(): ThemeMode | null {
  try {
    const value = localStorage.getItem(THEME_KEY);
    return value === 'light' || value === 'dark' ? value : null;
  } catch {
    return null;
  }
}

function applyTheme(mode: ThemeMode): void {
  document.documentElement.dataset.theme = mode;
}

interface ThemeStore {
  mode: ThemeMode;
  /** 用户是否显式选择过（否则跟随系统） */
  explicit: boolean;
  setTheme(mode: ThemeMode): void;
  toggleTheme(): void;
}

const initialExplicit = storedTheme();
const initialMode = initialExplicit ?? systemTheme();
applyTheme(initialMode);

if (typeof window !== 'undefined') {
  try {
    window
      .matchMedia('(prefers-color-scheme: dark)')
      .addEventListener('change', (event) => {
        const state = useThemeStore.getState();
        if (!state.explicit) {
          const mode: ThemeMode = event.matches ? 'dark' : 'light';
          applyTheme(mode);
          useThemeStore.setState({ mode });
        }
      });
  } catch {
    /* matchMedia 不可用时忽略 */
  }
}

export const useThemeStore = create<ThemeStore>((set, get) => ({
  mode: initialMode,
  explicit: initialExplicit !== null,
  setTheme(mode) {
    try {
      localStorage.setItem(THEME_KEY, mode);
    } catch {
      /* ignore */
    }
    applyTheme(mode);
    set({ mode, explicit: true });
  },
  toggleTheme() {
    get().setTheme(get().mode === 'dark' ? 'light' : 'dark');
  },
}));
