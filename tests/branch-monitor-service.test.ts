import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BranchMonitorService } from '../src/main/services/branch-monitor-service';
import type { BranchMonitorNotificationEvent } from '../src/main/services/branch-monitor-service';
import { DEFAULT_CONFIG } from '../src/shared/config-schema';
import { UserFacingError } from '../src/shared/errors';
import type { StoredDeployConfig } from '../src/shared/config-types';

describe('BranchMonitorService', () => {
  it('persists baseline and unchanged check history newest first with a 50-record limit', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'fe-deployer-monitor-history-'));
    const config: StoredDeployConfig = structuredClone(DEFAULT_CONFIG);
    config.id = 'history';
    config.project.directory = directory;
    config.source.defaultRef = 'main';
    config.branchMonitor.enabled = true;
    const service = new BranchMonitorService({
      stateFile: path.join(directory, 'monitor-state.json'),
      listConfigs: async () => [config],
      git: { getRemoteBranchCommit: async () => 'a'.repeat(40), getCommitSummaries: async () => [] } as never,
      deploy: async () => ({ status: 'success' }),
      onUpdate: () => undefined,
    });
    try {
      await service.checkNow('history');
      for (let index = 0; index < 55; index += 1) await service.checkNow('history');
      const history = await service.getHistory('history');
      expect(history).toHaveLength(50);
      expect(history[0]).toMatchObject({ configId: 'history', branch: 'main', remoteCommit: 'a'.repeat(40), outcome: 'unchanged' });
      expect(history.at(-1)).toMatchObject({ outcome: 'unchanged' });
      expect(history.every((record) => record.outcome === 'unchanged')).toBe(true);
      expect(Date.parse(history[0]!.checkedAt)).toBeGreaterThanOrEqual(Date.parse(history.at(-1)!.checkedAt));
    } finally {
      service.stop();
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  it('joins an already running check and returns its eventual record', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'fe-deployer-monitor-join-'));
    const config: StoredDeployConfig = structuredClone(DEFAULT_CONFIG);
    config.id = 'join';
    config.project.directory = directory;
    config.source.defaultRef = 'main';
    config.branchMonitor.enabled = true;
    let finishFetch: (commit: string) => void = () => undefined;
    let markFetchStarted: () => void = () => undefined;
    const fetchStarted = new Promise<void>((resolve) => { markFetchStarted = resolve; });
    const getRemoteBranchCommit = vi.fn(() => new Promise<string>((resolve) => {
      finishFetch = resolve;
      markFetchStarted();
    }));
    const service = new BranchMonitorService({
      stateFile: path.join(directory, 'monitor-state.json'),
      listConfigs: async () => [config],
      git: { getRemoteBranchCommit, getCommitSummaries: async () => [] } as never,
      deploy: async () => ({ status: 'success' }),
      onUpdate: () => undefined,
    });
    try {
      const firstCheck = service.checkNow('join');
      await fetchStarted;
      const joinedCheck = service.checkNow('join');
      finishFetch('a'.repeat(40));
      const [firstRecord, joinedRecord] = await Promise.all([firstCheck, joinedCheck]);
      expect(firstRecord).toMatchObject({ configId: 'join', outcome: 'baseline' });
      expect(joinedRecord).toEqual(firstRecord);
      expect(getRemoteBranchCommit).toHaveBeenCalledTimes(1);
      expect(await service.getHistory('join')).toHaveLength(1);
    } finally {
      service.stop();
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  it('establishes a first-run baseline and reports only later commits', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'fe-deployer-monitor-'));
    const config: StoredDeployConfig = structuredClone(DEFAULT_CONFIG);
    config.id = 'demo';
    config.project.directory = directory;
    config.source.defaultRef = 'main';
    config.branchMonitor.enabled = true;
    let remoteCommit = 'a'.repeat(40);
    const updates: unknown[] = [];
    const service = new BranchMonitorService({
      stateFile: path.join(directory, 'monitor-state.json'),
      listConfigs: async () => [config],
      git: {
        getRemoteBranchCommit: async () => remoteCommit,
        getCommitSummaries: async () => [{ sha: 'bbbbbbb', subject: 'add release page' }],
      } as never,
      deploy: async () => ({ status: 'success' }),
      onUpdate: (update) => updates.push(update),
      setInterval: () => 1 as never,
      clearInterval: () => undefined,
    });
    try {
      await service.checkNow('demo');
      expect(updates).toHaveLength(0);
      remoteCommit = 'b'.repeat(40);
      await service.checkNow('demo');
      expect(updates).toHaveLength(1);
      expect(updates[0]).toMatchObject({ configId: 'demo', pendingCommit: 'b'.repeat(40), commits: [{ sha: 'bbbbbbb', subject: 'add release page' }] });
      expect(await service.getHistory('demo')).toMatchObject([{ outcome: 'updateAvailable', commitCount: 1 }, { outcome: 'baseline' }]);
    } finally {
      service.stop();
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  it('retains the pending update when automatic deployment fails', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'fe-deployer-monitor-failed-'));
    const config: StoredDeployConfig = structuredClone(DEFAULT_CONFIG);
    config.id = 'failed';
    config.project.directory = directory;
    config.source.defaultRef = 'main';
    config.branchMonitor = { enabled: true, intervalMinutes: 5, autoDeploy: true };
    const stateFile = path.join(directory, 'monitor-state.json');
    await fs.writeFile(stateFile, JSON.stringify([{ configId: 'failed', identity: `origin\u0000main`, checkpointCommit: 'a'.repeat(40) }]));
    const service = new BranchMonitorService({
      stateFile,
      listConfigs: async () => [config],
      git: { getRemoteBranchCommit: async () => 'b'.repeat(40), getCommitSummaries: async () => [{ sha: 'bbbbbbb', subject: 'new' }] } as never,
      deploy: async () => ({ status: 'failed' }),
      onUpdate: () => undefined,
    });
    try {
      await service.checkNow('failed');
      expect(await service.getStatus()).toMatchObject([{ configId: 'failed', pendingCommit: 'b'.repeat(40) }]);
      expect(await service.getHistory('failed')).toMatchObject([{ outcome: 'publishFailed' }]);
    } finally {
      service.stop();
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  it('defers auto-deploy when canAutoDeploy returns false while still emitting update available', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'fe-deployer-monitor-cangate-'));
    const config: StoredDeployConfig = structuredClone(DEFAULT_CONFIG);
    config.id = 'cangate';
    config.project.directory = directory;
    config.source.defaultRef = 'main';
    config.branchMonitor = { enabled: true, intervalMinutes: 5, autoDeploy: true };
    const stateFile = path.join(directory, 'monitor-state.json');
    await fs.writeFile(stateFile, JSON.stringify([{ configId: 'cangate', identity: 'origin\u0000main', checkpointCommit: 'a'.repeat(40) }]));
    const deployMock = vi.fn(async () => ({ status: 'success' as const }));
    const updates: unknown[] = [];
    const notifications: BranchMonitorNotificationEvent[] = [];
    const service = new BranchMonitorService({
      stateFile,
      listConfigs: async () => [config],
      git: { getRemoteBranchCommit: async () => 'b'.repeat(40), getCommitSummaries: async () => [{ sha: 'bbbbbbb', subject: 'new' }] } as never,
      deploy: deployMock,
      onUpdate: (update) => updates.push(update),
      onNotify: (event) => notifications.push(event),
      isProjectBusy: () => false,
      // Dev Server 托管中：仍 fetch 并提示新提交，仅暂缓自动发布（不记 skippedBusy）。
      canAutoDeploy: () => false,
    });
    try {
      await service.checkNow('cangate');
      expect(deployMock).not.toHaveBeenCalled();
      expect(updates).toHaveLength(1);
      expect(notifications).toHaveLength(1);
      expect((await service.getHistory('cangate'))[0]).toMatchObject({ outcome: 'updateAvailable' });
      expect(await service.getStatus()).toMatchObject([{ configId: 'cangate', pendingCommit: 'b'.repeat(40) }]);

      // 同一待发布提交的下一轮不重复通知，也不自动发布。
      await service.checkNow('cangate');
      expect(notifications).toHaveLength(1);
      expect(deployMock).not.toHaveBeenCalled();
    } finally {
      service.stop();
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  it('defers auto publish outside the publish window and publishes once inside it', async () => {    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'fe-deployer-monitor-window-'));
    const config: StoredDeployConfig = structuredClone(DEFAULT_CONFIG);
    config.id = 'windowed';
    config.project.directory = directory;
    config.source.defaultRef = 'main';
    config.branchMonitor = { enabled: true, intervalMinutes: 5, autoDeploy: true };
    const stateFile = path.join(directory, 'monitor-state.json');
    await fs.writeFile(stateFile, JSON.stringify([{ configId: 'windowed', identity: 'origin\u0000main', checkpointCommit: 'a'.repeat(40) }]));
    const deployMock = vi.fn(async () => ({ status: 'success' as const }));
    const notifications: BranchMonitorNotificationEvent[] = [];
    const service = new BranchMonitorService({
      stateFile,
      listConfigs: async () => [config],
      git: { getRemoteBranchCommit: async () => 'b'.repeat(40), getCommitSummaries: async () => [{ sha: 'bbbbbbb', subject: 'new' }] } as never,
      deploy: deployMock,
      onUpdate: () => undefined,
      onNotify: (event) => notifications.push(event),
    });
    // 构造必然不含当前时刻的窗口（现在 +3 小时起，持续 1 小时）与必然覆盖当前时刻的窗口（前后各 1 小时）。
    const now = new Date();
    const shiftedHour = (delta: number) => String((now.getHours() + delta + 24) % 24).padStart(2, '0');
    config.branchMonitor.publishWindow = { start: `${shiftedHour(3)}:05`, end: `${shiftedHour(4)}:05` };
    try {
      await service.checkNow('windowed');
      expect(deployMock).not.toHaveBeenCalled();
      expect(await service.getHistory('windowed')).toMatchObject([{ outcome: 'windowDeferred' }]);
      expect((await service.getHistory('windowed'))[0]?.message).toContain('发布窗口');
      expect(await service.getStatus()).toMatchObject([{ configId: 'windowed', pendingCommit: 'b'.repeat(40) }]);
      expect(notifications).toHaveLength(1);
      // 同一待发布提交的第二轮窗口外检查不再重复通知，也不发布。
      await service.checkNow('windowed');
      expect(notifications).toHaveLength(1);
      expect(deployMock).not.toHaveBeenCalled();

      // 窗口覆盖当前时刻后，下一轮检查自动发布并前移检查点。
      config.branchMonitor.publishWindow = { start: `${shiftedHour(-1)}:05`, end: `${shiftedHour(1)}:05` };
      await service.checkNow('windowed');
      expect(deployMock).toHaveBeenCalledTimes(1);
      const history = await service.getHistory('windowed');
      expect(history[0]).toMatchObject({ outcome: 'publishSuccess' });
      expect(await service.getStatus()).toEqual([]);
    } finally {
      service.stop();
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  it('filters new commits by subject prefixes and merges later commits while a pending update exists', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'fe-deployer-monitor-prefix-'));
    const config: StoredDeployConfig = structuredClone(DEFAULT_CONFIG);
    config.id = 'prefixed';
    config.project.directory = directory;
    config.source.defaultRef = 'main';
    config.branchMonitor = { enabled: true, intervalMinutes: 5, autoDeploy: false, subjectPrefixes: ['[deploy]', 'release:'] };
    let remoteCommit = 'a'.repeat(40);
    const summaries = new Map<string, { sha: string; subject: string }[]>();
    const updates: unknown[] = [];
    const service = new BranchMonitorService({
      stateFile: path.join(directory, 'monitor-state.json'),
      listConfigs: async () => [config],
      git: {
        getRemoteBranchCommit: async () => remoteCommit,
        getCommitSummaries: async (_directory: string, _from: string, to: string) => summaries.get(to) ?? [],
      } as never,
      deploy: async () => ({ status: 'success' }),
      onUpdate: (update) => updates.push(update),
    });
    try {
      await service.checkNow('prefixed');
      expect(updates).toHaveLength(0);
      // 全部新提交都不匹配前缀：检查点直接前移，不进入待发布流程。
      remoteCommit = 'b'.repeat(40);
      summaries.set('b'.repeat(40), [{ sha: 'ccccccc', subject: 'docs: update readme' }]);
      await service.checkNow('prefixed');
      let history = await service.getHistory('prefixed');
      expect(history[0]).toMatchObject({ outcome: 'unchanged', commitCount: 1 });
      expect(history[0]?.message).toContain('[deploy]');
      expect(await service.getStatus()).toEqual([]);
      expect(updates).toHaveLength(0);

      // 命中前缀的新提交进入待发布流程。
      remoteCommit = 'd'.repeat(40);
      summaries.set('d'.repeat(40), [{ sha: 'eeeeeee', subject: '[deploy] ship it' }]);
      await service.checkNow('prefixed');
      history = await service.getHistory('prefixed');
      expect(history[0]).toMatchObject({ outcome: 'updateAvailable', commitCount: 1 });
      expect(updates).toHaveLength(1);
      expect(await service.getStatus()).toMatchObject([{ configId: 'prefixed', pendingCommit: 'd'.repeat(40), commits: [{ sha: 'eeeeeee', subject: '[deploy] ship it' }] }]);

      // 已有待发布时，不匹配前缀的新提交并入待发布，不被过滤拦截。
      remoteCommit = 'f'.repeat(40);
      summaries.set('f'.repeat(40), [{ sha: 'ggggggg', subject: 'docs: typo' }]);
      await service.checkNow('prefixed');
      history = await service.getHistory('prefixed');
      expect(history[0]).toMatchObject({ outcome: 'updateAvailable', commitCount: 1 });
      expect(updates).toHaveLength(2);
      expect(await service.getStatus()).toMatchObject([{ configId: 'prefixed', pendingCommit: 'f'.repeat(40), commits: [{ sha: 'ggggggg', subject: 'docs: typo' }] }]);
    } finally {
      service.stop();
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  it('records skipped busy checks and removes history with a deleted config', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'fe-deployer-monitor-busy-'));
    const config: StoredDeployConfig = structuredClone(DEFAULT_CONFIG);
    config.id = 'busy';
    config.project.directory = directory;
    config.source.defaultRef = 'main';
    config.branchMonitor.enabled = true;
    const service = new BranchMonitorService({
      stateFile: path.join(directory, 'monitor-state.json'),
      listConfigs: async () => [config],
      git: { getRemoteBranchCommit: vi.fn(async () => 'a'.repeat(40)), getCommitSummaries: async () => [] } as never,
      deploy: async () => ({ status: 'success' }),
      onUpdate: () => undefined,
      isProjectBusy: () => true,
    });
    try {
      await service.checkNow('busy');
      expect(await service.getHistory('busy')).toMatchObject([{ outcome: 'skippedBusy' }]);
      await service.removeConfig('busy');
      expect(await service.getHistory('busy')).toEqual([]);
    } finally {
      service.stop();
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  it('does not auto deploy or bypass a required configuration-name confirmation', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'fe-deployer-monitor-confirm-'));
    const config: StoredDeployConfig = structuredClone(DEFAULT_CONFIG);
    config.id = 'confirm';
    config.displayName = 'Production';
    config.project.directory = directory;
    config.source.defaultRef = 'main';
    config.branchMonitor = { enabled: true, intervalMinutes: 5, autoDeploy: true };
    config.deployment.requireDeployConfirm = true;
    const stateFile = path.join(directory, 'monitor-state.json');
    await fs.writeFile(stateFile, JSON.stringify([{ configId: 'confirm', identity: `origin\u0000main`, checkpointCommit: 'a'.repeat(40) }]));
    const deploy = vi.fn(async () => ({ status: 'success' }));
    const updates: unknown[] = [];
    const service = new BranchMonitorService({ stateFile, listConfigs: async () => [config], git: {
      getRemoteBranchCommit: async () => 'b'.repeat(40), getCommitSummaries: async () => [{ sha: 'bbbbbbb', subject: 'new' }],
    } as never, deploy, onUpdate: (update) => updates.push(update) });
    try {
      await service.checkNow('confirm');
      expect(deploy).not.toHaveBeenCalled();
      expect(updates).toMatchObject([{ phase: 'updateAvailable', requireDeployConfirm: true }]);
      await expect(service.resolvePending('confirm', 'deployed', 'bbbbbbb new')).rejects.toThrow('必须输入完整配置名称');
      await service.resolvePending('confirm', 'deployed', 'bbbbbbb new', 'Production');
      expect(deploy).toHaveBeenCalledTimes(1);
    } finally {
      service.stop();
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  it('publishes selected environments in config order and requires confirmation when any target needs it', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'fe-deployer-monitor-multi-'));
    const config = multiEnvironmentConfig(directory);
    config.branchMonitor.environmentIds = ['env-test', 'default'];
    const stateFile = path.join(directory, 'monitor-state.json');
    await fs.writeFile(stateFile, JSON.stringify([{ configId: config.id, identity: 'origin\0main', checkpointCommit: 'a'.repeat(40) }]));
    const deploy = vi.fn(async () => ({ status: 'success', message: '发布成功：默认环境' }));
    const updates: unknown[] = [];
    const notifications: BranchMonitorNotificationEvent[] = [];
    const service = new BranchMonitorService({
      stateFile,
      listConfigs: async () => [config],
      git: {
        getRemoteBranchCommit: async () => 'b'.repeat(40),
        getCommitSummaries: async () => [
          { sha: 'bbbbbbb', subject: 'feat: add dashboard' },
          { sha: 'ccccccc', subject: 'fix: typo' },
        ],
      } as never,
      deploy,
      onUpdate: (update) => updates.push(update),
      onNotify: (event) => notifications.push(event),
    });
    try {
      await service.checkNow(config.id);
      expect(updates[0]).toMatchObject({
        phase: 'updateAvailable',
        requireDeployConfirm: true,
        environments: [
          { id: 'default', name: '默认环境', requiresDeployConfirm: false },
          { id: 'env-test', name: '测试', requiresDeployConfirm: true },
        ],
      });
      expect(notifications[0]).toMatchObject({
        kind: 'updateAvailable',
        configId: config.id,
        commitCount: 2,
        environments: [
          { id: 'default', name: '默认环境' },
          { id: 'env-test', name: '测试' },
        ],
      });
      const history = await service.getHistory(config.id);
      expect(history[0]).toMatchObject({
        outcome: 'updateAvailable',
        commitCount: 2,
        commits: [{ sha: 'bbbbbbb', subject: 'feat: add dashboard' }, { sha: 'ccccccc', subject: 'fix: typo' }],
      });

      await expect(service.resolvePending(config.id, 'deployed', '发布说明')).rejects.toThrow('必须输入完整配置名称');
      expect(deploy).not.toHaveBeenCalled();
      await service.resolvePending(config.id, 'deployed', '发布说明', 'Multi');
      expect(deploy).toHaveBeenCalledWith(expect.objectContaining({
        environmentIds: ['default', 'env-test'],
        releaseNotes: '发布说明',
      }));
      expect(notifications.map((event) => event.kind)).toEqual(['updateAvailable', 'deploySuccess']);
      expect((await service.getHistory(config.id))[0]).toMatchObject({
        outcome: 'publishSuccess',
        message: expect.stringContaining('默认环境、测试'),
        commits: [{ sha: 'bbbbbbb', subject: 'feat: add dashboard' }, { sha: 'ccccccc', subject: 'fix: typo' }],
      });
      expect(await service.getStatus()).toEqual([]);
    } finally {
      service.stop();
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  it('auto deploys all selected environments in config order when none requires confirmation', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'fe-deployer-monitor-auto-multi-'));
    const config = multiEnvironmentConfig(directory);
    config.branchMonitor = { enabled: true, intervalMinutes: 5, autoDeploy: true, environmentIds: ['env-test', 'default'] };
    config.environments![0]!.deploymentOverrides = undefined;
    const stateFile = path.join(directory, 'monitor-state.json');
    await fs.writeFile(stateFile, JSON.stringify([{ configId: config.id, identity: 'origin\0main', checkpointCommit: 'a'.repeat(40) }]));
    const deploy = vi.fn(async () => ({ status: 'success', message: '全部 2 个环境发布成功：默认环境：成功；测试环境：成功' }));
    const notifications: BranchMonitorNotificationEvent[] = [];
    const updates: unknown[] = [];
    const service = new BranchMonitorService({
      stateFile,
      listConfigs: async () => [config],
      git: { getRemoteBranchCommit: async () => 'b'.repeat(40), getCommitSummaries: async () => [{ sha: 'bbbbbbb', subject: 'new' }] } as never,
      deploy,
      onUpdate: (update) => updates.push(update),
      onNotify: (event) => notifications.push(event),
    });
    try {
      await service.checkNow(config.id);
      expect(deploy).toHaveBeenCalledWith(expect.objectContaining({ environmentIds: ['default', 'env-test'] }));
      expect(updates).toMatchObject([{ phase: 'deploying', environments: [{ id: 'default' }, { id: 'env-test' }] }]);
      expect(notifications).toMatchObject([{ kind: 'deploySuccess', trigger: 'auto', environments: [{ id: 'default' }, { id: 'env-test' }] }]);
      expect((await service.getHistory(config.id))[0]).toMatchObject({ outcome: 'publishSuccess', message: '自动发布成功：默认环境、测试' });
      expect(await service.getStatus()).toEqual([]);
    } finally {
      service.stop();
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  it('does not auto deploy when a selected environment override requires confirmation', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'fe-deployer-monitor-auto-confirm-'));
    const config = multiEnvironmentConfig(directory);
    config.branchMonitor = { enabled: true, intervalMinutes: 5, autoDeploy: true, environmentIds: ['default', 'env-test'] };
    const stateFile = path.join(directory, 'monitor-state.json');
    await fs.writeFile(stateFile, JSON.stringify([{ configId: config.id, identity: 'origin\0main', checkpointCommit: 'a'.repeat(40) }]));
    const deploy = vi.fn(async () => ({ status: 'success' }));
    const updates: Array<{ requireDeployConfirm?: boolean }> = [];
    const service = new BranchMonitorService({
      stateFile,
      listConfigs: async () => [config],
      git: { getRemoteBranchCommit: async () => 'b'.repeat(40), getCommitSummaries: async () => [{ sha: 'bbbbbbb', subject: 'new' }] } as never,
      deploy,
      onUpdate: (update) => updates.push(update),
    });
    try {
      await service.checkNow(config.id);
      expect(deploy).not.toHaveBeenCalled();
      expect(updates).toMatchObject([{ phase: 'updateAvailable', requireDeployConfirm: true }]);
      expect(await service.getStatus()).toMatchObject([{ configId: config.id, requireDeployConfirm: true }]);
    } finally {
      service.stop();
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  it('keeps the pending commit after a partial multi-environment failure and only notifies failure once per commit', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'fe-deployer-monitor-partial-'));
    const config = multiEnvironmentConfig(directory);
    config.branchMonitor = { enabled: true, intervalMinutes: 5, autoDeploy: true, environmentIds: ['default', 'env-test'] };
    config.environments![0]!.deploymentOverrides = undefined;
    const stateFile = path.join(directory, 'monitor-state.json');
    await fs.writeFile(stateFile, JSON.stringify([{ configId: config.id, identity: 'origin\0main', checkpointCommit: 'a'.repeat(40) }]));
    const deploy = vi.fn(async () => ({
      status: 'partialSuccess',
      message: '多环境发布结束（成功 1/2）：默认环境：成功；测试环境：失败（boom）',
    }));
    const notifications: BranchMonitorNotificationEvent[] = [];
    const service = new BranchMonitorService({
      stateFile,
      listConfigs: async () => [config],
      git: { getRemoteBranchCommit: async () => 'b'.repeat(40), getCommitSummaries: async () => [{ sha: 'bbbbbbb', subject: 'new' }] } as never,
      deploy,
      onUpdate: () => undefined,
      onNotify: (event) => notifications.push(event),
    });
    try {
      await service.checkNow(config.id);
      expect((await service.getHistory(config.id))[0]).toMatchObject({
        outcome: 'publishFailed',
        message: expect.stringContaining('测试'),
      });
      expect(await service.getStatus()).toMatchObject([{ configId: config.id, pendingCommit: 'b'.repeat(40) }]);
      expect(notifications.filter((event) => event.kind === 'deployFailed')).toHaveLength(1);

      await service.checkNow(config.id);
      expect(deploy).toHaveBeenCalledTimes(2);
      expect((await service.getHistory(config.id))[0]?.outcome).toBe('publishFailed');
      expect(notifications.filter((event) => event.kind === 'deployFailed')).toHaveLength(1);
      expect(await service.getStatus()).toMatchObject([{ configId: config.id }]);
    } finally {
      service.stop();
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  it('treats a busy resource lock as a skipped auto-deploy cycle without failure notification', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'fe-deployer-monitor-busy-lock-'));
    const config = multiEnvironmentConfig(directory);
    config.branchMonitor = { enabled: true, intervalMinutes: 5, autoDeploy: true, environmentIds: ['default'] };
    const stateFile = path.join(directory, 'monitor-state.json');
    await fs.writeFile(stateFile, JSON.stringify([{ configId: config.id, identity: 'origin\0main', checkpointCommit: 'a'.repeat(40) }]));
    const deploy = vi.fn()
      .mockRejectedValueOnce(new UserFacingError('resource-busy', '资源正在被另一个任务使用：project:x'))
      .mockResolvedValueOnce({ status: 'success' });
    const notifications: BranchMonitorNotificationEvent[] = [];
    const service = new BranchMonitorService({
      stateFile,
      listConfigs: async () => [config],
      git: { getRemoteBranchCommit: async () => 'b'.repeat(40), getCommitSummaries: async () => [{ sha: 'bbbbbbb', subject: 'new' }] } as never,
      deploy,
      onUpdate: () => undefined,
      onNotify: (event) => notifications.push(event),
    });
    try {
      await service.checkNow(config.id);
      expect((await service.getHistory(config.id))[0]).toMatchObject({ outcome: 'skippedBusy', message: expect.stringContaining('资源被占用') });
      expect(await service.getStatus()).toMatchObject([{ configId: config.id }]);
      expect(notifications.filter((event) => event.kind === 'deployFailed')).toHaveLength(0);

      await service.checkNow(config.id);
      expect((await service.getHistory(config.id))[0]).toMatchObject({ outcome: 'publishSuccess' });
      expect(await service.getStatus()).toEqual([]);
      expect(notifications.map((event) => event.kind)).toEqual(['deploySuccess']);
    } finally {
      service.stop();
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  it('hides dismissed pending updates across service restarts and caps history commits at 20', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'fe-deployer-monitor-dismiss-'));
    const config = multiEnvironmentConfig(directory);
    config.branchMonitor = { enabled: true, intervalMinutes: 5, autoDeploy: false };
    const stateFile = path.join(directory, 'monitor-state.json');
    await fs.writeFile(stateFile, JSON.stringify([{ configId: config.id, identity: 'origin\0main', checkpointCommit: 'a'.repeat(40) }]));
    const commits = Array.from({ length: 25 }, (_, index) => ({ sha: index.toString(16).padStart(7, '0'), subject: `commit ${index}` }));
    const notifications: BranchMonitorNotificationEvent[] = [];
    const service = new BranchMonitorService({
      stateFile,
      listConfigs: async () => [config],
      git: { getRemoteBranchCommit: async () => 'b'.repeat(40), getCommitSummaries: async () => commits } as never,
      deploy: async () => ({ status: 'success' }),
      onUpdate: () => undefined,
      onNotify: (event) => notifications.push(event),
      setInterval: () => 1 as never,
      clearInterval: () => undefined,
    });
    try {
      await service.checkNow(config.id);
      const history = await service.getHistory(config.id);
      expect(history[0]).toMatchObject({ outcome: 'updateAvailable', commitCount: 25 });
      expect(history[0]?.commits).toHaveLength(20);
      expect(notifications[0]).toMatchObject({ kind: 'updateAvailable', commitCount: 25 });
      await service.resolvePending(config.id, 'dismissed');
      expect(await service.getStatus()).toEqual([]);

      const restarted = new BranchMonitorService({
        stateFile,
        listConfigs: async () => [config],
        git: { getRemoteBranchCommit: async () => 'b'.repeat(40), getCommitSummaries: async () => commits } as never,
        deploy: async () => ({ status: 'success' }),
        onUpdate: () => undefined,
        onNotify: (event) => notifications.push(event),
      });
      try {
        expect(await restarted.getStatus()).toEqual([]);
        await restarted.checkNow(config.id);
        expect(notifications.filter((event) => event.kind === 'updateAvailable')).toHaveLength(1);
        expect((await restarted.getHistory(config.id))[0]).toMatchObject({
          outcome: 'updateAvailable',
          message: '存在待发布提交',
          commits: expect.any(Array),
        });
      } finally {
        restarted.stop();
      }
    } finally {
      service.stop();
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  it('advances the checkpoint to the actually deployed full commit SHA from the deploy result', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'fe-deployer-monitor-deployed-sha-'));
    const config: StoredDeployConfig = structuredClone(DEFAULT_CONFIG);
    config.id = 'deployed-sha';
    config.displayName = 'Deployed SHA';
    config.project.directory = directory;
    config.source.defaultRef = 'main';
    config.branchMonitor = { enabled: true, intervalMinutes: 5, autoDeploy: true };
    const stateFile = path.join(directory, 'monitor-state.json');
    const pending = 'b'.repeat(40);
    const deployed = 'c'.repeat(40);
    await fs.writeFile(stateFile, JSON.stringify([{ configId: 'deployed-sha', identity: 'origin\0main', checkpointCommit: 'a'.repeat(40) }]));
    let remoteCommit = pending;
    const deploy = vi.fn(async () => ({
      status: 'success',
      message: '发布成功：默认环境',
      environments: [{ environmentName: '默认环境', status: 'success', message: 'ok', commit: deployed }],
    }));
    const service = new BranchMonitorService({
      stateFile,
      listConfigs: async () => [config],
      git: { getRemoteBranchCommit: async () => remoteCommit, getCommitSummaries: async () => [{ sha: pending, subject: 'new' }] } as never,
      deploy,
      onUpdate: () => undefined,
    });
    try {
      await service.checkNow('deployed-sha');
      expect(deploy).toHaveBeenCalledTimes(1);
      expect((await service.getHistory('deployed-sha'))[0]).toMatchObject({ outcome: 'publishSuccess', remoteCommit: pending });

      // 部署期间远端分支前进了，但本次实际构建发布的就是新 HEAD：下一轮按完整 SHA 对比不应再次提示更新。
      remoteCommit = deployed;
      await service.checkNow('deployed-sha');
      expect(deploy).toHaveBeenCalledTimes(1);
      expect((await service.getHistory('deployed-sha'))[0]).toMatchObject({ outcome: 'unchanged', remoteCommit: deployed, checkpointCommit: deployed });
      expect(await service.getStatus()).toEqual([]);
    } finally {
      service.stop();
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  it('compares only full 40-character commit hashes and rebaselines a legacy short checkpoint', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'fe-deployer-monitor-full-sha-'));
    const config: StoredDeployConfig = structuredClone(DEFAULT_CONFIG);
    config.id = 'full-sha';
    config.project.directory = directory;
    config.source.defaultRef = 'main';
    config.branchMonitor = { enabled: true, intervalMinutes: 5, autoDeploy: false };
    const stateFile = path.join(directory, 'monitor-state.json');
    await fs.writeFile(stateFile, JSON.stringify([{ configId: 'full-sha', identity: 'origin\0main', checkpointCommit: 'abc1234' }]));
    const baseline = 'a'.repeat(40);
    const next = 'b'.repeat(40);
    let remoteCommit = baseline;
    const getCommitSummaries = vi.fn(async () => [{ sha: next, subject: 'feat: full sha' }]);
    const service = new BranchMonitorService({
      stateFile,
      listConfigs: async () => [config],
      git: { getRemoteBranchCommit: async () => remoteCommit, getCommitSummaries } as never,
      deploy: async () => ({ status: 'success' }),
      onUpdate: () => undefined,
    });
    try {
      await service.checkNow('full-sha');
      expect(getCommitSummaries).not.toHaveBeenCalled();
      expect((await service.getHistory('full-sha'))[0]).toMatchObject({
        outcome: 'baseline',
        message: expect.stringContaining('完整提交 SHA'),
      });

      remoteCommit = remoteCommit.toUpperCase();
      await service.checkNow('full-sha');
      expect(getCommitSummaries).not.toHaveBeenCalled();
      expect((await service.getHistory('full-sha'))[0]).toMatchObject({ outcome: 'unchanged' });

      remoteCommit = next;
      await service.checkNow('full-sha');
      expect(getCommitSummaries).toHaveBeenCalledWith(directory, baseline, next);
      expect(await service.getStatus()).toMatchObject([{ configId: 'full-sha', pendingCommit: next }]);
    } finally {
      service.stop();
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  it('rejects a remote commit that is not a full 40-character SHA', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'fe-deployer-monitor-short-remote-'));
    const config: StoredDeployConfig = structuredClone(DEFAULT_CONFIG);
    config.id = 'short-remote';
    config.project.directory = directory;
    config.source.defaultRef = 'main';
    config.branchMonitor = { enabled: true, intervalMinutes: 5, autoDeploy: false };
    const service = new BranchMonitorService({
      stateFile: path.join(directory, 'monitor-state.json'),
      listConfigs: async () => [config],
      git: { getRemoteBranchCommit: async () => 'bbbbbbb', getCommitSummaries: async () => [] } as never,
      deploy: async () => ({ status: 'success' }),
      onUpdate: () => undefined,
    });
    try {
      await service.checkNow('short-remote');
      expect((await service.getHistory('short-remote'))[0]).toMatchObject({
        outcome: 'invalidTarget',
        message: expect.stringContaining('完整 40 位提交 SHA'),
      });
      expect(await service.getStatus()).toEqual([]);
    } finally {
      service.stop();
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  it('re-prompts an ignored pending commit on a manual check without resending the system notification', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'fe-deployer-monitor-manual-reprompt-'));
    const config: StoredDeployConfig = structuredClone(DEFAULT_CONFIG);
    config.id = 'reprompt';
    config.displayName = 'RePrompt';
    config.project.directory = directory;
    config.source.defaultRef = 'main';
    config.branchMonitor = { enabled: true, intervalMinutes: 5, autoDeploy: false };
    const stateFile = path.join(directory, 'monitor-state.json');
    const pending = 'b'.repeat(40);
    await fs.writeFile(stateFile, JSON.stringify([{ configId: 'reprompt', identity: 'origin\0main', checkpointCommit: 'a'.repeat(40) }]));
    const updates: unknown[] = [];
    const notifications: BranchMonitorNotificationEvent[] = [];
    const service = new BranchMonitorService({
      stateFile,
      listConfigs: async () => [config],
      git: { getRemoteBranchCommit: async () => pending, getCommitSummaries: async () => [{ sha: pending, subject: 'new' }] } as never,
      deploy: async () => ({ status: 'success' }),
      onUpdate: (update) => updates.push(update),
      onNotify: (event) => notifications.push(event),
    });
    try {
      await service.checkNow('reprompt');
      expect(updates).toHaveLength(1);
      expect(notifications.map((event) => event.kind)).toEqual(['updateAvailable']);

      await service.resolvePending('reprompt', 'dismissed');
      expect(await service.getStatus()).toEqual([]);
      await service.checkNow('reprompt');
      expect(updates).toHaveLength(1);
      expect(notifications).toHaveLength(1);
      expect((await service.getHistory('reprompt'))[0]).toMatchObject({ outcome: 'updateAvailable', message: '存在待发布提交' });

      await service.checkNow('reprompt', { manual: true });
      expect(updates).toHaveLength(2);
      expect(updates[1]).toMatchObject({ configId: 'reprompt', phase: 'updateAvailable', pendingCommit: pending });
      expect(notifications).toHaveLength(1);
      expect(await service.getStatus()).toMatchObject([{ configId: 'reprompt', pendingCommit: pending }]);
      expect((await service.getHistory('reprompt'))[0]).toMatchObject({ outcome: 'updateAvailable', message: '存在待发布提交，已重新提示' });
    } finally {
      service.stop();
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  it('serializes concurrent state writes without leaving temporary files', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'fe-deployer-monitor-concurrent-'));
    const first = structuredClone(DEFAULT_CONFIG);
    first.id = 'first';
    first.project.directory = directory;
    first.source.defaultRef = 'main';
    first.branchMonitor.enabled = true;
    const second = structuredClone(DEFAULT_CONFIG);
    second.id = 'second';
    second.project.directory = directory;
    second.source.defaultRef = 'dev';
    second.branchMonitor.enabled = true;
    const stateFile = path.join(directory, 'monitor-state.json');
    const service = new BranchMonitorService({
      stateFile,
      listConfigs: async () => [first, second],
      git: {
        getRemoteBranchCommit: async (_directory: string, _remote: string, ref: string) => ref === 'main' ? 'a'.repeat(40) : 'b'.repeat(40),
        getCommitSummaries: async () => [],
      } as never,
      deploy: async () => ({ status: 'success' }),
      onUpdate: () => undefined,
    });
    try {
      await Promise.all([service.checkNow('first'), service.checkNow('second')]);
      const records = JSON.parse(await fs.readFile(stateFile, 'utf8')) as Array<{ configId: string }>;
      expect(records.map((record) => record.configId).sort()).toEqual(['first', 'second']);
      expect((await fs.readdir(directory)).filter((name) => name.endsWith('.tmp'))).toEqual([]);
    } finally {
      service.stop();
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  it('drops malformed monitor state entries without crashing or losing valid history', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'fe-deployer-monitor-malformed-'));
    const config: StoredDeployConfig = structuredClone(DEFAULT_CONFIG);
    config.id = 'malformed';
    config.project.directory = directory;
    config.source.defaultRef = 'main';
    config.branchMonitor.enabled = true;
    const stateFile = path.join(directory, 'monitor-state.json');
    const record = {
      checkedAt: '2026-01-01T00:00:00.000Z',
      configId: 'malformed',
      branch: 'main',
      remoteCommit: 'a'.repeat(40),
      checkpointCommit: 'a'.repeat(40),
      outcome: 'unchanged',
      message: 'ok',
    };
    await fs.writeFile(stateFile, JSON.stringify([
      null,
      'not-an-object',
      { configId: 42 },
      { configId: 'malformed', history: [null, { outcome: 7 }, record], checkpointCommit: 'short-hash' },
    ]), 'utf8');
    const service = new BranchMonitorService({
      stateFile,
      listConfigs: async () => [config],
      git: { getRemoteBranchCommit: async () => 'a'.repeat(40), getCommitSummaries: async () => [] } as never,
      deploy: async () => ({ status: 'success' }),
      onUpdate: () => undefined,
    });
    try {
      expect(await service.getHistory('malformed')).toEqual([record]);
      expect((await fs.readdir(directory)).some((name) => name.includes('.corrupt-'))).toBe(false);
    } finally {
      service.stop();
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  it('backs up a corrupt monitor state file and resumes saving a fresh state', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'fe-deployer-monitor-corrupt-'));
    const config: StoredDeployConfig = structuredClone(DEFAULT_CONFIG);
    config.id = 'corrupt';
    config.project.directory = directory;
    config.source.defaultRef = 'main';
    config.branchMonitor.enabled = true;
    const stateFile = path.join(directory, 'monitor-state.json');
    await fs.writeFile(stateFile, '{broken state', 'utf8');
    const service = new BranchMonitorService({
      stateFile,
      listConfigs: async () => [config],
      git: { getRemoteBranchCommit: async () => 'a'.repeat(40), getCommitSummaries: async () => [] } as never,
      deploy: async () => ({ status: 'success' }),
      onUpdate: () => undefined,
    });
    try {
      expect(await service.getStatus()).toEqual([]);
      const backupName = (await fs.readdir(directory)).find((name) => name.startsWith('monitor-state.json.corrupt-') && name.endsWith('.bak'));
      expect(backupName).toBeDefined();
      expect(await fs.readFile(path.join(directory, backupName!), 'utf8')).toBe('{broken state');

      await service.checkNow('corrupt');
      expect(await service.getHistory('corrupt')).toHaveLength(1);
      expect(JSON.parse(await fs.readFile(stateFile, 'utf8'))).toHaveLength(1);
    } finally {
      service.stop();
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  it('syncs the monitor checkpoint after a successful manual deployment of all monitored environments', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'fe-deployer-monitor-manual-sync-'));
    const config = multiEnvironmentConfig(directory);
    config.branchMonitor.environmentIds = ['default', 'env-test'];
    const stateFile = path.join(directory, 'monitor-state.json');
    const oldCheckpoint = 'a'.repeat(40);
    const deployed = 'b'.repeat(40);
    await fs.writeFile(stateFile, JSON.stringify([{
      configId: config.id,
      identity: 'origin\0main',
      checkpointCommit: oldCheckpoint,
      pendingCommit: deployed,
      ignoredPromptCommit: deployed,
      commits: [{ sha: deployed, subject: 'fix: pending' }],
      lastError: '旧错误',
    }]));
    const onCheck = vi.fn();
    const service = new BranchMonitorService({
      stateFile,
      listConfigs: async () => [config],
      git: { getRemoteBranchCommit: async () => deployed, getCommitSummaries: async () => [] } as never,
      deploy: async () => ({ status: 'success' }),
      onUpdate: () => undefined,
      onCheck,
    });
    const results = [
      { environmentId: undefined, status: 'success', commit: deployed },
      { environmentId: 'env-test', status: 'success', commit: deployed },
    ];
    try {
      await service.recordManualDeployment(config.id, results);
      expect(await service.getStatus()).toEqual([]);
      expect(onCheck).toHaveBeenCalledWith(expect.objectContaining({
        outcome: 'publishSuccess',
        remoteCommit: deployed,
        checkpointCommit: oldCheckpoint,
        commitCount: 1,
        commits: [{ sha: deployed, subject: 'fix: pending' }],
        message: expect.stringContaining('手动发布成功'),
      }));
      expect((await service.getHistory(config.id))[0]).toMatchObject({
        outcome: 'publishSuccess',
        remoteCommit: deployed,
        checkpointCommit: oldCheckpoint,
        commitCount: 1,
        commits: [{ sha: deployed, subject: 'fix: pending' }],
      });
      const saved = JSON.parse(await fs.readFile(stateFile, 'utf8')) as Array<Record<string, unknown>>;
      expect(saved[0]).toMatchObject({ checkpointCommit: deployed });
      expect(saved[0]).not.toHaveProperty('pendingCommit');
      expect(saved[0]).not.toHaveProperty('ignoredPromptCommit');
      expect(saved[0]).not.toHaveProperty('commits');
      expect(saved[0]).not.toHaveProperty('lastError');

      // 下一轮监听检查应与远端一致，不再重复提示。
      await service.checkNow(config.id);
      expect(await service.getStatus()).toEqual([]);
      expect((await service.getHistory(config.id))[0]).toMatchObject({ outcome: 'unchanged' });

      // 同一提交再次手动发布不追加重复记录。
      const historyLength = (await service.getHistory(config.id)).length;
      await service.recordManualDeployment(config.id, results);
      expect(await service.getHistory(config.id)).toHaveLength(historyLength);
    } finally {
      service.stop();
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  it('does not advance the checkpoint for failed, rolled-back, partial, mismatched or incomplete manual deployments', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'fe-deployer-monitor-manual-unsafe-'));
    const config = multiEnvironmentConfig(directory);
    config.branchMonitor.environmentIds = ['default', 'env-test'];
    const stateFile = path.join(directory, 'monitor-state.json');
    const checkpoint = 'a'.repeat(40);
    const pending = 'b'.repeat(40);
    const otherCommit = 'c'.repeat(40);
    await fs.writeFile(stateFile, JSON.stringify([{
      configId: config.id,
      identity: 'origin\0main',
      checkpointCommit: checkpoint,
      pendingCommit: pending,
      commits: [{ sha: pending, subject: 'fix: pending' }],
    }]));
    const onCheck = vi.fn();
    const service = new BranchMonitorService({
      stateFile,
      listConfigs: async () => [config],
      git: { getRemoteBranchCommit: async () => pending, getCommitSummaries: async () => [] } as never,
      deploy: async () => ({ status: 'success' }),
      onUpdate: () => undefined,
      onCheck,
    });
    const cases: Array<Array<{ environmentId?: string; status: string; commit?: string }>> = [
      // 只传了默认环境，缺少监听目标 env-test。
      [{ environmentId: undefined, status: 'success', commit: pending }],
      // 监听目标中有失败 / 自动回滚 / 结果未知。
      [{ environmentId: undefined, status: 'success', commit: pending }, { environmentId: 'env-test', status: 'failed', commit: pending }],
      [{ environmentId: undefined, status: 'success', commit: pending }, { environmentId: 'env-test', status: 'rolledBack', commit: pending }],
      [{ environmentId: undefined, status: 'success', commit: pending }, { environmentId: 'env-test', status: 'uncertain', commit: pending }],
      // 各环境实际部署提交不一致或不是完整 40 位 SHA。
      [{ environmentId: undefined, status: 'success', commit: pending }, { environmentId: 'env-test', status: 'success', commit: otherCommit }],
      [{ environmentId: undefined, status: 'success', commit: 'bbbbbbb' }, { environmentId: 'env-test', status: 'success', commit: 'bbbbbbb' }],
    ];
    try {
      for (const results of cases) {
        await service.recordManualDeployment(config.id, results);
        expect(await service.getStatus()).toMatchObject([{ configId: config.id, pendingCommit: pending }]);
        expect(await service.getHistory(config.id)).toEqual([]);
      }
      expect(onCheck).not.toHaveBeenCalled();
      const saved = JSON.parse(await fs.readFile(stateFile, 'utf8')) as Array<Record<string, unknown>>;
      expect(saved[0]).toMatchObject({ checkpointCommit: checkpoint, pendingCommit: pending });
      expect(saved[0]?.commits).toEqual([{ sha: pending, subject: 'fix: pending' }]);
    } finally {
      service.stop();
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  it('syncs when only the monitored environment succeeds even if an unmonitored environment fails', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'fe-deployer-monitor-manual-partial-'));
    const config = multiEnvironmentConfig(directory);
    config.branchMonitor.environmentIds = ['default'];
    const stateFile = path.join(directory, 'monitor-state.json');
    const checkpoint = 'a'.repeat(40);
    const deployed = 'b'.repeat(40);
    await fs.writeFile(stateFile, JSON.stringify([{
      configId: config.id,
      identity: 'origin\0main',
      checkpointCommit: checkpoint,
      pendingCommit: deployed,
      commits: [{ sha: deployed, subject: 'feat: new' }],
    }]));
    const service = new BranchMonitorService({
      stateFile,
      listConfigs: async () => [config],
      git: { getRemoteBranchCommit: async () => deployed, getCommitSummaries: async () => [] } as never,
      deploy: async () => ({ status: 'success' }),
      onUpdate: () => undefined,
    });
    try {
      await service.recordManualDeployment(config.id, [
        { environmentId: undefined, status: 'success', commit: deployed },
        { environmentId: 'env-test', status: 'failed', commit: undefined },
      ]);
      expect(await service.getStatus()).toEqual([]);
      expect((await service.getHistory(config.id))[0]).toMatchObject({
        outcome: 'publishSuccess',
        message: expect.stringContaining('默认环境'),
      });
      expect((await service.getHistory(config.id))[0]?.message).not.toContain('测试');
    } finally {
      service.stop();
      await fs.rm(directory, { recursive: true, force: true });
    }
  });
});

function multiEnvironmentConfig(directory: string): StoredDeployConfig {
  const config = structuredClone(DEFAULT_CONFIG);
  config.id = 'multi';
  config.displayName = 'Multi';
  config.project.directory = directory;
  config.source.refType = 'branch';
  config.source.defaultRef = 'main';
  config.server = { ...config.server, host: '10.0.0.1', remotePath: '/srv/prod' };
  config.environments = [
    {
      id: 'env-test',
      name: '测试',
      server: { ...config.server, host: '10.0.0.2', remotePath: '/srv/test' },
      deploymentOverrides: { requireDeployConfirm: true },
    },
    {
      id: 'env-prod',
      name: '正式',
      server: { ...config.server, host: '10.0.0.3', remotePath: '/srv/prod' },
    },
  ];
  config.branchMonitor = { enabled: true, intervalMinutes: 5, autoDeploy: false, environmentIds: ['default', 'env-test'] };
  return config;
}
