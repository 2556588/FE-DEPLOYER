// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { ProjectsView } from '../src/renderer/modules/projects';
import { stubFeDeployer } from './helpers/stub-fe-api';
import type { DevServerInstance } from '../src/shared/dev-server-types';
import type { PublicProjectRecord } from '../src/shared/project-types';

function project(overrides: Partial<PublicProjectRecord> = {}): PublicProjectRecord {
  return {
    id: 'p1',
    name: '演示项目',
    directory: 'C:/code/demo',
    tags: [],
    pinned: false,
    preferredEditor: 'auto',
    devCommands: [{ id: 'dev1', label: 'dev', program: 'npm.cmd', args: ['run', 'dev'], envKeys: [], source: 'script', isDefault: true }],
    deployConfigIds: ['cfg-1'],
    createdAt: '2026-12-31T00:00:00.000Z',
    updatedAt: '2026-12-31T00:00:00.000Z',
    pendingDirectory: false,
    ...overrides,
  };
}

function runningServer(overrides: Partial<DevServerInstance> = {}): DevServerInstance {
  return {
    id: 'inst-1',
    projectId: 'p1',
    presetId: 'dev1',
    label: 'dev',
    directory: 'C:/code/demo',
    program: 'npm.cmd',
    args: ['run', 'dev'],
    status: 'running',
    pid: 4321,
    startedAt: '2026-12-31T00:00:00.000Z',
    ...overrides,
  };
}

describe('ProjectsView', () => {
  it('lists projects with git branch and dirty badges after refresh', async () => {
    const api = stubFeDeployer({
      git: { status: vi.fn(async () => ({ currentCommit: 'a'.repeat(40), currentBranch: 'feat/workbench', detached: false, dirty: true, modifiedFiles: ['a.ts'], untrackedFiles: [], stagedFiles: [] })) },
    });
    api.projects.list = vi.fn(async () => [project()]);
    render(<ProjectsView onOpenConfig={vi.fn()} onNotice={vi.fn()} />);
    expect(await screen.findByText('演示项目')).toBeInTheDocument();
    fireEvent.click(await screen.findByRole('button', { name: '刷新状态' }));
    await waitFor(() => expect(api.git.status).toHaveBeenCalledWith('C:/code/demo'));
    expect(await screen.findByText(/feat\/workbench/)).toBeInTheDocument();
    expect(screen.getByText(/工作区有未提交变更/)).toBeInTheDocument();
  });

  it('offers one-click project creation from existing deploy configs', async () => {
    const api = stubFeDeployer({
      projects: {
        suggestFromDeployConfigs: vi.fn(async () => [{ directory: 'C:/code/from-config', name: 'from-config', deployConfigIds: ['cfg-9'], devScripts: ['dev'], alreadyManaged: false }]),
        save: vi.fn(async () => project({ id: 'new-1', name: 'from-config', directory: 'C:/code/from-config' })),
      },
    });
    render(<ProjectsView onOpenConfig={vi.fn()} onNotice={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: '从现有发布配置一键生成' }));
    const dialog = await screen.findByRole('dialog', { name: '从现有发布配置生成项目' });
    expect(within(dialog).getByText(/C:\/code\/from-config/)).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: /纳管选中项目/ }));
    await waitFor(() => expect(api.projects.save).toHaveBeenCalled());
    expect(vi.mocked(api.projects.save).mock.calls[0]?.[0]).toMatchObject({ directory: 'C:/code/from-config', deployConfigIds: ['cfg-9'] });
  });

  it('rebinds a pendingDirectory project through the directory picker', async () => {
    const api = stubFeDeployer({
      dialog: { chooseDirectory: vi.fn(async () => 'D:/real/path'), chooseFile: vi.fn(async () => undefined) },
      projects: {
        save: vi.fn(async () => project({ directory: 'D:/real/path', pendingDirectory: false })),
        list: vi.fn(async () => [project({ directory: '', pendingDirectory: true })]),
      },
    });
    const onNotice = vi.fn();
    render(<ProjectsView onOpenConfig={vi.fn()} onNotice={onNotice} />);
    fireEvent.click(await screen.findByRole('button', { name: '重新绑定目录' }));
    await waitFor(() => expect(api.projects.save).toHaveBeenCalled());
    expect(vi.mocked(api.projects.save).mock.calls[0]?.[0]).toMatchObject({ id: 'p1', directory: 'D:/real/path' });
    await waitFor(() => expect(onNotice).toHaveBeenCalledWith('success', expect.stringContaining('已重新绑定')));
  });

  it('starts and stops managed dev servers and opens the stripped log drawer', async () => {
    let instance: DevServerInstance | undefined;
    const api = stubFeDeployer({
      projects: { list: vi.fn(async () => [project()]) },
      devServer: {
        list: vi.fn(async () => (instance ? [instance] : [])),
        start: vi.fn(async () => { instance = runningServer(); return instance; }),
        stop: vi.fn(async () => { instance = undefined; }),
        logs: vi.fn(async () => ['listening on http://localhost:5173/']),
      },
    });
    render(<ProjectsView onOpenConfig={vi.fn()} onNotice={vi.fn()} />);
    const startButton = await screen.findByRole('button', { name: '启动 dev' });
    fireEvent.click(startButton);
    await waitFor(() => expect(api.devServer.start).toHaveBeenCalledWith(expect.objectContaining({ projectId: 'p1', presetId: 'dev1', directory: 'C:/code/demo' })));
    fireEvent.click(within(screen.getByRole('region', { name: /演示项目/ })).getByRole('button', { name: '停止 dev' }));
    await waitFor(() => expect(api.devServer.stop).toHaveBeenCalledWith('inst-1'));

    api.devServer.list = vi.fn(async () => [runningServer()]);
    // 日志按钮依赖 2 秒轮询刷新，findBy 超时需大于轮询间隔
    fireEvent.click(await screen.findByRole('button', { name: '日志' }, { timeout: 4000 }));
    const drawer = await screen.findByRole('dialog', { name: '托管服务日志' });
    expect(within(drawer).getByText('listening on http://localhost:5173/')).toBeInTheDocument();
  });

  it('kills an external port occupier after confirmation', async () => {
    const api = stubFeDeployer({
      ports: { list: vi.fn(async () => [{ address: '0.0.0.0', port: 8080, pid: 999 }]), kill: vi.fn(async () => ({ ok: true })) },
    });
    render(<ProjectsView onOpenConfig={vi.fn()} onNotice={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: '端口占用' }));
    const dialog = await screen.findByRole('dialog', { name: '本机端口占用' });
    expect(within(dialog).getByText('8080')).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: /终止进程 999/ }));
    await waitFor(() => expect(api.ports.kill).toHaveBeenCalledWith(999));
  });

  it('scans configured roots and adds selected candidates', async () => {
    const api = stubFeDeployer({
      projects: {
        scanRoots: vi.fn(async () => [{ directory: 'C:/code/candidate', name: 'candidate', hasPackageJson: true, hasGit: false, scripts: ['dev'] }]),
        save: vi.fn(async () => project({ id: 'c1', name: 'candidate', directory: 'C:/code/candidate' })),
        list: vi.fn(async () => []),
      },
    });
    render(<ProjectsView onOpenConfig={vi.fn()} onNotice={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: '扫描目录' }));
    const dialog = await screen.findByRole('dialog', { name: '扫描项目目录' });
    expect(within(dialog).getByText(/C:\/code\/candidate/)).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('checkbox', { name: /candidate/ }));
    fireEvent.click(within(dialog).getByRole('button', { name: /添加选中项目/ }));
    await waitFor(() => expect(api.projects.save).toHaveBeenCalled());
    expect(vi.mocked(api.projects.save).mock.calls[0]?.[0]).toMatchObject({ directory: 'C:/code/candidate' });
  });

  it('jumps to the deploy module from a linked config chip', async () => {
    stubFeDeployer({ projects: { list: vi.fn(async () => [project()]) } });
    const onOpenConfig = vi.fn();
    render(<ProjectsView onOpenConfig={onOpenConfig} onNotice={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: /配置 cfg-1/ }));
    expect(onOpenConfig).toHaveBeenCalledWith('cfg-1');
  });
});
