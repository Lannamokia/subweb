/**
 * 统一弹窗外壳 DialogShell：Escape/遮罩关闭、焦点进入与返回、aria 语义。
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { DialogShell, FindReplaceDialog } from '../../src/components/Dialogs';
import { useUiStore } from '../../src/store/uiStore';
import { useEditorStore } from '../../src/store/editorStore';
import { getMockBackend } from '../../src/services/mock/mockBackend';

describe('DialogShell 统一弹窗', () => {
  beforeEach(() => {
    cleanup();
    useUiStore.setState({ dialog: null, findReplace: false });
  });

  it('渲染标题与 aria 语义', () => {
    render(
      <DialogShell title="测试弹窗">
        <div className="dialog-body">内容</div>
      </DialogShell>,
    );
    const dialog = screen.getByRole('dialog', { name: '测试弹窗' });
    expect(dialog).toBeInTheDocument();
    expect(dialog).toHaveAttribute('aria-modal', 'true');
  });

  it('Escape 关闭并清除 uiStore 对话框状态', () => {
    useUiStore.setState({ dialog: 'about' });
    render(
      <DialogShell title="测试弹窗">
        <div className="dialog-body">内容</div>
      </DialogShell>,
    );
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(useUiStore.getState().dialog).toBeNull();
  });

  it('点击遮罩关闭，点击内容不关闭', () => {
    useUiStore.setState({ dialog: 'about' });
    const { container } = render(
      <DialogShell title="测试弹窗">
        <div className="dialog-body">内容</div>
      </DialogShell>,
    );
    fireEvent.mouseDown(screen.getByRole('dialog'));
    expect(useUiStore.getState().dialog).toBe('about');
    fireEvent.mouseDown(container.querySelector('.dialog-backdrop')!);
    expect(useUiStore.getState().dialog).toBeNull();
  });

  it('打开时焦点进入弹窗，关闭后焦点返回触发元素', () => {
    const trigger = document.createElement('button');
    document.body.appendChild(trigger);
    trigger.focus();
    useUiStore.setState({ dialog: 'about' });
    const { unmount } = render(
      <DialogShell title="测试弹窗">
        <div className="dialog-body">
          <input aria-label="输入" />
        </div>
      </DialogShell>,
    );
    expect(document.activeElement).toBe(screen.getByLabelText('输入'));
    unmount();
    expect(document.activeElement).toBe(trigger);
    trigger.remove();
  });

  it('查找替换对话框：data-autofocus 输入框获得焦点', async () => {
    await getMockBackend().resetDemo();
    await useEditorStore.getState().init();
    useUiStore.setState({ dialog: 'find' });
    render(<FindReplaceDialog />);
    expect(document.activeElement).toBe(screen.getByLabelText('查找'));
  });
});
