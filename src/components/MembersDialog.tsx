/**
 * 成员面板：在线状态（presence）、项目成员列表与成员管理。
 *
 * - remote：复用真实成员 API（GET/POST/PATCH/DELETE /projects/{id}/members），
 *   管理员可通过 GET /users 搜索用户；owner 非管理员时用精确用户名邀请；
 * - 最后一名 owner 的保护由服务端强制，前端同时禁用对应控件；
 * - 重复邀请/未知用户/权限错误直接展示服务端错误信息；
 * - mock：本地演示数据（localStorage），明确标注不写入后端；
 * - viewer/editor 只读。
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { DialogShell } from './Dialogs';
import { getRemoteBackend, isRemoteMode } from '../services/service';
import type { RemoteMember, RemoteUserEntry } from '../services/remote/remoteBackend';
import { useEditorStore } from '../store/editorStore';
import { useUiStore } from '../store/uiStore';

type Role = 'owner' | 'editor' | 'viewer';
const ROLE_LABEL: Record<Role, string> = { owner: 'owner', editor: 'editor', viewer: 'viewer' };
const MOCK_MEMBERS_KEY = 'subweb-demo-members-v1';

const MOCK_DIRECTORY: RemoteUserEntry[] = [
  { id: 'user-self', username: 'demo', displayName: '我（演示）', isAdmin: true, status: 'active', createdAt: 0 },
  { id: 'peer-lin', username: 'xiaolin', displayName: '小林', isAdmin: false, status: 'active', createdAt: 0 },
  { id: 'peer-chen', username: 'achen', displayName: '阿澈', isAdmin: false, status: 'active', createdAt: 0 },
];

function loadMockMembers(): RemoteMember[] {
  try {
    const raw = localStorage.getItem(MOCK_MEMBERS_KEY);
    if (raw) return JSON.parse(raw) as RemoteMember[];
  } catch {
    /* ignore */
  }
  return [
    { userId: 'user-self', username: 'demo', displayName: '我（演示）', role: 'owner' },
    { userId: 'peer-lin', username: 'xiaolin', displayName: '小林', role: 'editor' },
  ];
}

function saveMockMembers(members: RemoteMember[]): void {
  try {
    localStorage.setItem(MOCK_MEMBERS_KEY, JSON.stringify(members));
  } catch {
    /* ignore */
  }
}

export function MembersDialog() {
  const closeDialog = useUiStore((s) => s.closeDialog);
  const presence = useEditorStore((s) => s.presence);
  const lines = useEditorStore((s) => s.lines);
  const toast = useEditorStore((s) => s.toast);
  const remote = isRemoteMode();

  const [members, setMembers] = useState<RemoteMember[]>([]);
  const [role, setRole] = useState<Role | null>(remote ? null : 'owner');
  const [directory, setDirectory] = useState<RemoteUserEntry[] | null>(null);
  const [query, setQuery] = useState('');
  const [inviteRole, setInviteRole] = useState<Role>('editor');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const reload = useCallback(async () => {
    if (!remote) {
      setMembers(loadMockMembers());
      return;
    }
    const list = await getRemoteBackend().listMembers();
    setMembers(list);
  }, [remote]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        if (remote) {
          const [projectRole, list, users] = await Promise.all([
            getRemoteBackend().projectRole(),
            getRemoteBackend().listMembers(),
            getRemoteBackend().listUsers().catch(() => null),
          ]);
          if (cancelled) return;
          setRole(projectRole);
          setMembers(list);
          setDirectory(users);
        } else {
          setMembers(loadMockMembers());
          setDirectory(MOCK_DIRECTORY);
        }
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : '成员加载失败');
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [remote]);

  const isOwner = role === 'owner';
  const ownerCount = members.filter((m) => m.role === 'owner').length;
  const memberIds = useMemo(() => new Set(members.map((m) => m.userId)), [members]);
  const candidates = useMemo(() => {
    if (!directory) return [];
    const q = query.trim().toLowerCase();
    return directory
      .filter((user) => !memberIds.has(user.id))
      .filter(
        (user) =>
          !q ||
          user.username.toLowerCase().includes(q) ||
          user.displayName.toLowerCase().includes(q),
      )
      .slice(0, 8);
  }, [directory, memberIds, query]);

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

  const invite = (username: string) => {
    if (!username.trim()) return;
    if (!remote) {
      const user = MOCK_DIRECTORY.find((u) => u.username === username.trim());
      if (!user) {
        setError(`演示目录中没有用户「${username.trim()}」`);
        return;
      }
      if (memberIds.has(user.id)) {
        setError(`「${user.displayName}」已经是项目成员（重复邀请）`);
        return;
      }
      const next = [
        ...members,
        { userId: user.id, username: user.username, displayName: user.displayName, role: inviteRole },
      ];
      saveMockMembers(next);
      setMembers(next);
      toast('success', `已邀请「${user.displayName}」（mock 演示，不写入后端）`);
      return;
    }
    run(() => getRemoteBackend().addMember(username.trim(), inviteRole), `已邀请「${username.trim()}」`);
  };

  const changeRole = (member: RemoteMember, next: Role) => {
    if (member.role === 'owner' && next !== 'owner' && ownerCount <= 1) {
      setError('不能降级最后一名 owner（服务端同样强制此保护）');
      return;
    }
    if (!remote) {
      const nextMembers = members.map((m) => (m.userId === member.userId ? { ...m, role: next } : m));
      saveMockMembers(nextMembers);
      setMembers(nextMembers);
      return;
    }
    run(
      () => getRemoteBackend().updateMemberRole(member.userId, next),
      `已将「${member.displayName}」调整为 ${next}`,
    );
  };

  const remove = (member: RemoteMember) => {
    if (member.role === 'owner' && ownerCount <= 1) {
      setError('不能移除最后一名 owner（服务端同样强制此保护）');
      return;
    }
    if (!window.confirm(`将「${member.displayName}」移出项目？`)) return;
    if (!remote) {
      const nextMembers = members.filter((m) => m.userId !== member.userId);
      saveMockMembers(nextMembers);
      setMembers(nextMembers);
      return;
    }
    run(() => getRemoteBackend().removeMember(member.userId), `已移除「${member.displayName}」`);
  };

  const lineIndex = (lineId: string | null) =>
    lineId ? lines.findIndex((l) => l.id === lineId) + 1 : 0;

  return (
    <DialogShell title="成员与在线状态" wide testId="members-dialog">
      <div className="dialog-body">
        {!remote && (
          <p className="hint warn">
            mock 演示模式：成员变更保存在浏览器 localStorage，不写入后端。
          </p>
        )}
        {error && (
          <p className="hint warn" role="alert" data-testid="members-error">
            {error}
          </p>
        )}
        <h3>在线成员</h3>
        <div className="member-online" data-testid="members-online">
          {presence.length === 0 && <p className="hint">暂无在线成员。</p>}
          {presence.map((user) => (
            <div className="member-row" key={user.id}>
              <span className="presence-chip" style={{ background: user.color }}>
                {user.name.slice(0, 1)}
              </span>
              <span className="member-name">
                {user.name}
                {user.isSelf ? '（我）' : ''}
              </span>
              <span className="hint">
                {user.editingLineId
                  ? `正在编辑第 ${lineIndex(user.editingLineId)} 行`
                  : '在线'}
              </span>
            </div>
          ))}
        </div>

        <h3>项目成员</h3>
        {!isOwner && (
          <p className="hint" data-testid="members-readonly">
            当前角色：{role ?? '加载中…'}。仅 owner/管理员可以邀请、调整角色或移除成员。
          </p>
        )}
        <div className="member-list" data-testid="members-list">
          {members.map((member) => {
            const lastOwner = member.role === 'owner' && ownerCount <= 1;
            return (
              <div className="member-row" key={member.userId}>
                <span className="member-name">
                  {member.displayName}
                  <span className="hint"> @{member.username}</span>
                </span>
                {isOwner ? (
                  <>
                    <select
                      value={member.role}
                      disabled={busy || lastOwner}
                      title={lastOwner ? '最后一名 owner 不能降级' : '修改角色'}
                      data-testid={`member-role-${member.username}`}
                      onChange={(event) => changeRole(member, event.target.value as Role)}
                    >
                      {(['owner', 'editor', 'viewer'] as const).map((value) => (
                        <option key={value} value={value}>
                          {ROLE_LABEL[value]}
                        </option>
                      ))}
                    </select>
                    <button
                      className="btn"
                      disabled={busy || lastOwner}
                      title={lastOwner ? '最后一名 owner 不能移除' : '移出项目'}
                      onClick={() => remove(member)}
                    >
                      移除
                    </button>
                  </>
                ) : (
                  <span className="hw-badge hw-unknown">{member.role}</span>
                )}
              </div>
            );
          })}
        </div>

        {isOwner && (
          <>
            <h3>邀请成员</h3>
            <div className="form-row">
              <label>搜索用户</label>
              <input
                value={query}
                placeholder={directory ? '按用户名或显示名搜索…' : '输入精确用户名'}
                data-testid="member-search"
                onChange={(event) => setQuery(event.target.value)}
              />
              <select
                value={inviteRole}
                aria-label="邀请角色"
                onChange={(event) => setInviteRole(event.target.value as Role)}
              >
                {(['editor', 'viewer', 'owner'] as const).map((value) => (
                  <option key={value} value={value}>
                    {value}
                  </option>
                ))}
              </select>
              {!directory && (
                <button
                  className="btn primary"
                  disabled={busy || !query.trim()}
                  onClick={() => invite(query)}
                >
                  邀请
                </button>
              )}
            </div>
            {!directory && remote && (
              <p className="hint">
                用户目录搜索仅管理员可用；owner 可输入精确用户名邀请（后端交接项：允许
                owner 搜索用户目录）。
              </p>
            )}
            {directory && (
              <div className="member-candidates" data-testid="member-candidates">
                {candidates.length === 0 && <p className="hint">没有可邀请的匹配用户。</p>}
                {candidates.map((user) => (
                  <div className="member-row" key={user.id}>
                    <span className="member-name">
                      {user.displayName}
                      <span className="hint"> @{user.username}</span>
                    </span>
                    <button
                      className="btn"
                      disabled={busy}
                      data-testid={`member-invite-${user.username}`}
                      onClick={() => invite(user.username)}
                    >
                      邀请为 {inviteRole}
                    </button>
                  </div>
                ))}
              </div>
            )}
          </>
        )}
      </div>
      <div className="dialog-footer">
        <button className="btn primary" onClick={closeDialog}>
          关闭
        </button>
      </div>
    </DialogShell>
  );
}
