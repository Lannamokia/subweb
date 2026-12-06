/**
 * 主题 store：默认跟随系统、手动切换持久化、data-theme 属性同步。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

function stubMatchMedia(dark: boolean) {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query.includes('dark') ? dark : false,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    onchange: null,
    dispatchEvent: () => false,
  }));
}

describe('主题 store', () => {
  beforeEach(() => {
    vi.resetModules();
    localStorage.clear();
    document.documentElement.dataset.theme = '';
  });

  it('无存储时跟随系统（深色）', async () => {
    stubMatchMedia(true);
    const { useThemeStore } = await import('../../src/store/themeStore');
    expect(useThemeStore.getState().mode).toBe('dark');
    expect(useThemeStore.getState().explicit).toBe(false);
    expect(document.documentElement.dataset.theme).toBe('dark');
  });

  it('无存储时跟随系统（浅色）', async () => {
    stubMatchMedia(false);
    const { useThemeStore } = await import('../../src/store/themeStore');
    expect(useThemeStore.getState().mode).toBe('light');
    expect(document.documentElement.dataset.theme).toBe('light');
  });

  it('手动切换并持久化，重启后优先于系统', async () => {
    stubMatchMedia(true);
    const first = await import('../../src/store/themeStore');
    first.useThemeStore.getState().toggleTheme();
    expect(first.useThemeStore.getState().mode).toBe('light');
    expect(localStorage.getItem('subweb-theme')).toBe('light');

    vi.resetModules();
    stubMatchMedia(true); // 系统仍是深色
    const second = await import('../../src/store/themeStore');
    expect(second.useThemeStore.getState().mode).toBe('light');
    expect(second.useThemeStore.getState().explicit).toBe(true);
    expect(document.documentElement.dataset.theme).toBe('light');
  });

  it('setTheme 同步 data-theme 属性', async () => {
    stubMatchMedia(false);
    const { useThemeStore } = await import('../../src/store/themeStore');
    useThemeStore.getState().setTheme('dark');
    expect(document.documentElement.dataset.theme).toBe('dark');
    expect(localStorage.getItem('subweb-theme')).toBe('dark');
  });
});
