/**
 * 应用入口：默认 mock 演示；remote 模式经 AuthGate 完成登录与项目选择后
 * 挂载编辑器。EditorApp 以 session epoch 为 key：切换项目/退出登录时整体
 * 卸载重挂，HLS/JASSUB/水印/播放审计随组件清理，不串数据。
 */
import { useEffect } from 'react';
import { EditorApp } from './EditorApp';
import { AuthGate } from './components/AuthGate';
import { JassubHarness } from './components/JassubHarness';
import { isRemoteMode } from './services/service';
import { useSessionStore } from './store/sessionStore';

function RemoteRoot() {
  const stage = useSessionStore((s) => s.stage);
  const epoch = useSessionStore((s) => s.epoch);
  const bootstrap = useSessionStore((s) => s.bootstrap);

  useEffect(() => {
    void bootstrap();
  }, [bootstrap]);

  if (stage === 'ready') return <EditorApp key={epoch} />;
  return <AuthGate />;
}

export default function App() {
  if (new URLSearchParams(window.location.search).has('jassub-test')) {
    return <JassubHarness />;
  }
  return isRemoteMode() ? <RemoteRoot /> : <EditorApp />;
}
