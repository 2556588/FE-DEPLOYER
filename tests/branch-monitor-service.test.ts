import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BranchMonitorService } from '../src/main/services/branch-monitor-service';
import { DEFAULT_CONFIG } from '../src/shared/config-schema';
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
});
