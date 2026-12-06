/**
 * 会话清理：teardown 完整重置编辑器状态；代际（epoch）防护保证
 * 退出/切换后，旧项目的在途异步响应不会重新写回 store。
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { useEditorStore } from '../../src/store/editorStore';
import { useSessionStore } from '../../src/store/sessionStore';
import { getMockBackend } from '../../src/services/mock/mockBackend';

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function setup() {
  await getMockBackend().resetDemo();
  await useEditorStore.getState().init();
}

describe('会话清理与异步防护', () => {
  beforeEach(async () => {
    await setup();
  });

  it('teardown 清空项目状态并关闭实时通道', () => {
    const before = useEditorStore.getState();
    expect(before.ready).toBe(true);
    expect(before.lines.length).toBeGreaterThan(0);
    useEditorStore.getState().teardown();
    const after = useEditorStore.getState();
    expect(after.ready).toBe(false);
    expect(after.meta).toBeNull();
    expect(after.lines).toEqual([]);
    expect(after.speakers).toEqual([]);
    expect(after.presence).toEqual([]);
    expect(after.conflicts).toEqual([]);
    expect(after.undoStack).toEqual([]);
    expect(after.saveState).toBe('saved');
    expect(after.playing).toBe(false);
  });

  it('teardown 后旧的在途保存响应不会写回状态', async () => {
    const store = useEditorStore.getState();
    const first = store.lines[0];
    // 触发一次异步保存（mock 有 120ms+ 延迟），随后立即 teardown
    store.updateLines([first.id], { text: '退出前的修改' }, '测试修改');
    useEditorStore.getState().teardown();
    await sleep(500); // 等待在途 apply 完成
    const after = useEditorStore.getState();
    expect(after.lines).toEqual([]); // 未被旧响应重新填充
    expect(after.saveState).toBe('saved'); // 未被旧响应改回 error/dirty
    expect(after.conflicts).toEqual([]);
  });

  it('flushAndSettle 等待在途保存完成', async () => {
    const store = useEditorStore.getState();
    const first = store.lines[0];
    store.setDraftText([first.id], '防抖草稿');
    await useEditorStore.getState().flushAndSettle();
    expect(useEditorStore.getState().saveState).toBe('saved');
  });

  it('mock 模式 logout 重置界面并重新载入演示项目', async () => {
    useEditorStore.getState().updateLines(
      [useEditorStore.getState().lines[0].id],
      { text: 'logout 前的修改' },
      '测试',
    );
    const { useUiStore } = await import('../../src/store/uiStore');
    useUiStore.getState().openGlobalSettings();
    await useSessionStore.getState().logout();
    await sleep(300);
    const state = useEditorStore.getState();
    expect(state.ready).toBe(true);
    expect(state.lines.length).toBeGreaterThan(0);
    expect(state.undoStack).toEqual([]);
    // 全局设置页与对话框随退出清理
    expect(useUiStore.getState().globalSettings).toBe(false);
    expect(useUiStore.getState().dialog).toBeNull();
  });

  it('teardown 后重新 init 可加载新项目状态', async () => {
    useEditorStore.getState().teardown();
    await useEditorStore.getState().init();
    const state = useEditorStore.getState();
    expect(state.ready).toBe(true);
    expect(state.lines.length).toBeGreaterThan(0);
  });
});
