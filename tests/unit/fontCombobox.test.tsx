import { useState } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { FontFamilyCombobox } from '../../src/components/StylesDialog';

function Harness({
  options = ['SubwebGlyph', 'SubwebOtherSans', 'SubwebTestSans'],
  disabled = false,
  loading = false,
  error = '',
}: {
  options?: string[];
  disabled?: boolean;
  loading?: boolean;
  error?: string;
}) {
  const [value, setValue] = useState('Arial');
  return (
    <>
      <FontFamilyCombobox
        value={value}
        options={options}
        disabled={disabled}
        loading={loading}
        error={error}
        onChange={setValue}
      />
      <output data-testid="current-font">{value}</output>
    </>
  );
}

describe('样式字体 combobox', () => {
  afterEach(() => cleanup());

  it('点击下拉展示并选择项目字体', () => {
    render(<Harness />);
    fireEvent.click(screen.getByTestId('font-combobox-toggle'));
    expect(screen.getByTestId('font-options')).toBeInTheDocument();
    expect(screen.getAllByTestId('font-option')).toHaveLength(3);
    fireEvent.click(screen.getByRole('option', { name: /SubwebOtherSans/ }));
    expect(screen.getByTestId('current-font')).toHaveTextContent('SubwebOtherSans');
    expect(screen.queryByTestId('font-options')).not.toBeInTheDocument();
  });

  it('输入过滤后键盘上下 + Enter 选择，Escape 关闭', () => {
    render(<Harness />);
    const input = screen.getByTestId('font-family-input');
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: 'Other' } });
    expect(screen.getAllByTestId('font-option')).toHaveLength(1);
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(screen.getByTestId('current-font')).toHaveTextContent('SubwebOtherSans');

    fireEvent.focus(input);
    expect(screen.getByTestId('font-options')).toBeInTheDocument();
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(screen.queryByTestId('font-options')).not.toBeInTheDocument();
  });

  it('点击外部关闭，选项选中态和手动输入共存', () => {
    render(<Harness />);
    fireEvent.click(screen.getByTestId('font-combobox-toggle'));
    const selected = screen.getByRole('option', { name: /SubwebGlyph/ });
    expect(selected).toHaveAttribute('aria-selected', 'false');
    fireEvent.pointerDown(document.body);
    expect(screen.queryByTestId('font-options')).not.toBeInTheDocument();

    fireEvent.change(screen.getByTestId('font-family-input'), {
      target: { value: 'My Custom Font' },
    });
    expect(screen.getByTestId('current-font')).toHaveTextContent('My Custom Font');
  });

  it('viewer 禁用，加载/失败/空列表状态诚实', () => {
    render(<Harness disabled />);
    expect(screen.getByTestId('font-family-input')).toBeDisabled();
    expect(screen.getByTestId('font-combobox-toggle')).toBeDisabled();
    cleanup();

    render(<Harness loading options={[]} />);
    fireEvent.click(screen.getByTestId('font-combobox-toggle'));
    expect(screen.getByTestId('font-options')).toHaveTextContent('正在加载项目字体');
    cleanup();

    render(<Harness options={[]} error="项目字体加载失败" />);
    fireEvent.click(screen.getByTestId('font-combobox-toggle'));
    expect(screen.getByTestId('font-options')).toHaveTextContent('项目字体加载失败');
    cleanup();

    render(<Harness options={[]} />);
    fireEvent.click(screen.getByTestId('font-combobox-toggle'));
    expect(screen.getByTestId('font-options')).toHaveTextContent('尚未上传项目字体');
  });
});
