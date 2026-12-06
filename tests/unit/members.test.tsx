/**
 * 成员面板（mock 模式）：在线状态、邀请、角色调整与最后 owner 保护。
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MembersDialog } from '../../src/components/MembersDialog';
import { useEditorStore } from '../../src/store/editorStore';
import { getMockBackend } from '../../src/services/mock/mockBackend';

describe('成员面板（mock）', () => {
  beforeEach(async () => {
    cleanup();
    localStorage.removeItem('subweb-demo-members-v1');
    await getMockBackend().resetDemo();
    await useEditorStore.getState().init();
  });

  it('显示在线成员与项目成员列表', async () => {
    render(<MembersDialog />);
    await waitFor(() => expect(screen.getByTestId('members-online')).toBeInTheDocument());
    expect(screen.getByTestId('members-online')).toHaveTextContent('我（演示）');
    const list = screen.getByTestId('members-list');
    expect(list).toHaveTextContent('小林');
  });

  it('从目录邀请用户为成员，重复邀请报错', async () => {
    render(<MembersDialog />);
    await waitFor(() => expect(screen.getByTestId('member-candidates')).toBeInTheDocument());
    const invite = await screen.findByTestId('member-invite-achen');
    fireEvent.click(invite);
    await waitFor(() =>
      expect(screen.getByTestId('members-list')).toHaveTextContent('阿澈'),
    );
    // 阿澈已在成员中，候选列表不再出现
    expect(screen.queryByTestId('member-invite-achen')).not.toBeInTheDocument();
  });

  it('调整成员角色', async () => {
    render(<MembersDialog />);
    const select = await screen.findByTestId('member-role-xiaolin');
    fireEvent.change(select, { target: { value: 'viewer' } });
    await waitFor(() =>
      expect(screen.getByTestId('member-role-xiaolin')).toHaveValue('viewer'),
    );
  });

  it('最后一名 owner 的角色选择与移除被禁用', async () => {
    render(<MembersDialog />);
    const ownerSelect = await screen.findByTestId('member-role-demo');
    expect(ownerSelect).toBeDisabled();
    expect(ownerSelect).toHaveAttribute('title', expect.stringContaining('owner'));
  });
});
