import { DashboardService, buildEnvironmentRows, pickLatestDeploymentByEnvironment } from '../src/main/services/dashboard-service';
import type { DashboardServiceDeps } from '../src/main/services/dashboard-service';
import { DEFAULT_CONFIG } from '../src/shared/config-schema';
import type {
  BranchMonitorStatus,
  ConfigSummary,
  DeploymentHistoryRecord,
  RemoteCurrentDeployment,
  StoredDeployConfig,
} from '../src/shared/config-types';

function storedConfig(overrides: Partial<StoredDeployConfig> = {}): StoredDeployConfig {
  return {
    ...structuredClone(DEFAULT_CONFIG),
    id: 'demo',
    displayName: 'Demo',
    server: { ...DEFAULT_CONFIG.server, host: 'prod.example.com', port: 22, remotePath: '/srv/prod', hostFingerprint: 'SHA256:abc' },
    ...overrides,
  } as StoredDeployConfig;
}

function summary(overrides: Partial<ConfigSummary> = {}): ConfigSummary {
  return {
    id: 'demo',
    displayName: 'Demo',
    filePath: 'demo.fe-deploy.json',
    projectDirectory: 'C:/projects/demo',
    defaultRef: 'main',
    host: 'prod.example.com',
    remotePath: '/srv/prod',
    valid: true,
    validationErrors: [],
    warnings: [],
    ...overrides,
  };
}

function record(overrides: Partial<DeploymentHistoryRecord> = {}): DeploymentHistoryRecord {
  return {
    sessionId: 'session-1',
    releaseId: 'rel-1',
    status: 'success',
    message: 'ok',
    recordedAt: '2026-12-30T10:00:00.000Z',
    ...overrides,
  };
}

function monitorStatus(overrides: Partial<BranchMonitorStatus> = {}): BranchMonitorStatus {
  return {
    configId: 'demo',
    configName: 'Demo',
    branch: 'main',
    pendingCommit: 'a'.repeat(40),
    commits: [{ sha: 'a'.repeat(40), subject: 'fix: something' }],
    requireDeployConfirm: false,
    phase: 'updateAvailable',
    ...overrides,
  };
}

function buildDeps(overrides: Partial<DashboardServiceDeps> = {}): DashboardServiceDeps {
  return {
    listSummaries: async () => [],
    loadConfig: async () => storedConfig(),
    getMonitorStatuses: async () => [],
    listHistory: async () => [],
    readRemoteCurrent: async () => undefined,
    ...overrides,
  };
}

describe('pickLatestDeploymentByEnvironment', () => {
  it('keeps the newest record per config and environment regardless of list order', () => {
    const latest = pickLatestDeploymentByEnvironment([
      record({ configId: 'demo', sessionId: 's1', recordedAt: '2026-12-31T10:00:00.000Z' }),
      record({ configId: 'demo', sessionId: 's2', recordedAt: '2026-12-30T10:00:00.000Z', environmentId: 'staging' }),
      record({ configId: 'demo', sessionId: 's3', recordedAt: '2026-12-29T10:00:00.000Z' }),
      record({ configId: 'other', sessionId: 's4', recordedAt: '2026-12-01T10:00:00.000Z' }),
      record({ sessionId: 'legacy', recordedAt: '2026-12-31T10:00:00.000Z' }),
    ]);
    expect(latest.get('demo')?.get('default')?.sessionId).toBe('s1');
    expect(latest.get('demo')?.get('staging')?.sessionId).toBe('s2');
    expect(latest.get('other')?.get('default')?.sessionId).toBe('s4');
    // 旧记录（无 configId）不参与聚合。
    expect(latest.size).toBe(2);
  });
});

describe('buildEnvironmentRows', () => {
  it('lists the default environment first with per-environment servers and history', () => {
    const config = storedConfig({
      environments: [{
        id: 'staging',
        name: '测试环境',
        server: { ...DEFAULT_CONFIG.server, host: 'stage.example.com', port: 2222, remotePath: '/srv/stage', hostFingerprint: '' },
      }],
    });
    const rows = buildEnvironmentRows(config, new Map([
      ['default', record({ status: 'success', commit: 'b'.repeat(40), recordedAt: '2026-12-30T08:00:00.000Z' })],
      ['staging', record({ status: 'failed', commit: 'c'.repeat(40), recordedAt: '2026-12-30T09:00:00.000Z' })],
    ]));
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ environmentId: 'default', environmentName: '默认环境', host: 'prod.example.com', port: 22, remotePath: '/srv/prod', hasFingerprint: true });
    expect(rows[0]?.lastDeploy).toMatchObject({ status: 'success', commit: 'b'.repeat(40) });
    expect(rows[1]).toMatchObject({ environmentId: 'staging', environmentName: '测试环境', host: 'stage.example.com', port: 2222, hasFingerprint: false });
    expect(rows[1]?.lastDeploy).toMatchObject({ status: 'failed' });
  });

  it('omits lastDeploy when no history exists for an environment', () => {
    const rows = buildEnvironmentRows(storedConfig(), undefined);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.lastDeploy).toBeUndefined();
  });
});

describe('DashboardService.getOverview', () => {
  it('aggregates summaries, monitor statuses and latest deployments locally', async () => {
    const config = storedConfig({
      environments: [{
        id: 'staging',
        name: '测试环境',
        server: { ...DEFAULT_CONFIG.server, host: 'stage.example.com', port: 2222, remotePath: '/srv/stage', hostFingerprint: 'SHA256:xyz' },
      }],
    });
    const deps = buildDeps({
      listSummaries: async () => [summary({ id: 'demo' }), summary({ id: 'broken', displayName: 'Broken', valid: false, validationErrors: ['缺少服务器地址'] })],
      loadConfig: async (id) => {
        if (id === 'broken') throw new Error('corrupt file');
        return config;
      },
      getMonitorStatuses: async () => [monitorStatus()],
      listHistory: async () => [record({ configId: 'demo', recordedAt: '2026-12-30T08:00:00.000Z' })],
    });
    const overview = await new DashboardService(deps).getOverview();
    expect(overview.configs).toHaveLength(2);
    expect(overview.configs[0]).toMatchObject({
      configId: 'demo',
      valid: true,
      monitor: { phase: 'updateAvailable' },
    });
    expect(overview.configs[0]?.environments).toHaveLength(2);
    expect(overview.configs[0]?.environments[0]?.lastDeploy?.recordedAt).toBe('2026-12-30T08:00:00.000Z');
    // 无效配置：卡片保留并展示校验错误，环境行为空。
    expect(overview.configs[1]).toMatchObject({ configId: 'broken', valid: false, environments: [] });
  });

  it('keeps working when monitor or history readers fail', async () => {
    const deps = buildDeps({
      getMonitorStatuses: async () => { throw new Error('state file broken'); },
      listHistory: async () => { throw new Error('history broken'); },
    });
    const overview = await new DashboardService(deps).getOverview();
    expect(overview.configs).toHaveLength(0);
    expect(overview.generatedAt).toBeTruthy();
  });
});

describe('DashboardService.refreshRemote', () => {
  it('reads environments serially, reports per-row progress and isolates failures', async () => {
    const calls: string[] = [];
    const current: RemoteCurrentDeployment = { releaseId: 'rel-9', commit: 'a'.repeat(40), deployedAt: '2026-12-30T08:00:00.000Z' };
    const config = storedConfig({
      environments: [{
        id: 'staging',
        name: '测试环境',
        server: { ...DEFAULT_CONFIG.server, host: 'stage.example.com', port: 2222, remotePath: '/srv/stage', hostFingerprint: 'SHA256:staging' },
      }],
    });
    const deps = buildDeps({
      listSummaries: async () => [summary()],
      loadConfig: async () => config,
      readRemoteCurrent: async (configId, environmentId) => {
        calls.push(`${configId}:${environmentId}`);
        if (environmentId === 'staging') throw new Error('connect timeout');
        return current;
      },
    });
    const service = new DashboardService(deps);
    const progress: Array<{ configId: string; environmentId: string; status: string }> = [];
    const results = await service.refreshRemote((item) => progress.push({ configId: item.configId, environmentId: item.environmentId, status: item.status }));

    // 默认环境在前，严格串行。
    expect(calls).toEqual(['demo:default', 'demo:staging']);
    expect(progress).toEqual([
      { configId: 'demo', environmentId: 'default', status: 'checking' },
      { configId: 'demo', environmentId: 'default', status: 'ok' },
      { configId: 'demo', environmentId: 'staging', status: 'checking' },
      { configId: 'demo', environmentId: 'staging', status: 'error' },
    ]);
    expect(results[0]).toMatchObject({ environmentId: 'default', status: 'ok', current });
    expect(results[1]).toMatchObject({ environmentId: 'staging', status: 'error', error: 'connect timeout' });
  });

  it('reports a friendly error when the host fingerprint was never saved', async () => {
    const config = storedConfig({ server: { ...DEFAULT_CONFIG.server, hostFingerprint: '' } });
    const deps = buildDeps({
      listSummaries: async () => [summary()],
      loadConfig: async () => config,
      readRemoteCurrent: async () => { throw new Error('should not be called'); },
    });
    const results = await new DashboardService(deps).refreshRemote(() => undefined);
    expect(results[0]).toMatchObject({ status: 'error' });
    expect(results[0]?.error).toContain('主机指纹');
  });
});
