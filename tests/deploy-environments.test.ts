import { cloneConfig, DEFAULT_CONFIG } from '../src/shared/config-schema';
import {
  isInPublishWindow,
  listEnvironments,
  listMonitorEnvironmentOptions,
  matchesExcludePattern,
  normalizeAndValidateBranchMonitor,
  parsePublishWindowMinutes,
  resolveEnvironment,
  validateEnvironmentDefinitions,
  validateExcludeFiles,
} from '../src/shared/deploy-environments';
import type { StoredDeployConfig } from '../src/shared/config-types';

function configWithEnvironment(): StoredDeployConfig {
  const config = cloneConfig(DEFAULT_CONFIG);
  config.server = { ...config.server, host: '10.0.0.1', remotePath: '/srv/prod' };
  config.deployment = { ...config.deployment, requireDeployConfirm: true, keepReleases: 5 };
  config.environments = [{
    id: 'env-test',
    name: '测试',
    server: { ...config.server, host: '10.0.0.2', remotePath: '/srv/test' },
    sourceOverrides: { refType: 'branch', defaultRef: 'develop' },
    deploymentOverrides: { keepReleases: 3, requireDeployConfirm: undefined },
  }];
  return config;
}

describe('resolveEnvironment', () => {
  it('returns the base config for the default environment', () => {
    const config = configWithEnvironment();
    expect(resolveEnvironment(config)).toBe(config);
    expect(resolveEnvironment(config, 'default')).toBe(config);
  });

  it('replaces server and merges source/deployment overrides', () => {
    const resolved = resolveEnvironment(configWithEnvironment(), 'env-test');
    expect(resolved.server.host).toBe('10.0.0.2');
    expect(resolved.server.remotePath).toBe('/srv/test');
    expect(resolved.source.defaultRef).toBe('develop');
    expect(resolved.source.remote).toBe('origin');
    expect(resolved.deployment.keepReleases).toBe(3);
    // 未覆盖的 deployment 字段沿用共享配置
    expect(resolved.deployment.healthCheck).toEqual(configWithEnvironment().deployment.healthCheck);
  });

  it('throws a user-facing error for unknown environment ids', () => {
    expect(() => resolveEnvironment(configWithEnvironment(), 'missing')).toThrow(/找不到环境/);
  });

  it('lists the default environment first', () => {
    expect(listEnvironments(configWithEnvironment())).toEqual([
      { id: 'default', name: '默认环境' },
      { id: 'env-test', name: '测试' },
    ]);
  });
});

describe('validateEnvironmentDefinitions', () => {
  it('rejects duplicate environment names', () => {
    const config = configWithEnvironment();
    config.environments = [...(config.environments ?? []), { ...config.environments![0]!, id: 'env-2', name: '测试' }];
    expect(() => validateEnvironmentDefinitions(config)).toThrow(/环境名称「测试」重复/);
  });

  it('rejects identical host+port+remotePath across environments', () => {
    const config = configWithEnvironment();
    config.environments = [...(config.environments ?? []), { ...config.environments![0]!, id: 'env-2', name: '正式' }];
    expect(() => validateEnvironmentDefinitions(config)).toThrow(/完全相同/);
  });

  it('accepts distinct environments', () => {
    expect(() => validateEnvironmentDefinitions(configWithEnvironment())).not.toThrow();
  });
});

describe('validateExcludeFiles', () => {
  it('rejects excluded files that are also required files', () => {
    expect(() => validateExcludeFiles({ ...DEFAULT_CONFIG.project, excludeFiles: ['index.html'] })).toThrow(/冲突/);
  });

  it('rejects absolute or traversal paths', () => {
    expect(() => validateExcludeFiles({ ...DEFAULT_CONFIG.project, excludeFiles: ['/etc/passwd'] })).toThrow(/相对路径/);
    expect(() => validateExcludeFiles({ ...DEFAULT_CONFIG.project, excludeFiles: ['../secrets'] })).toThrow(/相对路径/);
  });

  it('accepts plain relative paths and wildcards', () => {
    expect(() => validateExcludeFiles({ ...DEFAULT_CONFIG.project, excludeFiles: ['settings.json', 'config/*.local.json'] })).not.toThrow();
  });
});

describe('matchesExcludePattern', () => {
  it('matches exact relative paths with normalized separators', () => {
    expect(matchesExcludePattern('settings.json', 'settings.json')).toBe(true);
    expect(matchesExcludePattern('a/b/c.json', 'a\\b\\c.json')).toBe(true);
  });

  it('supports single-star wildcards that do not cross directories', () => {
    expect(matchesExcludePattern('config/app.local.json', 'config/*.json')).toBe(true);
    expect(matchesExcludePattern('config/nested/app.local.json', 'config/*.json')).toBe(false);
  });

  it('does not match unrelated paths', () => {
    expect(matchesExcludePattern('app.json', 'settings.json')).toBe(false);
    expect(matchesExcludePattern('settings.json', '')).toBe(false);
  });
});

describe('branch monitor environment targets', () => {
  function monitorConfig() {
    const config = configWithEnvironment();
    config.source.refType = 'branch';
    config.source.defaultRef = 'main';
    config.deployment.requireDeployConfirm = false;
    config.environments = [
      {
        id: 'env-beta',
        name: '测试',
        server: { ...config.server, host: '10.0.0.2', remotePath: '/srv/test' },
        deploymentOverrides: { requireDeployConfirm: true },
      },
      {
        id: 'env-prod',
        name: '正式',
        server: { ...config.server, host: '10.0.0.3', remotePath: '/srv/prod' },
        sourceOverrides: { refType: 'branch', defaultRef: 'develop' },
      },
    ];
    return config;
  }

  it('lists environments in config order and disables different-branch overrides', () => {
    const options = listMonitorEnvironmentOptions(monitorConfig());
    expect(options).toEqual([
      { id: 'default', name: '默认环境', monitorable: true, requiresDeployConfirm: false },
      { id: 'env-beta', name: '测试', monitorable: true, requiresDeployConfirm: true },
      { id: 'env-prod', name: '正式', monitorable: false, requiresDeployConfirm: false, reason: expect.stringContaining('不同的目标分支') },
    ]);
  });

  it('normalizes missing enabled selection to the default environment', () => {
    const config = monitorConfig();
    config.branchMonitor = { enabled: true, intervalMinutes: 5, autoDeploy: false };
    normalizeAndValidateBranchMonitor(config);
    expect(config.branchMonitor.environmentIds).toEqual(['default']);
  });

  it('rejects enabled monitoring with an empty or non-monitorable target list', () => {
    const empty = monitorConfig();
    empty.branchMonitor = { enabled: true, intervalMinutes: 5, autoDeploy: false, environmentIds: [] };
    expect(() => normalizeAndValidateBranchMonitor(empty)).toThrow(/至少需要选择一个/);

    const conflicting = monitorConfig();
    conflicting.branchMonitor = { enabled: true, intervalMinutes: 5, autoDeploy: false, environmentIds: ['default', 'env-prod'] };
    expect(() => normalizeAndValidateBranchMonitor(conflicting)).toThrow(/正式.*不同的目标分支/);

    const unknownOnly = monitorConfig();
    unknownOnly.branchMonitor = { enabled: true, intervalMinutes: 5, autoDeploy: false, environmentIds: ['missing'] };
    expect(() => normalizeAndValidateBranchMonitor(unknownOnly)).toThrow(/至少需要选择一个/);
  });

  it('cleans unknown ids when monitoring is disabled but keeps valid selections', () => {
    const config = monitorConfig();
    config.branchMonitor = { enabled: false, intervalMinutes: 5, autoDeploy: false, environmentIds: ['missing', 'env-prod', 'env-prod'] };
    normalizeAndValidateBranchMonitor(config);
    expect(config.branchMonitor.environmentIds).toEqual(['env-prod']);

    const allUnknown = monitorConfig();
    allUnknown.branchMonitor = { enabled: false, intervalMinutes: 5, autoDeploy: false, environmentIds: ['missing'] };
    normalizeAndValidateBranchMonitor(allUnknown);
    expect(allUnknown.branchMonitor.environmentIds).toBeUndefined();
  });

  it('keeps valid selections when enabled and requires a shared branch target', () => {
    const config = monitorConfig();
    config.branchMonitor = { enabled: true, intervalMinutes: 5, autoDeploy: false, environmentIds: ['env-beta', 'default', 'env-beta'] };
    normalizeAndValidateBranchMonitor(config);
    expect(config.branchMonitor.environmentIds).toEqual(['env-beta', 'default']);

    const noBranch = monitorConfig();
    noBranch.source.defaultRef = '';
    noBranch.branchMonitor = { enabled: true, intervalMinutes: 5, autoDeploy: false, environmentIds: ['default'] };
    expect(() => normalizeAndValidateBranchMonitor(noBranch)).toThrow(/目标分支/);
  });

  it('rejects an invalid publish window even when monitoring is disabled', () => {
    const config = monitorConfig();
    config.branchMonitor = { enabled: false, intervalMinutes: 5, autoDeploy: false, publishWindow: { start: '22:00', end: '22:00' } };
    expect(() => normalizeAndValidateBranchMonitor(config)).toThrow(/发布窗口/);

    const malformed = monitorConfig();
    malformed.branchMonitor = { enabled: true, intervalMinutes: 5, autoDeploy: true, publishWindow: { start: '8:00', end: '22:00' } };
    expect(() => normalizeAndValidateBranchMonitor(malformed)).toThrow(/发布窗口/);

    const valid = monitorConfig();
    valid.branchMonitor = { enabled: true, intervalMinutes: 5, autoDeploy: true, publishWindow: { start: '22:00', end: '08:00' } };
    valid.branchMonitor.environmentIds = ['default'];
    expect(() => normalizeAndValidateBranchMonitor(valid)).not.toThrow();
  });
});

describe('发布窗口判定', () => {
  const at = (hours: number, minutes: number) => new Date(2026, 11, 31, hours, minutes);

  it('parses HH:mm into minutes of the day', () => {
    expect(parsePublishWindowMinutes('08:30')).toBe(510);
    expect(parsePublishWindowMinutes(' 22:00 ')).toBe(1320);
    expect(parsePublishWindowMinutes('24:00')).toBeUndefined();
    expect(parsePublishWindowMinutes('7:30')).toBeUndefined();
    expect(parsePublishWindowMinutes('ab:cd')).toBeUndefined();
  });

  it('treats malformed or identical bounds as an all-day window', () => {
    expect(isInPublishWindow({ start: 'bad', end: '08:00' }, at(10, 0))).toBe(true);
    expect(isInPublishWindow({ start: '08:00', end: '08:00' }, at(23, 0))).toBe(true);
  });

  it('supports normal and overnight windows with an exclusive end', () => {
    expect(isInPublishWindow({ start: '09:00', end: '18:00' }, at(9, 0))).toBe(true);
    expect(isInPublishWindow({ start: '09:00', end: '18:00' }, at(17, 59))).toBe(true);
    expect(isInPublishWindow({ start: '09:00', end: '18:00' }, at(18, 0))).toBe(false);
    expect(isInPublishWindow({ start: '09:00', end: '18:00' }, at(8, 59))).toBe(false);
    expect(isInPublishWindow({ start: '22:00', end: '08:00' }, at(23, 30))).toBe(true);
    expect(isInPublishWindow({ start: '22:00', end: '08:00' }, at(3, 0))).toBe(true);
    expect(isInPublishWindow({ start: '22:00', end: '08:00' }, at(12, 0))).toBe(false);
  });
});
