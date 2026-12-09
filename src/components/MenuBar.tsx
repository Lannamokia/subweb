/**
 * 顶部中文菜单栏（文件/编辑/字幕/时间轴/视频/音频/自动化/查看/帮助）。
 * 菜单项来自命令注册表；未实现的自动化项明确禁用，竖排文字由命令注册表提供。
 * 右侧为用户区：主题切换、当前用户与退出登录入口。
 */
import { useEffect, useRef, useState } from 'react';
import { allCommands, runCommand, type Command } from '../store/commands';
import { useEditorStore } from '../store/editorStore';
import { useUiStore } from '../store/uiStore';
import { getRemoteBackend, isRemoteMode } from '../services/service';
import { ThemeToggle } from './AuthGate';

const MENUS = ['文件', '编辑', '字幕', '时间轴', '视频', '音频', '自动化', '查看', '帮助'];

/** 未实现项：明确禁用而不是无响应按钮 */
const DISABLED_ITEMS: Record<string, string[]> = {
  自动化: ['自动化管理器（Lua，后续版本）', '应用其他自动化脚本（后续版本）'],
  文件: [],
  编辑: [],
};

function UserMenu() {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const remote = isRemoteMode();
  const user = remote ? getRemoteBackend().cachedUser() : null;
  const name = remote ? (user?.displayName ?? '…') : '演示用户';
  const isAdmin = remote ? !!user?.isAdmin : true; // mock 演示视为管理员

  useEffect(() => {
    if (!open) return;
    const close = (event: MouseEvent) => {
      if (ref.current && !ref.current.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setOpen(false);
      }
    };
    window.addEventListener('mousedown', close);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('mousedown', close);
      window.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const item = (cmdId: string, label: string) => (
    <button
      className="dd-item"
      onClick={() => {
        setOpen(false);
        runCommand(cmdId);
      }}
    >
      <span>{label}</span>
    </button>
  );

  return (
    <div className="user-menu" ref={ref}>
      <button
        className="user-chip"
        data-testid="user-menu-button"
        title={remote ? `当前用户：${name}` : 'mock 演示用户'}
        onClick={() => setOpen((value) => !value)}
      >
        <span className="user-avatar" aria-hidden="true">
          {name.slice(0, 1).toUpperCase()}
        </span>
        <span className="user-name">{name}</span>
      </button>
      {open && (
        <div className="menu-dropdown user-dropdown" role="menu" data-hotkey-scope="menu">
          {item('project.hardware', '转码硬件后端…')}
          {item('project.members', '成员与在线状态…')}
          {isAdmin && (
            <button
              className="dd-item"
              data-testid="user-menu-global-settings"
              onClick={() => {
                setOpen(false);
                useUiStore.getState().openGlobalSettings();
              }}
            >
              <span>全局设置（管理员）…</span>
            </button>
          )}
          <div className="dd-sep" />
          {item('session.logout', remote ? '退出登录' : '退出登录（重置演示）')}
        </div>
      )}
    </div>
  );
}

export function MenuBar() {
  const [open, setOpen] = useState<string | null>(null);
  const barRef = useRef<HTMLDivElement>(null);
  const meta = useEditorStore((s) => s.meta);

  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => {
      if (barRef.current && !barRef.current.contains(e.target as Node)) setOpen(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setOpen(null);
      }
    };
    window.addEventListener('mousedown', close);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('mousedown', close);
      window.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const commandsByMenu = new Map<string, Command[]>();
  for (const cmd of allCommands()) {
    if (!cmd.menu?.length) continue;
    const m = cmd.menu[0];
    if (!commandsByMenu.has(m)) commandsByMenu.set(m, []);
    commandsByMenu.get(m)!.push(cmd);
  }

  return (
    <div className="menu-bar" ref={barRef} role="menubar">
      <span className="app-title">{meta?.name ?? 'subweb'}</span>
      {MENUS.map((menu) => {
        const items = commandsByMenu.get(menu) ?? [];
        const disabled = DISABLED_ITEMS[menu] ?? [];
        return (
          <div className={`menu-item ${open === menu ? 'open' : ''}`} key={menu}>
            <button
              onClick={() => setOpen(open === menu ? null : menu)}
              onMouseEnter={() => open && setOpen(menu)}
            >
              {menu}
            </button>
            {open === menu && (
              <div className="menu-dropdown" role="menu" data-hotkey-scope="menu">
                {items.map((cmd) => (
                  <button
                    key={cmd.id}
                    className="dd-item"
                    disabled={cmd.enabled ? !cmd.enabled() : false}
                    onClick={() => {
                      setOpen(null);
                      cmd.run();
                    }}
                  >
                    <span>{cmd.label}</span>
                    {cmd.keys?.length ? <span className="dd-key">{cmd.keys[0]}</span> : null}
                  </button>
                ))}
                {disabled.map((label) => (
                  <button key={label} className="dd-item" disabled title="首版未实现（规划第 1 节）">
                    <span>{label}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        );
      })}
      <div className="menu-bar-right">
        <ThemeToggle />
        <UserMenu />
      </div>
    </div>
  );
}
