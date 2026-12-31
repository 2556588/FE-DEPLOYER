// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { App } from '../src/renderer/App';
import { DEFAULT_CONFIG } from '../src/shared/config-schema';
import type { FeDeployerApi } from '../src/shared/ipc-types';
import type { BranchMonitorCheckRecord, BranchMonitorStatus, PublicDeployConfig, RecoverySession } from '../src/shared/config-types';

function publicConfig(id: string, directory: string): PublicDeployConfig {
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
  } as PublicDeployConfig;
}

function multiEnvironmentConfig(): PublicDeployConfig {
  const base = publicConfig('multi', 'C:/multi');
  return {
    ...base,
    environments: [
      { id: 'env-beta', name: '测试环境', server: { ...base.server, host: '192.0.2.10', remotePath: '/srv/beta' } },
      { id: 'env-prod', name: '正式环境', server: { ...base.server, host: '192.0.2.20', remotePath: '/srv/prod' } },
    ],
  } as PublicDeployConfig;
}

function monitorStatus(
  configId: string,
  configName: string,
  pendingCommit: string,
  overrides: Partial<BranchMonitorStatus> = {},
): BranchMonitorStatus {
  return {
    configId,
    configName,
    branch: 'main',
    pendingCommit,
    commits: [
      { sha: 'b'.repeat(7), subject: 'feat: add dashboard' },
      { sha: 'c'.repeat(7), subject: 'fix: typo' },
    ],
    requireDeployConfirm: true,
    environments: [
      { id: 'default', name: '默认环境', requiresDeployConfirm: false },
      { id: 'env-beta', name: '测试环境', requiresDeployConfirm: true },
    ],
    phase: 'updateAvailable',
    ...overrides,
  };
}

function installApi(
  configs: ReturnType<typeof publicConfig>[],
  load: (id: string) => Promise<ReturnType<typeof publicConfig>>,
  warnings: Partial<Record<string, string[]>> = {},
  recoverySessions: RecoverySession[] = [],
): void {
  const api: FeDeployerApi = {
    branchMonitor: { getStatus: vi.fn(async () => []), getHistory: vi.fn(async () => []), checkNow: vi.fn(async () => undefined), resolve: vi.fn(async () => undefined), onUpdate: vi.fn(() => () => undefined), onCheck: vi.fn(() => () => undefined), onNavigate: vi.fn(() => () => undefined) },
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
    deploy: { start: vi.fn(), cancel: vi.fn(async () => undefined), onProgress: vi.fn(() => () => undefined), preview: vi.fn(async () => ({ target: { name: 'main', commit: 'a'.repeat(40) }, commits: [], dirty: false })), remoteReleases: vi.fn(async () => ({ mode: 'versioned' as const, versioned: true, releases: [] })), rollbackTo: vi.fn(async () => ({ ok: true, message: 'ok' })) },
    recovery: { list: vi.fn(async () => recoverySessions), restore: vi.fn(async () => ({ ok: true, message: 'ok' })), discard: vi.fn(async () => ({ ok: true, message: '已清除该恢复任务，本地状态保持当前样子' })) },
    history: { list: vi.fn(async () => []) },
    appSettings: {
      get: vi.fn(async () => ({ updateFeedUrl: undefined, autoCheckUpdates: true })),
      save: vi.fn(async (settings) => ({ updateFeedUrl: settings.updateFeedUrl, autoCheckUpdates: settings.autoCheckUpdates ?? true })),
    },
    update: {
      getStatus: vi.fn(async () => ({
        supported: true,
        currentVersion: '1.0.0',
        checking: false,
        available: false,
        downloaded: false,
      })),
      check: vi.fn(async () => ({
        supported: true,
        currentVersion: '1.0.0',
        checking: false,
        available: false,
        downloaded: false,
      })),
      install: vi.fn(async () => ({ ok: true, message: '正在准备重启并安装新版本…' })),
      onStatus: vi.fn(() => () => undefined),
    },
  };
  window.feDeployer = api;
}

describe('App configuration state', () => {
  it('shows branch monitoring disabled by default and disables auto mode until monitoring is enabled', async () => {
    const one = publicConfig('one', 'C:/one');
    installApi([one], async () => one);
    render(<App />);

    // 开关 label 内含「提示：…」图标（aria-label），可访问名称会带上提示文案，故用正则匹配
    const monitor = await screen.findByRole('switch', { name: /监听远端更新并提示发布/ });
    const auto = screen.getByRole('switch', { name: /有更新时无需确认，自动构建并发布/ });
    expect(monitor).not.toBeChecked();
    expect(auto).toBeDisabled();
  });

  it('shows monitor check history and records an immediate check request', async () => {
    const one = publicConfig('one', 'C:/one');
    one.source = { ...one.source, defaultRef: 'main' };
    one.branchMonitor = { enabled: true, intervalMinutes: 5, autoDeploy: false };
    installApi([one], async () => one);
    const checkedAt = '2026-12-21T01:05:00.000Z';
    vi.mocked(window.feDeployer.branchMonitor.getHistory).mockResolvedValue([
      { checkedAt, configId: 'one', branch: 'main', remoteCommit: 'a'.repeat(40), checkpointCommit: 'a'.repeat(40), outcome: 'unchanged', message: '远端与检查点一致，无需发布' },
    ]);
    vi.mocked(window.feDeployer.branchMonitor.checkNow).mockResolvedValue({
      checkedAt,
      configId: 'one',
      branch: 'main',
      remoteCommit: 'a'.repeat(40),
      checkpointCommit: 'a'.repeat(40),
      outcome: 'unchanged',
      message: '手动检查完成：远端没有更新。',
    });
    render(<App />);

    expect(await screen.findByText(/远端与检查点一致/u)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '检查一次' }));
    await waitFor(() => expect(window.feDeployer.branchMonitor.checkNow).toHaveBeenCalledWith('one'));
    expect(await screen.findByText('手动检查完成：远端没有更新。')).toBeInTheDocument();
  });

  it('shows configuration migration warnings for the selected configuration', async () => {
    const one = publicConfig('one', 'C:/one');
    installApi([one], async () => one, { one: ['source.provider 已废弃并被忽略'] });

    render(<App />);

    expect(await screen.findByText('source.provider 已废弃并被忽略')).toBeInTheDocument();
  });

  it('clears a recovery task from the banner after explicit confirmation', async () => {
    const one = publicConfig('one', 'C:/one');
    const session: RecoverySession = {
      sessionId: 'session-1',
      filePath: 'C:/userData/recovery/session-1.json',
      state: { projectDirectory: 'C:/one', originalBranch: 'feature/bc-addModule', originalCommit: 'a'.repeat(40), originalDetached: false, targetRef: '', phase: 'needs-recovery' },
      createdAt: '2026-12-02T00:00:00.000Z',
      updatedAt: '2026-12-02T00:00:00.000Z',
      status: 'active',
    };
    installApi([one], async () => one, {}, [session]);
    // 现实语义：清除前 list 返回该任务，清除后再 list 返回空。
    vi.mocked(window.feDeployer.recovery.list).mockResolvedValueOnce([session]).mockResolvedValue([]);
    render(<App />);

    expect(await screen.findByText('发现未完成的本地恢复任务')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '清除' }));

    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/清除恢复任务/)).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: '清除' }));

    await waitFor(() => expect(screen.queryByText('发现未完成的本地恢复任务')).not.toBeInTheDocument());
    expect(window.feDeployer.recovery.discard).toHaveBeenCalledWith('session-1');
    expect(screen.getByText('已清除该恢复任务，本地状态保持当前样子')).toBeInTheDocument();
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
    expect(window.feDeployer.deploy.start).toHaveBeenCalledWith({ config: one, credentials: {}, trustUnknownHost: false, releaseNotes: undefined });
    expect(screen.queryByRole('dialog', { name: '确认发布' })).not.toBeInTheDocument();
  });

  it('publishes selected environments in order with per-environment release notes', async () => {
    const one = multiEnvironmentConfig();
    installApi([one], async () => one);
    const start = window.feDeployer.deploy.start as unknown as { mockResolvedValue: (value: unknown) => unknown };
    start.mockResolvedValue({ sessionId: 's', releaseId: 'r', status: 'success', message: '全部 2 个环境发布成功：默认环境：成功；测试环境：成功' });
    localStorage.setItem('fe-deployer.notes.multi', '默认环境说明');
    localStorage.setItem('fe-deployer.notes.multi.env-beta', '测试环境说明');

    render(<App />);
    await screen.findByDisplayValue('C:/multi');
    fireEvent.click(screen.getByRole('button', { name: /默认环境/u }));
    fireEvent.click(screen.getByLabelText('测试环境'));

    // 说明来源默认选「默认环境」；本用例显式切回“各环境各自说明”验证逐环境说明。
    expect(screen.getByLabelText('说明来源')).toHaveValue('default');
    fireEvent.change(screen.getByLabelText('说明来源'), { target: { value: '' } });

    fireEvent.click(screen.getByRole('button', { name: '开始构建并发布' }));
    await waitFor(() => expect(window.feDeployer.deploy.start).toHaveBeenCalledTimes(1));
    expect(window.feDeployer.deploy.start).toHaveBeenCalledWith(expect.objectContaining({
      environmentIds: ['default', 'env-beta'],
      releaseNotesByEnvironment: { default: '默认环境说明', 'env-beta': '测试环境说明' },
      environmentId: undefined,
      releaseNotes: undefined,
    }));
    expect(await screen.findByText('全部 2 个环境发布成功：默认环境：成功；测试环境：成功')).toBeInTheDocument();
  });

  it('keeps at least one target environment selected and falls back to a single publish', async () => {
    const one = multiEnvironmentConfig();
    installApi([one], async () => one);
    const start = window.feDeployer.deploy.start as unknown as { mockResolvedValue: (value: unknown) => unknown };
    start.mockResolvedValue({ sessionId: 's', releaseId: 'r', status: 'success', message: '发布成功' });

    render(<App />);
    await screen.findByDisplayValue('C:/multi');
    fireEvent.click(screen.getByRole('button', { name: /默认环境/u }));

    // 唯一勾选的环境不允许取消：checkbox 保持勾选，发布按钮可用
    const defaultCheckbox = screen.getByLabelText('默认环境') as HTMLInputElement;
    fireEvent.click(defaultCheckbox);
    expect(defaultCheckbox.checked).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: '开始构建并发布' }));
    await waitFor(() => expect(window.feDeployer.deploy.start).toHaveBeenCalledTimes(1));
    expect(window.feDeployer.deploy.start).toHaveBeenCalledWith(expect.objectContaining({
      environmentIds: undefined,
      environmentId: undefined,
    }));
  });

  it('applies the chosen notes source with edits to all selected environments', async () => {
    const one = multiEnvironmentConfig();
    installApi([one], async () => one);
    const start = window.feDeployer.deploy.start as unknown as { mockResolvedValue: (value: unknown) => unknown };
    start.mockResolvedValue({ sessionId: 's', releaseId: 'r', status: 'success', message: '全部 2 个环境发布成功' });
    localStorage.setItem('fe-deployer.notes.multi.env-beta', '测试环境说明');

    render(<App />);
    await screen.findByDisplayValue('C:/multi');
    fireEvent.click(screen.getByRole('button', { name: /默认环境/u }));
    fireEvent.click(screen.getByLabelText('测试环境'));

    // 选择说明来源 = 测试环境：输入框载入其已保存说明，二次修改后发布
    fireEvent.change(screen.getByLabelText('说明来源'), { target: { value: 'env-beta' } });
    const notesInput = screen.getByRole('textbox', { name: '发布说明内容' });
    expect(notesInput).toHaveValue('测试环境说明');
    fireEvent.change(notesInput, { target: { value: '测试环境说明（已修改）' } });

    fireEvent.click(screen.getByRole('button', { name: '开始构建并发布' }));
    await waitFor(() => expect(window.feDeployer.deploy.start).toHaveBeenCalledTimes(1));
    expect(window.feDeployer.deploy.start).toHaveBeenCalledWith(expect.objectContaining({
      environmentIds: ['default', 'env-beta'],
      releaseNotes: undefined,
      releaseNotesByEnvironment: { default: '测试环境说明（已修改）', 'env-beta': '测试环境说明（已修改）' },
    }));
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

  it('shows the deploy preview dialog with commit list and graceful fallback', async () => {
    const one = publicConfig('one', 'C:/one');
    installApi([one], async () => one);
    const fromCommit = 'b'.repeat(40);
    const toCommit = 'a'.repeat(40);
    const preview = window.feDeployer.deploy.preview as unknown as { mockResolvedValue: (value: unknown) => unknown };
    preview.mockResolvedValue({
      current: { releaseId: 'rel-1', commit: fromCommit, branch: 'main' },
      target: { name: 'main', commit: toCommit },
      commits: [{ fullHash: toCommit, shortHash: 'aaaaaaa', author: 'Dev', date: '2026-12-02T09:00:00+08:00', subject: '修复登录页样式' }],
      dirty: true,
    });

    render(<App />);
    await screen.findByDisplayValue('C:/one');
    fireEvent.click(screen.getByRole('button', { name: /预览发布内容/u }));

    const dialog = await screen.findByRole('dialog', { name: '预览发布内容' });
    expect(await within(dialog).findByText('修复登录页样式')).toBeInTheDocument();
    expect(within(dialog).getByText('aaaaaaa')).toBeInTheDocument();
    expect(window.feDeployer.deploy.preview).toHaveBeenCalledWith(one, {}, false, undefined);

    // 指针缺失时降级展示目标版本
    preview.mockResolvedValue({ target: { name: 'main', commit: toCommit }, commits: [], dirty: false });
    fireEvent.click(within(dialog).getByRole('button', { name: '知道了' }));
    fireEvent.click(screen.getByRole('button', { name: /预览发布内容/u }));
    const fallbackDialog = await screen.findByRole('dialog', { name: '预览发布内容' });
    expect(await within(fallbackDialog).findByText(/无法获取当前线上版本/u)).toBeInTheDocument();
  });

  it('lists remote releases and rolls back after inline confirmation', async () => {
    const base = publicConfig('one', 'C:/one');
    const one = {
      ...base,
      deployment: { ...base.deployment, strategy: 'atomic' as const, keepReleases: 5 },
    };
    installApi([one], async () => one);
    const fromCommit = 'b'.repeat(40);
    const releases = {
      mode: 'versioned',
      versioned: true,
      activeReleaseId: 'rel-new',
      current: { releaseId: 'rel-new', commit: fromCommit, branch: 'main' },
      releases: [
        { releaseId: 'rel-new', kind: 'release', active: true, mtime: 1764648000, commit: fromCommit, branch: 'main' },
        { releaseId: 'rel-old', kind: 'release', active: false, mtime: 1764561600, sha256: 'f'.repeat(64), releaseNotes: '更新：1. 修复样式 2. 新增导出' },
      ],
    };
    const releasesMock = window.feDeployer.deploy.remoteReleases as unknown as { mockResolvedValueOnce: (value: unknown) => unknown };
    releasesMock.mockResolvedValueOnce(releases);
    releasesMock.mockResolvedValueOnce({
      mode: 'versioned',
      versioned: true,
      activeReleaseId: 'rel-old',
      current: { releaseId: 'rel-old' },
      releases: [
        { releaseId: 'rel-old', kind: 'release', active: true, mtime: 1764561600, sha256: 'f'.repeat(64) },
        { releaseId: 'rel-new', kind: 'release', active: false, mtime: 1764648000, commit: fromCommit, branch: 'main' },
      ],
    });
    const rollbackMock = window.feDeployer.deploy.rollbackTo as unknown as { mockResolvedValue: (value: unknown) => unknown };
    rollbackMock.mockResolvedValue({ ok: true, message: '已切换到历史版本 rel-old' });

    render(<App />);
    await screen.findByDisplayValue('C:/one');
    fireEvent.click(screen.getByRole('button', { name: /回滚到历史版本/u }));

    const dialog = await screen.findByRole('dialog', { name: '回滚到历史版本' });
    expect(await within(dialog).findByText('rel-new')).toBeInTheDocument();
    expect(within(dialog).getByText('当前版本')).toBeInTheDocument();
    expect(within(dialog).getAllByRole('button', { name: '切换到此版本' })).toHaveLength(1);
    // 有说明的版本显示说明，没有的显示占位
    expect(within(dialog).getByText('更新：1. 修复样式 2. 新增导出')).toBeInTheDocument();
    expect(within(dialog).getByText(/无发布说明/)).toBeInTheDocument();

    fireEvent.click(within(dialog).getByRole('button', { name: '切换到此版本' }));
    fireEvent.click(within(dialog).getByRole('button', { name: '确认回滚' }));
    await waitFor(() => expect(window.feDeployer.deploy.rollbackTo).toHaveBeenCalledWith(one, {}, false, 'rel-old', 'release', undefined));
    // 回滚成功：出现结果提示；刷新后的列表中 rel-old 成为当前版本（badge），rel-new 重新可切换。
    await waitFor(() => expect(screen.getByText('已切换到历史版本 rel-old')).toBeInTheDocument());
    await waitFor(() => expect(within(dialog).getAllByText('当前版本')).toHaveLength(1));
    await waitFor(() => expect(within(dialog).getAllByRole('button', { name: '切换到此版本' })).toHaveLength(1));
  });

  it('shows the local deploy history dialog with expandable event logs and filters', async () => {
    const one = publicConfig('one', 'C:/one');
    installApi([one], async () => one);
    const listMock = window.feDeployer.history.list as unknown as { mockResolvedValue: (value: unknown) => unknown };
    listMock.mockResolvedValue([
      { sessionId: 's1', releaseId: 'rel-1', status: 'success', message: '构建、上传、解压和健康检查均已完成', configId: 'one', configName: 'one', branch: 'main', commit: 'a'.repeat(40), recordedAt: '2026-12-14T09:00:00.000Z', metrics: { phaseMs: { building: 30000, uploading: 15000 } }, artifact: { archiveName: 'main.tar.gz', sha256: 'a'.repeat(64), sizeBytes: 2048, releaseId: 'rel-1' }, events: ['[completed] 发布成功，本地分支和原有产物已恢复'] },
      { sessionId: 's2', releaseId: 'rel-2', status: 'failed', message: '远程校验失败：checksum 不匹配', configId: 'one', configName: 'one', recordedAt: '2026-12-15T08:00:00.000Z' },
      { sessionId: 's3', releaseId: 'rel-3', status: 'failed', message: '旧版本程序发布失败', recordedAt: '2026-12-13T08:00:00.000Z' },
    ]);

    render(<App />);
    await screen.findByDisplayValue('C:/one');
    fireEvent.click(screen.getByRole('button', { name: /发布历史/u }));

    const dialog = await screen.findByRole('dialog', { name: '发布历史' });
    expect(window.feDeployer.history.list).toHaveBeenCalled();
    // 旧记录（无 configId）显示「未知配置」占位（行内与筛选下拉里都会出现该文案）
    expect((await within(dialog).findAllByText('未知配置（旧版本程序发布）')).length).toBeGreaterThan(0);

    // 展开第一条（success）记录：结果信息、阶段耗时与过程日志可见
    const summaries = within(dialog).getAllByRole('button', { expanded: false });
    fireEvent.click(summaries[0]!);
    expect(within(dialog).getByText('构建、上传、解压和健康检查均已完成')).toBeInTheDocument();
    expect(within(dialog).getByText('[completed] 发布成功，本地分支和原有产物已恢复')).toBeInTheDocument();
    expect(within(dialog).getByText(/building 30 秒 \/ uploading 15 秒/u)).toBeInTheDocument();

    // 仅看异常：成功记录被隐藏，剩余两条失败记录
    fireEvent.click(within(dialog).getByLabelText(/仅看异常/u));
    expect(within(dialog).getAllByText('失败')).toHaveLength(2);
    expect(within(dialog).queryByText('成功')).not.toBeInTheDocument();

    // 按配置筛选：s3（无 configId）被过滤掉
    fireEvent.change(within(dialog).getByLabelText('按配置筛选'), { target: { value: 'one' } });
    expect(within(dialog).getAllByText('失败')).toHaveLength(1);
  });

  it('shows an empty state when no local deployment history exists', async () => {
    const one = publicConfig('one', 'C:/one');
    installApi([one], async () => one);
    const listMock = window.feDeployer.history.list as unknown as { mockResolvedValue: (value: unknown) => unknown };
    listMock.mockResolvedValue([]);

    render(<App />);
    await screen.findByDisplayValue('C:/one');
    fireEvent.click(screen.getByRole('button', { name: /发布历史/u }));

    const dialog = await screen.findByRole('dialog', { name: '发布历史' });
    expect(await within(dialog).findByText(/本地还没有发布记录/u)).toBeInTheDocument();
  });

  it('opens app settings, fills the GitHub feed and saves it', async () => {
    const one = publicConfig('one', 'C:/one');
    installApi([one], async () => one);

    render(<App />);
    await screen.findByDisplayValue('C:/one');
    fireEvent.click(screen.getByRole('button', { name: '管理配置' }));
    fireEvent.click(screen.getByRole('menuitem', { name: /应用设置/u }));

    const dialog = await screen.findByRole('dialog', { name: '应用设置' });
    fireEvent.change(within(dialog).getByLabelText('更新源地址'), { target: { value: 'https://example.com/feed' } });
    fireEvent.click(within(dialog).getByRole('button', { name: /填入本项目 GitHub Releases 地址/u }));
    expect(within(dialog).getByLabelText('更新源地址')).toHaveValue('https://github.com/2556588/FE-DEPLOYER/releases/latest/download');
    fireEvent.click(within(dialog).getByRole('button', { name: '保存设置' }));
    await waitFor(() => expect(window.feDeployer.appSettings.save).toHaveBeenCalledWith({
      updateFeedUrl: 'https://github.com/2556588/FE-DEPLOYER/releases/latest/download',
      autoCheckUpdates: true,
    }));

    fireEvent.click(within(dialog).getByRole('button', { name: '检查更新' }));
    await waitFor(() => expect(window.feDeployer.update.check).toHaveBeenCalled());
  });

  it('toggles monitor target environments, keeps at least one selected and saves the selection', async () => {
    const one = multiEnvironmentConfig();
    one.source = { ...one.source, refType: 'branch', defaultRef: 'main' };
    one.branchMonitor = { enabled: true, intervalMinutes: 5, autoDeploy: false };
    installApi([one], async () => one);
    render(<App />);

    await screen.findByDisplayValue('C:/multi');
    const defaultBox = screen.getByRole('checkbox', { name: '监听目标环境：默认环境' });
    const betaBox = screen.getByRole('checkbox', { name: '监听目标环境：测试环境' });
    expect(defaultBox).toBeChecked();
    expect(betaBox).not.toBeChecked();

    fireEvent.click(betaBox);
    expect(screen.getByRole('checkbox', { name: '监听目标环境：测试环境' })).toBeChecked();
    fireEvent.click(screen.getByRole('checkbox', { name: '监听目标环境：默认环境' }));
    expect(screen.getByRole('checkbox', { name: '监听目标环境：默认环境' })).not.toBeChecked();

    // 最后一个勾选不允许取消
    fireEvent.click(screen.getByRole('checkbox', { name: '监听目标环境：测试环境' }));
    expect(screen.getByRole('checkbox', { name: '监听目标环境：测试环境' })).toBeChecked();

    fireEvent.click(screen.getByRole('button', { name: '保存配置' }));
    await waitFor(() => expect(window.feDeployer.config.save).toHaveBeenCalled());
    expect(window.feDeployer.config.save).toHaveBeenCalledWith(expect.objectContaining({
      config: expect.objectContaining({ branchMonitor: expect.objectContaining({ environmentIds: ['env-beta'] }) }),
    }));
  });

  it('disables non-monitorable environments and blocks auto deploy when a selected target requires confirmation', async () => {
    const one = multiEnvironmentConfig();
    one.source = { ...one.source, refType: 'branch', defaultRef: 'main' };
    one.branchMonitor = { enabled: true, intervalMinutes: 5, autoDeploy: false };
    one.environments = [
      { ...one.environments![0]!, deploymentOverrides: { requireDeployConfirm: true } },
      { ...one.environments![1]!, sourceOverrides: { refType: 'branch', defaultRef: 'develop' } },
    ];
    installApi([one], async () => one);
    render(<App />);

    await screen.findByDisplayValue('C:/multi');
    const invalid = screen.getByRole('checkbox', { name: '监听目标环境：正式环境' });
    expect(invalid).toBeDisabled();
    expect(screen.getByText(/不可监听：覆盖了不同的目标分支/)).toBeInTheDocument();

    const autoSwitch = screen.getByRole('switch', { name: /有更新时无需确认，自动构建并发布/ });
    expect(autoSwitch).not.toBeDisabled();
    fireEvent.click(screen.getByRole('checkbox', { name: '监听目标环境：测试环境' }));
    expect(screen.getByRole('switch', { name: /有更新时无需确认，自动构建并发布/ })).toBeDisabled();
  });

  it('renders commit details on monitor check history records', async () => {
    const one = publicConfig('one', 'C:/one');
    one.source = { ...one.source, defaultRef: 'main' };
    one.branchMonitor = { enabled: true, intervalMinutes: 5, autoDeploy: false };
    installApi([one], async () => one);
    vi.mocked(window.feDeployer.branchMonitor.getHistory).mockResolvedValue([
      {
        checkedAt: '2026-12-24T07:41:53.000Z',
        configId: 'one',
        branch: 'main',
        remoteCommit: 'b'.repeat(40),
        checkpointCommit: 'a'.repeat(40),
        outcome: 'updateAvailable',
        commitCount: 25,
        commits: [{ sha: 'b'.repeat(40), subject: 'feat: add module' }],
        message: '发现新提交，等待确认发布',
      },
    ]);
    render(<App />);

    expect(await screen.findByText('feat: add module')).toBeInTheDocument();
    expect(screen.getByText('bbbbbbb')).toBeInTheDocument();
    expect(screen.getByText('等共 25 条')).toBeInTheDocument();
  });

  it('shows the update dialog again when a manual check finds an existing pending update', async () => {
    const one = publicConfig('one', 'C:/one');
    one.source = { ...one.source, defaultRef: 'main' };
    one.branchMonitor = { enabled: true, intervalMinutes: 5, autoDeploy: false };
    installApi([one], async () => one);
    const pending = monitorStatus('one', 'one', 'b'.repeat(40), { requireDeployConfirm: false });
    vi.mocked(window.feDeployer.branchMonitor.getStatus).mockResolvedValueOnce([]).mockResolvedValue([pending]);
    vi.mocked(window.feDeployer.branchMonitor.checkNow).mockResolvedValue({
      checkedAt: '2026-12-24T09:00:00.000Z',
      configId: 'one',
      branch: 'main',
      remoteCommit: 'b'.repeat(40),
      checkpointCommit: 'a'.repeat(40),
      outcome: 'updateAvailable',
      commitCount: 2,
      message: '存在待发布提交，已重新提示',
    });
    render(<App />);
    await screen.findByDisplayValue('C:/one');

    fireEvent.click(screen.getByRole('button', { name: '检查一次' }));

    const dialog = await screen.findByRole('dialog', { name: '远端分支更新' });
    expect(within(dialog).getByText(/one · main · 2 条新提交/)).toBeInTheDocument();
  });

  it('recovers a missing update dialog from a monitor check record', async () => {
    const one = publicConfig('one', 'C:/one');
    one.source = { ...one.source, defaultRef: 'main' };
    one.branchMonitor = { enabled: true, intervalMinutes: 5, autoDeploy: false };
    installApi([one], async () => one);
    const pending = monitorStatus('one', 'one', 'b'.repeat(40), { requireDeployConfirm: false });
    vi.mocked(window.feDeployer.branchMonitor.getStatus).mockResolvedValueOnce([]).mockResolvedValue([pending]);
    let checkListener: ((record: BranchMonitorCheckRecord) => void) | undefined;
    vi.mocked(window.feDeployer.branchMonitor.onCheck).mockImplementation((listener) => {
      checkListener = listener;
      return () => undefined;
    });
    render(<App />);
    await screen.findByDisplayValue('C:/one');
    await waitFor(() => expect(checkListener).toBeDefined());

    await act(async () => {
      checkListener?.({
        checkedAt: '2026-12-24T09:00:00.000Z',
        configId: 'one',
        branch: 'main',
        remoteCommit: 'b'.repeat(40),
        checkpointCommit: 'a'.repeat(40),
        outcome: 'updateAvailable',
        commitCount: 2,
        message: '存在待发布提交',
      });
    });

    const dialog = await screen.findByRole('dialog', { name: '远端分支更新' });
    expect(within(dialog).getByText(/one · main · 2 条新提交/)).toBeInTheDocument();
  });

  it('closes the update dialog when a manual deployment sync record arrives', async () => {
    const one = publicConfig('one', 'C:/one');
    one.source = { ...one.source, defaultRef: 'main' };
    one.branchMonitor = { enabled: true, intervalMinutes: 5, autoDeploy: false };
    installApi([one], async () => one);
    const pending = monitorStatus('one', 'one', 'b'.repeat(40), { requireDeployConfirm: false });
    vi.mocked(window.feDeployer.branchMonitor.getStatus).mockResolvedValueOnce([pending]).mockResolvedValue([]);
    let checkListener: ((record: BranchMonitorCheckRecord) => void) | undefined;
    vi.mocked(window.feDeployer.branchMonitor.onCheck).mockImplementation((listener) => {
      checkListener = listener;
      return () => undefined;
    });
    render(<App />);
    expect(await screen.findByRole('dialog', { name: '远端分支更新' })).toBeInTheDocument();
    await waitFor(() => expect(checkListener).toBeDefined());

    await act(async () => {
      checkListener?.({
        checkedAt: '2026-12-29T06:58:50.000Z',
        configId: 'one',
        branch: 'main',
        remoteCommit: 'b'.repeat(40),
        checkpointCommit: 'a'.repeat(40),
        outcome: 'publishSuccess',
        commitCount: 2,
        message: '手动发布成功：默认环境；监听检查点已同步',
      });
    });

    await waitFor(() => expect(screen.queryByRole('dialog', { name: '远端分支更新' })).not.toBeInTheDocument());
  });

  it('shows target environments in the update dialog and navigates on notification click', async () => {
    const one = publicConfig('one', 'C:/one');
    const two = publicConfig('two', 'C:/two');
    installApi([one, two], async (id) => id === 'one' ? one : two);
    const statusTwo = monitorStatus('two', 'two', 'b'.repeat(40));
    vi.mocked(window.feDeployer.branchMonitor.getStatus).mockResolvedValueOnce([]).mockResolvedValue([statusTwo]);
    let navigate: ((target: { configId: string; pendingCommit: string }) => void) | undefined;
    vi.mocked(window.feDeployer.branchMonitor.onNavigate).mockImplementation((listener) => {
      navigate = listener;
      return () => undefined;
    });

    render(<App />);
    await screen.findByDisplayValue('C:/one');
    await act(async () => { navigate?.({ configId: 'two', pendingCommit: 'b'.repeat(40) }); });

    await waitFor(() => expect(window.feDeployer.config.load).toHaveBeenCalledWith('two'));
    const dialog = await screen.findByRole('dialog', { name: '远端分支更新' });
    expect(within(dialog).getByText(/two · main · 2 条新提交/)).toBeInTheDocument();
    expect(within(dialog).getByText(/发布到：默认环境、测试环境.*测试环境要求输入配置名称确认/)).toBeInTheDocument();
    expect(await screen.findByDisplayValue('C:/two')).toBeInTheDocument();
  });

  it('keeps unsaved edits when navigation targets another config', async () => {
    const one = publicConfig('one', 'C:/one');
    const two = publicConfig('two', 'C:/two');
    installApi([one, two], async (id) => id === 'one' ? one : two);
    const statusTwo = monitorStatus('two', 'two', 'b'.repeat(40));
    vi.mocked(window.feDeployer.branchMonitor.getStatus).mockResolvedValueOnce([]).mockResolvedValue([statusTwo]);
    let navigate: ((target: { configId: string; pendingCommit: string }) => void) | undefined;
    vi.mocked(window.feDeployer.branchMonitor.onNavigate).mockImplementation((listener) => {
      navigate = listener;
      return () => undefined;
    });

    render(<App />);
    await screen.findByDisplayValue('C:/one');
    fireEvent.change(screen.getByDisplayValue('C:/one'), { target: { value: 'C:/one-edited' } });
    await act(async () => { navigate?.({ configId: 'two', pendingCommit: 'b'.repeat(40) }); });

    const dialog = await screen.findByRole('dialog', { name: '远端分支更新' });
    expect(within(dialog).getByText(/two · main/)).toBeInTheDocument();
    expect(window.feDeployer.config.load).not.toHaveBeenCalledWith('two');
    expect(screen.getByDisplayValue('C:/one-edited')).toBeInTheDocument();
    expect(screen.getByText(/未切换配置以免丢失编辑/)).toBeInTheDocument();
  });

  it('requires confirmation when any selected environment requires it and lists each target server', async () => {
    const one = multiEnvironmentConfig();
    one.server = { ...one.server, host: 'default.example.com', remotePath: '/srv/default' };
    one.environments = [
      { ...one.environments![0]!, deploymentOverrides: { requireDeployConfirm: true } },
      one.environments![1]!,
    ];
    installApi([one], async () => one);

    render(<App />);
    await screen.findByDisplayValue('C:/multi');
    fireEvent.click(screen.getByRole('button', { name: /默认环境/u }));
    fireEvent.click(screen.getByLabelText('测试环境'));
    fireEvent.click(screen.getByRole('button', { name: '开始构建并发布' }));

    const dialog = await screen.findByRole('dialog', { name: '确认发布' });
    expect(within(dialog).getByText(/以下目标环境已开启发布确认（测试环境）/)).toBeInTheDocument();
    expect(within(dialog).getByText('默认环境 服务器')).toBeInTheDocument();
    expect(within(dialog).getByText('default.example.com:22 · /srv/default')).toBeInTheDocument();
    expect(within(dialog).getByText('测试环境 服务器')).toBeInTheDocument();
    expect(within(dialog).getByText('192.0.2.10:22 · /srv/beta')).toBeInTheDocument();
    expect(window.feDeployer.deploy.start).not.toHaveBeenCalled();
  });

  it('uses the selected environment downloadUrl for the APK QR dialog', async () => {
    const base = multiEnvironmentConfig();
    const one = {
      ...base,
      project: { ...base.project, type: 'reactNative' as const },
      server: { ...base.server, host: 'default.example.com', downloadUrl: 'http://default.example.com/app.apk' },
      environments: [
        { ...base.environments![0]!, server: { ...base.environments![0]!.server, downloadUrl: 'http://192.0.2.10:8080/beta.apk' } },
        base.environments![1]!,
      ],
    };
    installApi([one], async () => one);
    vi.mocked(window.feDeployer.deploy.start).mockResolvedValue({ sessionId: 's', releaseId: 'r', status: 'success', message: '发布成功' });

    render(<App />);
    await screen.findByDisplayValue('C:/multi');
    fireEvent.change(screen.getByLabelText('发布环境'), { target: { value: 'env-beta' } });
    fireEvent.click(screen.getByRole('button', { name: '开始构建并发布' }));

    fireEvent.click(await screen.findByRole('button', { name: /APK 下载二维码/u }));
    const dialog = await screen.findByRole('dialog', { name: 'APK 下载二维码' });
    expect(within(dialog).getByText('http://192.0.2.10:8080/beta.apk')).toBeInTheDocument();
    expect(within(dialog).queryByText('http://default.example.com/app.apk')).not.toBeInTheDocument();
  });

  it('shows app settings saved only after the save completes and surfaces failures', async () => {
    const one = publicConfig('one', 'C:/one');
    installApi([one], async () => one);
    let resolveSave: ((value: Awaited<ReturnType<typeof window.feDeployer.appSettings.save>>) => void) | undefined;
    vi.mocked(window.feDeployer.appSettings.save).mockImplementationOnce(() => new Promise((resolve) => { resolveSave = resolve; }));

    render(<App />);
    await screen.findByDisplayValue('C:/one');
    fireEvent.click(screen.getByRole('button', { name: '管理配置' }));
    fireEvent.click(screen.getByRole('menuitem', { name: /应用设置/u }));
    const dialog = await screen.findByRole('dialog', { name: '应用设置' });

    fireEvent.click(within(dialog).getByRole('button', { name: '保存设置' }));
    expect(within(dialog).queryByText('设置已保存')).not.toBeInTheDocument();
    await act(async () => { resolveSave?.({ autoCheckUpdates: true }); });
    expect(await within(dialog).findByText('设置已保存')).toBeInTheDocument();

    vi.mocked(window.feDeployer.appSettings.save).mockRejectedValueOnce(new Error('磁盘只读'));
    fireEvent.click(within(dialog).getByRole('button', { name: '保存设置' }));
    expect(await within(dialog).findByText('磁盘只读')).toBeInTheDocument();
    expect(within(dialog).queryByText('设置已保存')).not.toBeInTheDocument();
  });

  it('requires explicit confirmation before overwriting a corrupt config file', async () => {
    const one = publicConfig('one', 'C:/one');
    installApi([one], async () => one);
    const saveMock = vi.mocked(window.feDeployer.config.save);
    saveMock.mockRejectedValueOnce(new Error('[config-corrupt] 已保存的配置文件损坏或无法解析'));

    render(<App />);
    await screen.findByDisplayValue('C:/one');
    fireEvent.click(screen.getByRole('button', { name: '保存配置' }));

    const dialog = await screen.findByRole('dialog', { name: '覆盖损坏的配置？' });
    expect(within(dialog).getByText(/先把原文件备份为 \.corrupt-<时间戳>\.bak/u)).toBeInTheDocument();
    expect(saveMock).toHaveBeenCalledTimes(1);
    expect(saveMock).toHaveBeenLastCalledWith(expect.not.objectContaining({ overwriteCorrupt: true }));

    fireEvent.click(within(dialog).getByRole('button', { name: '确认覆盖' }));
    await waitFor(() => expect(saveMock).toHaveBeenCalledTimes(2));
    expect(saveMock).toHaveBeenLastCalledWith(expect.objectContaining({ overwriteCorrupt: true }));
    expect(await screen.findByText(/损坏的原文件已备份为 \.corrupt-<时间戳>\.bak/u)).toBeInTheDocument();
    expect(screen.queryByRole('dialog', { name: '覆盖损坏的配置？' })).not.toBeInTheDocument();
  });

  it('clears typed credentials when switching the authentication method', async () => {
    const one = publicConfig('one', 'C:/one');
    installApi([one], async () => one);

    render(<App />);
    await screen.findByDisplayValue('C:/one');
    const passwordInput = screen.getByLabelText(/^SSH 密码/u);
    fireEvent.change(passwordInput, { target: { value: 'secret' } });
    expect(passwordInput).toHaveValue('secret');

    fireEvent.change(screen.getByLabelText('认证方式'), { target: { value: 'privateKey' } });
    fireEvent.change(screen.getByLabelText('认证方式'), { target: { value: 'password' } });
    expect(screen.getByLabelText(/^SSH 密码/u)).toHaveValue('');
  });

  it('offers a downloaded update in a banner and installs only on explicit confirmation', async () => {
    const one = publicConfig('one', 'C:/one');
    installApi([one], async () => one);
    const statusMock = window.feDeployer.update.getStatus as unknown as { mockResolvedValue: (value: unknown) => unknown };
    statusMock.mockResolvedValue({
      supported: true,
      currentVersion: '1.0.0',
      latestVersion: '1.0.1',
      checking: false,
      available: true,
      downloaded: true,
    });

    render(<App />);
    await screen.findByDisplayValue('C:/one');
    expect(await screen.findByText(/发现新版本 1.0.1/u)).toBeInTheDocument();
    const installButton = screen.getByRole('button', { name: '立即更新并重启' });
    fireEvent.click(installButton);
    await waitFor(() => expect(window.feDeployer.update.install).toHaveBeenCalled());
    expect(await screen.findByText('正在准备重启并安装新版本…')).toBeInTheDocument();
  });
});
