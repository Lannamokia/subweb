/**
 * 全局设置（仅全局管理员）：完整页面级工作区，不是小对话框。
 *
 * 标签页：用户管理（真实 /api/users）｜ 转码硬件后端 ｜ 转码档位 ｜ 对象存储。
 * 硬件与档位复用与弹窗相同的 Panel 组件，全局只有一份状态来源（服务端）。
 * 非管理员没有入口；通过 #/settings 直接访问时显示安全提示而不是内容。
 * 与项目级权限（owner 的成员/字体/安全设置）边界清晰：这里只管全局资源。
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { getRemoteBackend, isRemoteMode } from '../services/service';
import type { RemoteUserEntry } from '../services/remote/remoteBackend';
import { HardwarePanel } from './HardwareDialog';
import { ProfilesPanel } from './ProfilesDialog';
import { ThemeToggle } from './AuthGate';
import { useEditorStore } from '../store/editorStore';
import { useUiStore } from '../store/uiStore';
import {
  getMockStorageSettings,
  getMockStorageTestResult,
  saveMockStorageSettings,
  STORAGE_DEPLOY_NOTES,
  StorageUnsupportedError,
  validateStorageSettings,
  type ObjectStorageSettings,
  type ObjectStorageSettingsInput,
  type StorageTestResult,
} from '../services/storage';

type SettingsTab = 'users' | 'hardware' | 'profiles' | 'storage';

const TABS: { id: SettingsTab; label: string }[] = [
  { id: 'users', label: '用户管理' },
  { id: 'hardware', label: '转码硬件后端' },
  { id: 'profiles', label: '转码档位' },
  { id: 'storage', label: '对象存储' },
];

const MOCK_USERS_KEY = 'subweb-demo-users-v1';

function loadMockUsers(): RemoteUserEntry[] {
  try {
    const raw = localStorage.getItem(MOCK_USERS_KEY);
    if (raw) return JSON.parse(raw) as RemoteUserEntry[];
  } catch {
    /* ignore */
  }
  return [
    { id: 'user-self', username: 'demo', displayName: '我（演示）', isAdmin: true, status: 'active', createdAt: Date.now() - 86400_000 },
    { id: 'peer-lin', username: 'xiaolin', displayName: '小林', isAdmin: false, status: 'active', createdAt: Date.now() - 3600_000 },
  ];
}

function formatTime(ms: number): string {
  try {
    return new Date(ms).toLocaleString('zh-CN', { hour12: false });
  } catch {
    return String(ms);
  }
}

/** 用户管理：真实 GET/POST /api/users、PATCH /api/users/{id}（mock 为演示数据） */
function UsersPanel() {
  const remote = isRemoteMode();
  const toast = useEditorStore((s) => s.toast);
  const [users, setUsers] = useState<RemoteUserEntry[]>([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [query, setQuery] = useState('');
  const [creating, setCreating] = useState(false);
  const [form, setForm] = useState({ username: '', displayName: '', password: '', isAdmin: false });
  const [resetTarget, setResetTarget] = useState<string | null>(null);
  const [resetPassword, setResetPassword] = useState('');
  const [selfId, setSelfId] = useState<string | null>(remote ? null : 'user-self');

  const reload = useCallback(async () => {
    if (!remote) {
      setUsers(loadMockUsers());
      return;
    }
    const backend = getRemoteBackend();
    const [list, me] = await Promise.all([backend.listUsers(), backend.me()]);
    setSelfId(me?.id ?? backend.currentUserId());
    if (list === null) {
      setError('当前账号不是全局管理员，无法访问用户目录。');
      return;
    }
    setUsers(list);
  }, [remote]);

  useEffect(() => {
    void reload().catch((err: unknown) =>
      setError(err instanceof Error ? err.message : '用户列表加载失败'),
    );
  }, [reload]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return users;
    return users.filter(
      (user) =>
        user.username.toLowerCase().includes(q) || user.displayName.toLowerCase().includes(q),
    );
  }, [users, query]);

  const activeAdmins = users.filter((u) => u.isAdmin && u.status === 'active').length;

  const run = (action: () => Promise<void>, success: string) => {
    setBusy(true);
    setError('');
    void action()
      .then(async () => {
        await reload();
        toast('success', success);
      })
      .catch((err: unknown) => setError(err instanceof Error ? err.message : '操作失败'))
      .finally(() => setBusy(false));
  };

  const mockUpdate = (id: string, patch: Partial<RemoteUserEntry>) => {
    const next = users.map((user) => (user.id === id ? { ...user, ...patch } : user));
    setUsers(next);
    try {
      localStorage.setItem(MOCK_USERS_KEY, JSON.stringify(next));
    } catch {
      /* ignore */
    }
  };

  const create = () => {
    if (!remote) {
      if (users.some((user) => user.username === form.username.trim())) {
        setError(`用户名「${form.username.trim()}」已存在`);
        return;
      }
      const next = [
        ...users,
        {
          id: `user-${Date.now()}`,
          username: form.username.trim(),
          displayName: form.displayName.trim() || form.username.trim(),
          isAdmin: form.isAdmin,
          status: 'active',
          createdAt: Date.now(),
        },
      ];
      setUsers(next);
      try {
        localStorage.setItem(MOCK_USERS_KEY, JSON.stringify(next));
      } catch {
        /* ignore */
      }
      setCreating(false);
      setForm({ username: '', displayName: '', password: '', isAdmin: false });
      toast('success', '用户已创建（mock 演示，不写入后端）');
      return;
    }
    run(async () => {
      await getRemoteBackend().createUser({
        username: form.username.trim(),
        displayName: form.displayName.trim() || form.username.trim(),
        password: form.password,
        isAdmin: form.isAdmin,
      });
      setCreating(false);
      setForm({ username: '', displayName: '', password: '', isAdmin: false });
    }, '用户已创建');
  };

  const toggleStatus = (user: RemoteUserEntry) => {
    const next = user.status === 'active' ? 'disabled' : 'active';
    if (
      user.isAdmin &&
      user.status === 'active' &&
      next === 'disabled' &&
      activeAdmins <= 1
    ) {
      setError('不能禁用最后一名可用管理员（服务端同样强制此保护）');
      return;
    }
    if (!window.confirm(`确定${next === 'disabled' ? '禁用' : '启用'}「${user.displayName}」？`)) return;
    if (!remote) {
      mockUpdate(user.id, { status: next });
      return;
    }
    run(() => getRemoteBackend().updateUser(user.id, { status: next }), '状态已更新');
  };

  const toggleAdmin = (user: RemoteUserEntry) => {
    if (user.isAdmin && user.status === 'active' && activeAdmins <= 1) {
      setError('不能撤销最后一名可用管理员（服务端同样强制此保护）');
      return;
    }
    if (!remote) {
      mockUpdate(user.id, { isAdmin: !user.isAdmin });
      return;
    }
    run(
      () => getRemoteBackend().updateUser(user.id, { isAdmin: !user.isAdmin }),
      user.isAdmin ? '已撤销管理员' : '已授予管理员',
    );
  };

  const resetPw = (user: RemoteUserEntry) => {
    if (resetPassword.length < 8) {
      setError('新密码至少 8 个字符');
      return;
    }
    if (!remote) {
      setResetTarget(null);
      setResetPassword('');
      toast('success', `已重置「${user.displayName}」的密码（mock 演示）`);
      return;
    }
    run(async () => {
      await getRemoteBackend().updateUser(user.id, { password: resetPassword });
      setResetTarget(null);
      setResetPassword('');
    }, `已重置「${user.displayName}」的密码`);
  };

  const removeUser = (user: RemoteUserEntry) => {
    if (user.id === selfId) {
      setError('不能删除当前登录账号；请让另一位管理员操作。');
      return;
    }
    if (user.isAdmin && user.status === 'active' && activeAdmins <= 1) {
      setError('不能删除最后一名可用管理员（服务端同样强制此保护）');
      return;
    }
    const confirmed = window.confirm(
      `确定永久删除用户「${user.displayName}（${user.username}）」？\n\n` +
        '该账号将立即退出所有会话且无法再次登录。项目与历史记录会保留，' +
        '其项目成员关系会被移除；若其为项目唯一 owner，将转交给当前管理员。',
    );
    if (!confirmed) return;
    if (!remote) {
      const next = users.filter((entry) => entry.id !== user.id);
      setUsers(next);
      if (resetTarget === user.id) {
        setResetTarget(null);
        setResetPassword('');
      }
      try {
        localStorage.setItem(MOCK_USERS_KEY, JSON.stringify(next));
      } catch {
        /* ignore */
      }
      toast('success', `已删除「${user.displayName}」（mock 演示）`);
      return;
    }
    run(() => getRemoteBackend().deleteUser(user.id), `已删除「${user.displayName}」`);
  };

  return (
    <section data-testid="users-panel">
      {!remote && (
        <p className="hint warn">mock 演示模式：用户变更保存在浏览器 localStorage，不写入后端。</p>
      )}
      {error && (
        <p className="hint warn" role="alert" data-testid="users-error">
          {error}
        </p>
      )}
      <div className="form-row users-toolbar">
        <label>搜索</label>
        <input
          value={query}
          placeholder="按用户名或显示名筛选…"
          data-testid="users-search"
          onChange={(event) => setQuery(event.target.value)}
        />
        <button className="btn primary" onClick={() => setCreating((v) => !v)} data-testid="user-create-toggle">
          {creating ? '收起' : '创建用户'}
        </button>
      </div>
      {creating && (
        <div className="user-create-form" data-testid="user-create-form">
          <div className="style-grid">
            <label>
              <span>用户名（3–64 位字母数字._-）</span>
              <input
                value={form.username}
                data-testid="user-create-username"
                onChange={(event) => setForm((f) => ({ ...f, username: event.target.value }))}
              />
            </label>
            <label>
              <span>显示名</span>
              <input
                value={form.displayName}
                onChange={(event) => setForm((f) => ({ ...f, displayName: event.target.value }))}
              />
            </label>
            <label>
              <span>初始密码（至少 8 位）</span>
              <input
                type="password"
                value={form.password}
                autoComplete="new-password"
                data-testid="user-create-password"
                onChange={(event) => setForm((f) => ({ ...f, password: event.target.value }))}
              />
            </label>
            <label className="check-inline" style={{ alignSelf: 'end' }}>
              <input
                type="checkbox"
                checked={form.isAdmin}
                onChange={(event) => setForm((f) => ({ ...f, isAdmin: event.target.checked }))}
              />
              授予管理员
            </label>
          </div>
          <button
            className="btn primary"
            disabled={busy || form.username.trim().length < 3 || form.password.length < 8}
            data-testid="user-create-submit"
            onClick={create}
          >
            创建
          </button>
        </div>
      )}
      <div className="audit-table users-table" data-testid="users-table">
        <table className="preview-table">
          <thead>
            <tr>
              <th>用户名</th>
              <th>显示名</th>
              <th>角色</th>
              <th>状态</th>
              <th>创建时间</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            {filtered.length === 0 ? (
              <tr>
                <td colSpan={6}>没有匹配的用户。</td>
              </tr>
            ) : (
              filtered.map((user) => (
                <tr key={user.id} data-testid={`user-row-${user.username}`}>
                  <td className="mono">{user.username}</td>
                  <td>{user.displayName}</td>
                  <td>{user.isAdmin ? <span className="hw-badge hw-used">管理员</span> : '用户'}</td>
                  <td>
                    {user.status === 'active' ? (
                      <span className="hw-badge hw-ok">正常</span>
                    ) : (
                      <span className="hw-badge hw-fail">已禁用</span>
                    )}
                  </td>
                  <td>{formatTime(user.createdAt)}</td>
                  <td>
                    <div className="user-actions">
                      <button className="btn" disabled={busy} onClick={() => toggleStatus(user)}>
                        {user.status === 'active' ? '禁用' : '启用'}
                      </button>
                      <button
                        className="btn"
                        disabled={busy}
                        onClick={() => {
                          setResetTarget(resetTarget === user.id ? null : user.id);
                          setResetPassword('');
                        }}
                      >
                        重置密码
                      </button>
                      <button className="btn" disabled={busy} onClick={() => toggleAdmin(user)}>
                        {user.isAdmin ? '撤销管理员' : '授予管理员'}
                      </button>
                      <button
                        className="btn danger"
                        disabled={busy || user.id === selfId}
                        title={
                          user.id === selfId
                            ? '不能删除当前登录账号；请让另一位管理员操作'
                            : `永久删除「${user.username}」`
                        }
                        data-testid={`user-delete-${user.username}`}
                        onClick={() => removeUser(user)}
                      >
                        删除
                      </button>
                    </div>
                    {resetTarget === user.id && (
                      <div className="user-reset-row">
                        <input
                          type="password"
                          placeholder="新密码（至少 8 位）"
                          autoComplete="new-password"
                          value={resetPassword}
                          data-testid={`user-reset-input-${user.username}`}
                          onChange={(event) => setResetPassword(event.target.value)}
                        />
                        <button
                          className="btn primary"
                          disabled={busy || resetPassword.length < 8}
                          data-testid={`user-reset-submit-${user.username}`}
                          onClick={() => resetPw(user)}
                        >
                          确认重置
                        </button>
                      </div>
                    )}
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
      <p className="hint">
        全局用户管理 ≠ 项目成员管理：这里创建/禁用/删除账号、重置密码与授予管理员；
        删除会立即注销该账号并移除项目成员关系，但保留项目与历史记录。
        项目内的角色（owner/editor/viewer）在“成员与在线状态”面板维护。
      </p>
    </section>
  );
}

/** 对象存储设置（S3 兼容；secret write-only；测试连接；部署指导） */
function StoragePanel() {
  const remote = isRemoteMode();
  const toast = useEditorStore((s) => s.toast);
  const [settings, setSettings] = useState<ObjectStorageSettingsInput | null>(null);
  const [secretSet, setSecretSet] = useState(false);
  const [unsupported, setUnsupported] = useState(false);
  const [error, setError] = useState('');
  const [warnings, setWarnings] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [testResult, setTestResult] = useState<StorageTestResult | null>(null);

  const apply = useCallback((next: ObjectStorageSettings) => {
    const { secretSet: set, ...rest } = next;
    setSettings({ ...rest, secretAccessKey: '' });
    setSecretSet(set);
  }, []);

  useEffect(() => {
    if (!remote) {
      apply(getMockStorageSettings());
      return;
    }
    let cancelled = false;
    void getRemoteBackend()
      .getStorageSettings()
      .then((next) => {
        if (!cancelled) apply(next);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        if (err instanceof StorageUnsupportedError) {
          setUnsupported(true);
          // 仍展示表单结构（只读），让管理员了解契约
          apply({
            enabled: false,
            endpoint: '',
            region: '',
            bucket: '',
            pathStyle: true,
            accessKeyId: '',
            secretSet: false,
            prefix: '',
            privateBucket: true,
            cdnBaseUrl: '',
          });
        } else {
          setError(err instanceof Error ? err.message : '对象存储设置加载失败');
        }
      });
    return () => {
      cancelled = true;
    };
  }, [remote, apply]);

  const patch = (p: Partial<ObjectStorageSettingsInput>) =>
    setSettings((current) => (current ? { ...current, ...p } : current));

  const validate = (): boolean => {
    if (!settings) return false;
    const result = validateStorageSettings(settings);
    setWarnings([...result.errors, ...result.warnings]);
    return result.ok;
  };

  const save = () => {
    if (!settings || !validate()) return;
    setBusy(true);
    setError('');
    const input: ObjectStorageSettingsInput = {
      ...settings,
      secretAccessKey: settings.secretAccessKey?.trim() ? settings.secretAccessKey : undefined,
    };
    const done = (next: ObjectStorageSettings) => {
      apply(next);
      toast('success', '对象存储设置已保存');
    };
    if (!remote) {
      done(saveMockStorageSettings(input));
      setBusy(false);
      return;
    }
    void getRemoteBackend()
      .saveStorageSettings(input)
      .then(done)
      .catch((err: unknown) => {
        if (err instanceof StorageUnsupportedError) setUnsupported(true);
        else setError(err instanceof Error ? err.message : '保存失败');
      })
      .finally(() => setBusy(false));
  };

  const test = () => {
    if (!settings || !validate()) return;
    setBusy(true);
    setError('');
    setTestResult(null);
    const finish = (result: StorageTestResult) => {
      setTestResult(result);
      setBusy(false);
    };
    if (!remote) {
      finish(getMockStorageTestResult());
      return;
    }
    void getRemoteBackend()
      .testStorageConnection()
      .then(finish)
      .catch((err: unknown) => {
        if (err instanceof StorageUnsupportedError) setUnsupported(true);
        else setError(err instanceof Error ? err.message : '测试连接失败');
        setBusy(false);
      });
  };

  if (!settings) return <p className="hint">加载中…</p>;
  // remote 未实现接口时表单只读（契约预览）；mock 演示可编辑
  const readOnly = remote && unsupported;

  return (
    <section data-testid="storage-panel">
      {!remote && (
        <p className="hint warn" data-testid="storage-mock-banner">
          mock 演示模式：设置保存在浏览器 localStorage，测试连接不触碰真实 S3。
        </p>
      )}
      {unsupported && (
        <div className="hw-unsupported" data-testid="storage-unsupported">
          <strong>后端尚未提供对象存储接口。</strong>
          <p className="hint">
            当前 Rust 服务还没有 <code>/api/admin/storage</code> 等端点；以下为契约预览
            （只读）。接口形状见 <code>docs/FRONTEND_BACKEND_HANDOFF.md</code>。
          </p>
        </div>
      )}
      {error && (
        <p className="hint warn" role="alert">
          {error}
        </p>
      )}
      <div className="style-grid storage-grid">
        <label>
          <span>Endpoint（S3 兼容，建议 HTTPS）</span>
          <input
            value={settings.endpoint}
            disabled={readOnly}
            placeholder="https://s3.example.com"
            data-testid="storage-endpoint"
            onChange={(event) => patch({ endpoint: event.target.value })}
          />
        </label>
        <label>
          <span>Region</span>
          <input
            value={settings.region}
            disabled={readOnly}
            placeholder="us-east-1"
            onChange={(event) => patch({ region: event.target.value })}
          />
        </label>
        <label>
          <span>Bucket</span>
          <input
            value={settings.bucket}
            disabled={readOnly}
            data-testid="storage-bucket"
            onChange={(event) => patch({ bucket: event.target.value })}
          />
        </label>
        <label>
          <span>路径前缀</span>
          <input
            value={settings.prefix}
            disabled={readOnly}
            placeholder="subweb/"
            onChange={(event) => patch({ prefix: event.target.value })}
          />
        </label>
        <label>
          <span>Access Key ID</span>
          <input
            value={settings.accessKeyId}
            disabled={readOnly}
            autoComplete="off"
            onChange={(event) => patch({ accessKeyId: event.target.value })}
          />
        </label>
        <label>
          <span>Secret Access Key（write-only，不回显）</span>
          <input
            type="password"
            value={settings.secretAccessKey ?? ''}
            disabled={readOnly}
            autoComplete="new-password"
            placeholder={secretSet ? '已保存；输入新值以更换' : '尚未保存'}
            data-testid="storage-secret"
            onChange={(event) => patch({ secretAccessKey: event.target.value })}
          />
        </label>
        <label>
          <span>CDN / 自定义媒体 base URL（可空）</span>
          <input
            value={settings.cdnBaseUrl}
            disabled={readOnly}
            placeholder="https://cdn.example.com/media/"
            onChange={(event) => patch({ cdnBaseUrl: event.target.value })}
          />
        </label>
      </div>
      <div className="style-flags">
        <label className="check-inline">
          <input
            type="checkbox"
            checked={settings.pathStyle}
            disabled={readOnly}
            onChange={(event) => patch({ pathStyle: event.target.checked })}
          />
          path-style（MinIO 等）
        </label>
        <label className="check-inline">
          <input
            type="checkbox"
            checked={settings.privateBucket}
            disabled={readOnly}
            onChange={(event) => patch({ privateBucket: event.target.checked })}
          />
          私有 bucket（播放走签名 URL / CDN 鉴权）
        </label>
        <label className="check-inline">
          <input
            type="checkbox"
            checked={settings.enabled}
            disabled={readOnly}
            data-testid="storage-enabled"
            onChange={(event) => patch({ enabled: event.target.checked })}
          />
          允许项目使用对象存储
        </label>
      </div>
      {warnings.length > 0 && (
        <div className="hint warn" data-testid="storage-validation">
          {warnings.map((warning) => (
            <p key={warning}>⚠ {warning}</p>
          ))}
        </div>
      )}
      {!readOnly && (
        <div className="profile-actions">
          <button className="btn" disabled={busy} data-testid="storage-test" onClick={test}>
            {busy ? '处理中…' : '测试连接'}
          </button>
          <button className="btn primary" disabled={busy} data-testid="storage-save" onClick={save}>
            保存设置
          </button>
        </div>
      )}
      {testResult && (
        <div className="security-result" data-testid="storage-test-result">
          <p>
            <strong>{testResult.ok ? '连接成功' : '连接失败'}</strong>
            {testResult.latencyMs !== null ? ` · ${testResult.latencyMs}ms` : ''}
            {testResult.bucketReachable !== null
              ? ` · bucket ${testResult.bucketReachable ? '可达' : '不可达'}`
              : ''}
          </p>
          <p className="hint">{testResult.message}</p>
          {testResult.source === 'mock-demo' && (
            <p className="hint warn">演示结果：未连接真实 S3。</p>
          )}
        </div>
      )}
      <h3>部署与浏览器直传须知</h3>
      <ul className="hint storage-notes">
        {STORAGE_DEPLOY_NOTES.map((note) => (
          <li key={note}>{note}</li>
        ))}
      </ul>
    </section>
  );
}

export function GlobalSettingsPage() {
  const close = useUiStore((s) => s.closeGlobalSettings);
  const remote = isRemoteMode();
  // mock 演示视为管理员；remote 以会话用户为准
  const [admin, setAdmin] = useState<boolean | null>(remote ? null : true);
  const [tab, setTab] = useState<SettingsTab>('users');

  useEffect(() => {
    if (!remote) return;
    let cancelled = false;
    void getRemoteBackend()
      .me()
      .then((user) => {
        if (!cancelled) setAdmin(!!user?.isAdmin);
      })
      .catch(() => {
        if (!cancelled) setAdmin(false);
      });
    return () => {
      cancelled = true;
    };
  }, [remote]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        close();
      }
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [close]);

  return (
    <div
      className="global-settings"
      data-testid="global-settings"
      data-hotkey-scope="dialog"
      role="dialog"
      aria-modal="true"
      aria-label="全局设置"
    >
      <header className="global-settings-header">
        <h1>全局设置</h1>
        <span className="hint">仅全局管理员 · 与项目级成员/安全设置相互独立</span>
        <div className="global-settings-header-right">
          <ThemeToggle />
          <button className="btn" onClick={close} data-testid="global-settings-close">
            返回编辑器
          </button>
        </div>
      </header>
      {admin === null ? (
        <div className="global-settings-denied">
          <div className="spin" />
          <p>正在确认权限…</p>
        </div>
      ) : !admin ? (
        <div className="global-settings-denied" data-testid="global-settings-denied">
          <h2>无权访问</h2>
          <p className="hint">
            全局设置仅对全局管理员开放。项目 owner/editor/viewer
            请在项目内使用成员、字体与安全设置；如需权限请联系管理员。
          </p>
          <button className="btn primary" onClick={close}>
            返回编辑器
          </button>
        </div>
      ) : (
        <div className="global-settings-body">
          <nav className="global-settings-nav" role="tablist" aria-label="全局设置分类">
            {TABS.map((item) => (
              <button
                key={item.id}
                role="tab"
                aria-selected={tab === item.id}
                className={`global-settings-tab${tab === item.id ? ' active' : ''}`}
                data-testid={`settings-tab-${item.id}`}
                onClick={() => setTab(item.id)}
              >
                {item.label}
              </button>
            ))}
          </nav>
          <main className="global-settings-content">
            {tab === 'users' && <UsersPanel />}
            {tab === 'hardware' && <HardwarePanel />}
            {tab === 'profiles' && <ProfilesPanel />}
            {tab === 'storage' && <StoragePanel />}
          </main>
        </div>
      )}
    </div>
  );
}
