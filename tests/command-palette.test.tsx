// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { CommandPalette, type CommandItem } from '../src/renderer/components/CommandPalette';
import { useTheme } from '../src/renderer/hooks/useTheme';

describe('CommandPalette', () => {
  const runExport = vi.fn();
  const runSettings = vi.fn();
  const runCreate = vi.fn();
  const commands: CommandItem[] = [
    { id: 'export', title: '导出脱敏包', hint: '分享配置与项目', keywords: ['export'], run: runExport },
    { id: 'settings', title: '打开应用设置', keywords: ['settings', '设置'], run: runSettings },
    { id: 'create', title: '新建发布配置', run: runCreate },
  ];

  it('renders nothing when closed', () => {
    const { container } = render(<CommandPalette open={false} onClose={vi.fn()} commands={commands} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('lists commands and filters by title and keywords', () => {
    render(<CommandPalette open onClose={vi.fn()} commands={commands} />);
    expect(screen.getByLabelText('搜索命令')).toBeInTheDocument();
    expect(screen.getByRole('option', { name: /导出脱敏包/ })).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('搜索命令'), { target: { value: 'export' } });
    expect(screen.getByRole('option', { name: /导出脱敏包/ })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: /打开应用设置/ })).not.toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('搜索命令'), { target: { value: 'zzz-无匹配' } });
    expect(screen.getByRole('status')).toHaveTextContent('没有匹配的命令');
  });

  it('runs the active command on Enter and closes the palette', () => {
    const onClose = vi.fn();
    render(<CommandPalette open onClose={onClose} commands={commands} />);
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Enter' });
    expect(runExport).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(runSettings).not.toHaveBeenCalled();
  });

  it('Escape closes without running anything', () => {
    const onClose = vi.fn();
    render(<CommandPalette open onClose={onClose} commands={commands} />);
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(runExport).not.toHaveBeenCalled();
  });

  it('ArrowDown moves the selection and Enter runs the newly active command', () => {
    render(<CommandPalette open onClose={vi.fn()} commands={commands} />);
    const dialog = screen.getByRole('dialog');
    fireEvent.keyDown(dialog, { key: 'ArrowDown' });
    expect(screen.getAllByRole('option')[1]).toHaveAttribute('aria-selected', 'true');
    fireEvent.keyDown(dialog, { key: 'Enter' });
    expect(runSettings).toHaveBeenCalledTimes(1);
    expect(runExport).not.toHaveBeenCalled();
  });

  it('clicking a command runs and closes', () => {
    const onClose = vi.fn();
    render(<CommandPalette open onClose={onClose} commands={commands} />);
    const option = screen.getByRole('option', { name: /新建发布配置/ });
    fireEvent.click(within(option).getByRole('button'));
    expect(runCreate).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe('useTheme', () => {
  function Probe({ theme }: { theme: 'system' | 'light' | 'dark' | undefined }): null {
    useTheme(theme);
    return null;
  }

  it('writes the resolved theme to documentElement[data-theme]', () => {
    const { unmount } = render(<Probe theme="dark" />);
    expect(document.documentElement.dataset.theme).toBe('dark');
    render(<Probe theme="light" />);
    expect(document.documentElement.dataset.theme).toBe('light');
    // jsdom 无 matchMedia：跟随系统按浅色处理
    render(<Probe theme="system" />);
    expect(document.documentElement.dataset.theme).toBe('light');
    unmount();
  });
});
