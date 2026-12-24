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
