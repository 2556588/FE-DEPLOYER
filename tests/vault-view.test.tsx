// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { VaultView } from '../src/renderer/modules/vault';
import { stubFeDeployer } from './helpers/stub-fe-api';
import type { PublicProjectRecord } from '../src/shared/project-types';
import type { PublicVaultEntry } from '../src/shared/vault-types';

function entry(overrides: Partial<PublicVaultEntry> & { id: string; kind: PublicVaultEntry['kind'] }): PublicVaultEntry {
  const { id, kind, ...rest } = overrides;
  const base = {
    id,
    kind,
    scope: 'global' as const,
    title: rest.title ?? id,
    pinned: false,
    updatedAt: '2026-12-31T00:00:00.000Z',
  };
  switch (kind) {
    case 'link':
      return { ...base, url: 'https://test.example.com', ...rest } as PublicVaultEntry;
    case 'credential':
      return { ...base, username: 'tester', hasSecret: true, secretFieldKeys: ['tenant'], ...rest } as PublicVaultEntry;
    case 'command':
      return { ...base, program: 'npm.cmd', args: ['run', 'dev'], cwdScope: 'project', ...rest } as PublicVaultEntry;
    case 'snippet':
      return { ...base, language: 'ts', content: 'const a = 1;', ...rest } as PublicVaultEntry;
  }
}

describe('VaultView', () => {
  it('masks credential secrets by default; copy uses the guarded channel and reveal shows plaintext temporarily', async () => {
    const api = stubFeDeployer({
      vault: {
        list: vi.fn(async () => [entry({ id: 'cred-1', kind: 'credential', title: '测试账号', username: 'tester', hasSecret: true, secretFieldKeys: ['tenant'] })]),
        copySecret: vi.fn(async () => ({ ok: true, clearedAfterSeconds: 30 })),
        revealSecret: vi.fn(async () => ({ secret: 'plain-secret-value', fields: { tenant: 'acme' } })),
      },
    });
    render(<VaultView onNotice={vi.fn()} />);
    const card = await screen.findByRole('region', { name: /测试账号/ });
    // 默认打码：不出现明文
    expect(within(card).queryByText('plain-secret-value')).not.toBeInTheDocument();
    expect(within(card).getByText('••••••••')).toBeInTheDocument();

    fireEvent.click(within(card).getByRole('button', { name: '复制密文' }));
    await waitFor(() => expect(api.vault.copySecret).toHaveBeenCalledWith('cred-1'));
    // 复制走守卫通道，不调用解密
    expect(api.vault.revealSecret).not.toHaveBeenCalled();

    fireEvent.click(within(card).getByRole('button', { name: '临时显示' }));
    await waitFor(() => expect(api.vault.revealSecret).toHaveBeenCalledWith('cred-1'));
    expect(await screen.findByText(/plain-secret-value/)).toBeInTheDocument();
  });

  it('previews structured commands and requires project selection for global project-scope commands', async () => {
    const api = stubFeDeployer({
      projects: { list: vi.fn(async (): Promise<PublicProjectRecord[]> => [
        { id: 'p1', name: '演示项目', directory: 'C:/code/demo', tags: [], pinned: false, preferredEditor: 'auto', devCommands: [], deployConfigIds: [], createdAt: '', updatedAt: '', pendingDirectory: false },
        { id: 'p2', name: '另一个项目', directory: 'C:/code/other', tags: [], pinned: false, preferredEditor: 'auto', devCommands: [], deployConfigIds: [], createdAt: '', updatedAt: '', pendingDirectory: true },
      ]) },
      vault: {
        list: vi.fn(async () => [entry({ id: 'cmd-1', kind: 'command', title: '安装依赖', program: 'npm.cmd', args: ['ci'], cwdScope: 'project', scope: 'global' })]),
        runCommand: vi.fn(async () => ({ ok: true, cwd: 'C:/code/demo' })),
      },
    });
    const onNotice = vi.fn();
    render(<VaultView onNotice={onNotice} />);
    fireEvent.click(await screen.findByRole('button', { name: /执行/ }));
    const dialog = await screen.findByRole('dialog', { name: '在外部终端执行命令' });
    // global + cwdScope project：先选目标项目
    expect(within(dialog).getByLabelText('选择目标项目')).toBeInTheDocument();
    fireEvent.change(within(dialog).getByLabelText('选择目标项目'), { target: { value: 'p1' } });
    expect(within(dialog).getByText('npm.cmd ci')).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: '确认执行' }));
    await waitFor(() => expect(api.vault.runCommand).toHaveBeenCalledWith({ entryId: 'cmd-1', projectId: 'p1', confirmed: true }));
    await waitFor(() => expect(onNotice).toHaveBeenCalledWith('success', expect.stringContaining('C:/code/demo')));
  });

  it('opens link entries through the http/https whitelist channel', async () => {
    const api = stubFeDeployer({
      vault: { list: vi.fn(async () => [entry({ id: 'link-1', kind: 'link', title: '测试环境入口' })]) },
    });
    render(<VaultView onNotice={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: '打开链接' }));
    await waitFor(() => expect(api.workbench.openExternalUrl).toHaveBeenCalledWith('https://test.example.com'));
  });

  it('creates a credential entry with plaintext secret handed to the main process for encryption', async () => {
    const api = stubFeDeployer({
      vault: {
        list: vi.fn(async () => []),
        save: vi.fn(async () => entry({ id: 'new-1', kind: 'credential', title: '新建凭证', hasSecret: true, secretFieldKeys: [] })),
      },
    });
    const onNotice = vi.fn();
    render(<VaultView onNotice={onNotice} />);
    fireEvent.click(await screen.findByRole('button', { name: '新建条目' }));
    const dialog = await screen.findByRole('dialog', { name: '新建条目' });
    fireEvent.change(within(dialog).getByLabelText('标题'), { target: { value: '新建凭证' } });
    fireEvent.change(within(dialog).getByLabelText('类型'), { target: { value: 'credential' } });
    fireEvent.change(within(dialog).getByLabelText('用户名'), { target: { value: 'tester' } });
    fireEvent.change(within(dialog).getByLabelText('密文（保存后立即加密，永不明文落盘）'), { target: { value: 'plain-to-encrypt' } });
    fireEvent.click(within(dialog).getByRole('button', { name: '保存' }));
    await waitFor(() => expect(api.vault.save).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'credential',
      scope: 'global',
      title: '新建凭证',
      username: 'tester',
      secret: 'plain-to-encrypt',
    })));
    await waitFor(() => expect(onNotice).toHaveBeenCalledWith('success', expect.stringContaining('已保存')));
  });
});
