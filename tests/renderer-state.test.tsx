// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { App } from '../src/renderer/App';
import { DEFAULT_CONFIG } from '../src/shared/config-schema';
import type { FeDeployerApi } from '../src/shared/ipc-types';

function publicConfig(id: string, directory: string) {
  const config = structuredClone(DEFAULT_CONFIG);
  return {
    ...config,
    id,
    displayName: id,
    project: { ...config.project, directory },
    server: {
      ...config.server,
      authentication: { ...config.server.authentication, hasSavedCredential: false },
    },
  };
}

function installApi(
  configs: ReturnType<typeof publicConfig>[],
  load: (id: string) => Promise<ReturnType<typeof publicConfig>>,
  warnings: Partial<Record<string, string[]>> = {},
): void {
  const api: FeDeployerApi = {
    config: {
      list: vi.fn(async () => configs.map((config) => ({ id: config.id, displayName: config.displayName, filePath: `${config.id}.json`, projectDirectory: config.project.directory, defaultRef: '', host: '', remotePath: '', valid: true, validationErrors: [], warnings: warnings[config.id] ?? [] }))),
      load: vi.fn(load),
      create: vi.fn(async () => configs[0]!),
      duplicate: vi.fn(async () => configs[0]!),
      delete: vi.fn(async () => undefined),
      importFile: vi.fn(async () => configs[0]!),
      importJson: vi.fn(async () => configs[0]!),
      save: vi.fn(async (request) => request.config),
    },
    dialog: { chooseDirectory: vi.fn(async () => undefined), chooseFile: vi.fn(async () => undefined) },
    project: { inspect: vi.fn(async (directory) => ({ exists: true, isDirectory: true, packageJsonExists: true, isGitRepository: false, availableBuildScripts: [], detectedArtifactDirectories: [], dirty: false, warnings: [], currentBranch: undefined, currentCommit: undefined, ...{ directory } })) },
    git: { status: vi.fn(async () => ({ currentCommit: '', detached: false, dirty: false, modifiedFiles: [], untrackedFiles: [], stagedFiles: [] })), refs: vi.fn(async () => []) },
    ssh: { test: vi.fn(async () => ({ ok: false, message: 'not used', capabilities: [] })) },
    deploy: { start: vi.fn(), cancel: vi.fn(async () => undefined), onProgress: vi.fn(() => () => undefined) },
    recovery: { list: vi.fn(async () => []), restore: vi.fn(async () => ({ ok: true, message: 'ok' })) },
    history: { list: vi.fn(async () => []) },
  };
  window.feDeployer = api;
}

describe('App configuration state', () => {
  it('shows configuration migration warnings for the selected configuration', async () => {
    const one = publicConfig('one', 'C:/one');
    installApi([one], async () => one, { one: ['source.provider 已废弃并被忽略'] });

    render(<App />);

    expect(await screen.findByText('source.provider 已废弃并被忽略')).toBeInTheDocument();
  });

  it('clears dirty state only after a requested configuration loads successfully', async () => {
    const one = publicConfig('one', 'C:/one');
    const two = publicConfig('two', 'C:/two');
    installApi([one, two], async (id) => id === 'one' ? one : two);
    render(<App />);
    await screen.findByDisplayValue('C:/one');
    fireEvent.change(screen.getByDisplayValue('C:/one'), { target: { value: 'C:/one-edited' } });
    expect(screen.getByText(/当前有未保存的临时修改/u)).toBeInTheDocument();

    fireEvent.change(screen.getAllByRole('combobox')[0]!, { target: { value: 'two' } });
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: '确认' }));
    await screen.findByDisplayValue('C:/two');
    expect(screen.queryByText(/当前有未保存的临时修改/u)).not.toBeInTheDocument();
  });

  it('retains the current draft when loading the requested configuration fails', async () => {
    const one = publicConfig('one', 'C:/one');
    const two = publicConfig('two', 'C:/two');
    installApi([one, two], async (id) => {
      if (id === 'two') throw new Error('load failed');
      return one;
    });
    render(<App />);
    await screen.findByDisplayValue('C:/one');
    fireEvent.change(screen.getByDisplayValue('C:/one'), { target: { value: 'C:/one-edited' } });
    fireEvent.change(screen.getAllByRole('combobox')[0]!, { target: { value: 'two' } });
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: '确认' }));
    await waitFor(() => expect(screen.getByDisplayValue('C:/one-edited')).toBeInTheDocument());
    expect(screen.getByText('load failed')).toBeInTheDocument();
    expect(screen.getByText(/当前有未保存的临时修改/u)).toBeInTheDocument();
  });

  it('requires typing the configuration name before deploying when requireDeployConfirm is enabled', async () => {
    const base = publicConfig('one', 'C:/one');
    const one = {
      ...base,
      deployment: { ...base.deployment, requireDeployConfirm: true },
    };
    installApi([one], async () => one);
    const start = window.feDeployer.deploy.start as unknown as { mockResolvedValue: (value: unknown) => unknown };
    start.mockResolvedValue({ sessionId: 's', releaseId: 'r', status: 'success', message: '发布成功' });

    render(<App />);
    await screen.findByDisplayValue('C:/one');
    fireEvent.click(screen.getByRole('button', { name: '开始构建并发布' }));

    const dialog = await screen.findByRole('dialog', { name: '确认发布' });
    expect(window.feDeployer.deploy.start).not.toHaveBeenCalled();

    const nameInput = within(dialog).getByPlaceholderText('one');
    fireEvent.change(nameInput, { target: { value: 'wrong-name' } });
    expect(within(dialog).getByRole('button', { name: '确认发布' })).toBeDisabled();

    fireEvent.change(nameInput, { target: { value: 'one' } });
    fireEvent.click(within(dialog).getByRole('button', { name: '确认发布' }));
    await waitFor(() => expect(window.feDeployer.deploy.start).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('dialog', { name: '确认发布' })).not.toBeInTheDocument();
  });

  it('shows the APK download QR dialog after a successful reactNative deploy', async () => {
    const base = publicConfig('apk-app', 'C:/apk');
    const apk = {
      ...base,
      project: { ...base.project, type: 'reactNative' as const },
      server: { ...base.server, downloadUrl: 'http://192.168.1.20:8080/apk/app-release.apk' },
    };
    installApi([apk], async () => apk);
    const start = window.feDeployer.deploy.start as unknown as { mockResolvedValue: (value: unknown) => unknown };
    start.mockResolvedValue({ sessionId: 's', releaseId: 'r', status: 'success', message: '发布成功' });

    render(<App />);
    await screen.findByDisplayValue('C:/apk');
    fireEvent.click(screen.getByRole('button', { name: '开始构建并发布' }));

    fireEvent.click(await screen.findByRole('button', { name: /APK 下载二维码/u }));
    const dialog = await screen.findByRole('dialog', { name: 'APK 下载二维码' });
    expect(within(dialog).getByText('http://192.168.1.20:8080/apk/app-release.apk')).toBeInTheDocument();
    expect(within(dialog).getByRole('img', { name: 'APK 下载二维码' })).toBeInTheDocument();
    expect(within(dialog).getByRole('link', { name: '保存 PNG' })).toHaveAttribute('download', 'apk-download-qr.png');
  });
});
