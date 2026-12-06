/**
 * 服务入口：默认保持 mock 演示；设置 VITE_API_MODE=remote（Docker 生产镜像）
 * 或 localStorage['subweb-service']='remote' 时连接真实 Rust 后端。
 */
import type { EditorService } from './api';
import { getMockBackend } from './mock/mockBackend';
import { getRemoteBackend } from './remote/remoteBackend';

export { getMockBackend } from './mock/mockBackend';
export { getRemoteBackend, RemoteAuthError, RemoteNoProjectError } from './remote/remoteBackend';

export function isRemoteMode(): boolean {
  const envMode = import.meta.env.VITE_API_MODE as string | undefined;
  try {
    const stored = localStorage.getItem('subweb-service');
    if (stored === 'mock') return false;
    if (stored === 'remote') return true;
  } catch {
    /* ignore */
  }
  return envMode === 'remote';
}

export function setServiceMode(mode: 'mock' | 'remote'): void {
  try {
    localStorage.setItem('subweb-service', mode);
  } catch {
    /* ignore */
  }
  window.location.reload();
}

let mockService: EditorService | null = null;

export function getEditorService(): EditorService {
  if (isRemoteMode()) return getRemoteBackend();
  if (!mockService) mockService = getMockBackend();
  return mockService;
}
