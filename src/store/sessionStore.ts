/**
 * 会话状态（remote 模式）：登录阶段、项目列表、当前项目与切换/退出编排。
 *
 * 切换项目与退出登录的顺序固定为：
 *   1. flush 未保存草稿并等待在途保存落定（不静默丢失）；
 *   2. 若仍有冲突/保存失败，向用户确认后才继续；
 *   3. editorStore.teardown() —— 递增代际（旧异步响应全部作废）、关闭 WS、
 *      清空行/字体/水印/播放状态；
 *   4. 清理关键帧缓存与 remote 后端的项目缓存/WS；
 *   5. 递增 epoch 使 EditorApp 以新 key 重挂载（JASSUB/HLS 随卸载销毁）。
 */
import { create } from 'zustand';
import { getRemoteBackend, isRemoteMode, RemoteAuthError } from '../services/service';
import type { RemoteProject, RemoteUser } from '../services/remote/remoteBackend';
import { useEditorStore } from './editorStore';
import { clearKeyframes } from './commands';
import { useUiStore } from './uiStore';

export type SessionStage = 'checking' | 'login' | 'choose' | 'ready' | 'error';
interface SessionStore {
  stage: SessionStage;
  projects: RemoteProject[];
  activeProjectId: string | null;
  /** 递增以强制 EditorApp 重挂载 */
  epoch: number;
  error: string;
  user: RemoteUser | null;

  bootstrap(): Promise<void>;
  enterProject(id: string): void;
  returnToGallery(): Promise<boolean>;
  deleteProject(id: string): Promise<boolean>;
  logout(): Promise<void>;
}

let bootstrapSeq = 0;

/** 有未保存内容时的确认；返回 true 表示可以继续（丢弃） */
function confirmDiscardIfDirty(): boolean {
  const state = useEditorStore.getState();
  if (!state.conflicts.length && state.saveState !== 'error') return true;
  return window.confirm(
    '当前项目仍有未解决的编辑冲突或未保存成功的修改。\n' +
      '继续操作将丢弃这些本地内容（服务端已保存的内容不受影响）。确定继续吗？',
  );
}

export const useSessionStore = create<SessionStore>((set, get) => ({
  stage: 'checking',
  projects: [],
  activeProjectId: null,
  epoch: 0,
  error: '',
  user: null,

  async bootstrap() {
    const seq = ++bootstrapSeq;
    const remote = getRemoteBackend();
    set({ stage: 'checking', error: '' });
    try {
      const user = await remote.me();
      if (seq !== bootstrapSeq) return;
      if (!user) {
        set({ stage: 'login', user: null, projects: [], activeProjectId: null });
        return;
      }
      const projects = await remote.listProjects();
      if (seq !== bootstrapSeq) return;
      set({ stage: 'choose', user, projects, activeProjectId: null });
    } catch (err) {
      if (seq !== bootstrapSeq) return;
      if (err instanceof RemoteAuthError) {
        set({ stage: 'login', user: null });
      } else {
        set({
          stage: 'error',
          error: err instanceof Error ? err.message : '无法连接后端',
        });
      }
    }
  },

  enterProject(id) {
    const remote = getRemoteBackend();
    remote.selectProject(id);
    useUiStore.getState().closeDialog();
    set((state) => ({ activeProjectId: id, stage: 'ready', epoch: state.epoch + 1 }));
  },

  async returnToGallery() {
    await useEditorStore.getState().flushAndSettle();
    if (!confirmDiscardIfDirty()) return false;
    useUiStore.getState().closeDialog();
    useUiStore.getState().closeGlobalSettings();
    useEditorStore.getState().teardown();
    clearKeyframes();
    const remote = getRemoteBackend();
    remote.leaveProject();
    const projects = await remote.listProjects();
    set((state) => ({
      projects,
      activeProjectId: null,
      stage: 'choose',
      epoch: state.epoch + 1,
    }));
    return true;
  },

  async deleteProject(id) {
    const active = get().activeProjectId === id;
    if (active) {
      await useEditorStore.getState().flushAndSettle();
      if (!confirmDiscardIfDirty()) return false;
    }
    const remote = getRemoteBackend();
    await remote.deleteProject(id);
    if (active) {
      useUiStore.getState().closeDialog();
      useUiStore.getState().closeGlobalSettings();
      useEditorStore.getState().teardown();
      clearKeyframes();
      remote.leaveProject();
    }
    const projects = await remote.listProjects();
    set((state) => ({
      projects,
      activeProjectId: active ? null : state.activeProjectId,
      stage: active ? 'choose' : state.stage,
      epoch: active ? state.epoch + 1 : state.epoch,
    }));
    return true;
  },

  async logout() {
    if (!isRemoteMode()) {
      // mock 演示没有账号会话：清理编辑器状态并重新载入演示项目
      await useEditorStore.getState().flushAndSettle(1000);
      useUiStore.getState().closeDialog();
      useUiStore.getState().closeGlobalSettings();
      useEditorStore.getState().teardown();
      clearKeyframes();
      useEditorStore
        .getState()
        .toast('info', 'mock 演示模式没有登录会话，已重置界面状态');
      await useEditorStore.getState().init();
      return;
    }
    await useEditorStore.getState().flushAndSettle(1500);
    if (!confirmDiscardIfDirty()) return; // 用户选择留下处理冲突/未保存内容
    useUiStore.getState().closeDialog();
    useUiStore.getState().closeGlobalSettings();
    useEditorStore.getState().teardown();
    clearKeyframes();
    set((state) => ({
      stage: 'login',
      projects: [],
      activeProjectId: null,
      user: null,
      error: '',
      epoch: state.epoch + 1,
    }));
    await getRemoteBackend().logout();
  },
}));
