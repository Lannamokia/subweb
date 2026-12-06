/**
 * 登录与项目选择（remote 模式的入口界面）。
 * 现代简约设计：品牌标识、清晰标签对比、密码可见性切换、错误/加载状态、
 * 深浅主题自适应（跟随系统 + 手动切换持久化），不依赖任何外部 CDN 资源。
 */
import { useState } from 'react';
import { getRemoteBackend } from '../services/service';
import { useSessionStore } from '../store/sessionStore';
import { useThemeStore } from '../store/themeStore';
import { useUiStore } from '../store/uiStore';
import { ProjectWizard } from './ProjectWizard';
import { ProjectGallery } from './ProjectGallery';
import { BrandMark } from './BrandMark';

export { BrandMark } from './BrandMark';

export function ThemeToggle({ className = '' }: { className?: string }) {
  const mode = useThemeStore((s) => s.mode);
  const toggle = useThemeStore((s) => s.toggleTheme);
  return (
    <button
      type="button"
      className={`theme-toggle ${className}`}
      onClick={toggle}
      aria-pressed={mode === 'dark'}
      title={mode === 'dark' ? '切换到浅色主题' : '切换到深色主题'}
      data-testid="theme-toggle"
    >
      {mode === 'dark' ? (
        <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
          <circle cx="8" cy="8" r="3.4" fill="currentColor" />
          <g stroke="currentColor" strokeWidth="1.4" strokeLinecap="round">
            <path d="M8 1v2M8 13v2M1 8h2M13 8h2M3 3l1.4 1.4M11.6 11.6L13 13M13 3l-1.4 1.4M4.4 11.6L3 13" />
          </g>
        </svg>
      ) : (
        <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
          <path
            d="M13.2 10.2A5.4 5.4 0 0 1 5.8 2.8a5.4 5.4 0 1 0 7.4 7.4Z"
            fill="currentColor"
          />
        </svg>
      )}
      <span>{mode === 'dark' ? '深色' : '浅色'}</span>
    </button>
  );
}

export function LoginCard({ onDone }: { onDone: () => void }) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await getRemoteBackend().login(username.trim(), password);
      onDone();
    } catch (err) {
      setError(err instanceof Error ? err.message : '登录失败');
      setBusy(false);
    }
  };

  return (
    <form className="auth-card" onSubmit={submit} data-testid="remote-login" noValidate>
      <div className="auth-brand">
        <BrandMark size={44} />
        <div>
          <h1>subweb</h1>
          <p className="auth-subtitle">Aegisub 风格听译协作平台</p>
        </div>
      </div>
      <p className="auth-hint">使用管理员创建的账号登录以继续。</p>
      <label className="auth-field">
        <span>用户名</span>
        <input
          data-testid="remote-username"
          value={username}
          autoComplete="username"
          autoCapitalize="none"
          spellCheck={false}
          placeholder="例如 admin"
          onChange={(event) => setUsername(event.target.value)}
        />
      </label>
      <label className="auth-field">
        <span>密码</span>
        <span className="auth-password">
          <input
            data-testid="remote-password"
            type={showPassword ? 'text' : 'password'}
            value={password}
            autoComplete="current-password"
            placeholder="输入密码"
            onChange={(event) => setPassword(event.target.value)}
          />
          <button
            type="button"
            className="auth-eye"
            aria-label={showPassword ? '隐藏密码' : '显示密码'}
            aria-pressed={showPassword}
            data-testid="toggle-password"
            onClick={() => setShowPassword((value) => !value)}
          >
            {showPassword ? (
              <svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true">
                <path
                  d="M2 2l12 12M6.6 6.7a2 2 0 0 0 2.7 2.8M4.4 4.7C2.6 5.7 1.4 7.2 1 8c1.2 2.4 3.9 4.5 7 4.5 1 0 2-.2 2.8-.6M7 3.7c.3-.1.7-.1 1-.1 3.1 0 5.8 2.1 7 4.5-.4.8-1.2 1.7-2.3 2.6"
                  stroke="currentColor"
                  fill="none"
                  strokeWidth="1.3"
                  strokeLinecap="round"
                />
              </svg>
            ) : (
              <svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true">
                <path
                  d="M1 8c1.2-2.4 3.9-4.5 7-4.5S13.8 5.6 15 8c-1.2 2.4-3.9 4.5-7 4.5S2.2 10.4 1 8Z"
                  stroke="currentColor"
                  fill="none"
                  strokeWidth="1.3"
                />
                <circle cx="8" cy="8" r="2" fill="currentColor" />
              </svg>
            )}
          </button>
        </span>
      </label>
      {error && (
        <p className="auth-error" role="alert" data-testid="login-error">
          {error}
        </p>
      )}
      <button
        className="btn primary auth-submit"
        disabled={busy || !username.trim() || !password}
        data-testid="login-submit"
      >
        {busy ? (
          <>
            <span className="spin spin-sm" aria-hidden="true" /> 登录中…
          </>
        ) : (
          '登录'
        )}
      </button>
    </form>
  );
}

function GateShell({ children, gallery = false }: { children: React.ReactNode; gallery?: boolean }) {
  return (
    <div className="auth-gate">
      <div className="auth-gate-topbar">
        <ThemeToggle />
      </div>
      <div className={`auth-gate-center${gallery ? ' gallery-center' : ''}`}>{children}</div>
      <p className="auth-footer">subweb · 听译协作 · 深浅主题自动适配系统</p>
    </div>
  );
}

export function AuthGate() {
  const stage = useSessionStore((s) => s.stage);
  const projects = useSessionStore((s) => s.projects);
  const error = useSessionStore((s) => s.error);
  const bootstrap = useSessionStore((s) => s.bootstrap);
  const enterProject = useSessionStore((s) => s.enterProject);
  const deleteProject = useSessionStore((s) => s.deleteProject);
  const dialog = useUiStore((s) => s.dialog);
  const openDialog = useUiStore((s) => s.openDialog);

  return (
    <GateShell gallery={stage === 'choose'}>
      {stage === 'checking' && (
        <div className="auth-card auth-status" data-testid="auth-checking">
          <div className="spin" />
          <p>正在连接服务器…</p>
        </div>
      )}
      {stage === 'login' && <LoginCard onDone={() => void bootstrap()} />}
      {stage === 'choose' && (
        <ProjectGallery
          projects={projects}
          onSelect={enterProject}
          onCreate={() => openDialog('wizard')}
          onRefresh={bootstrap}
          onDelete={async (id) => {
            await deleteProject(id);
          }}
        />
      )}
      {stage === 'error' && (
        <div className="auth-card auth-status" data-testid="auth-error">
          <h1>连接失败</h1>
          <p className="auth-error" role="alert">
            {error}
          </p>
          <div className="auth-actions">
            <button className="btn primary" onClick={() => void bootstrap()}>
              重试
            </button>
          </div>
        </div>
      )}
      {dialog === 'wizard' && <ProjectWizard />}
    </GateShell>
  );
}
