import type { FeDeployerApi } from '../../src/shared/ipc-types';
import type { AppSettings } from '../../src/shared/update-types';
import { DEFAULT_APP_SETTINGS } from '../../src/main/services/app-settings';
type DeepPartialApi = {
  [K in keyof FeDeployerApi]?: Partial<FeDeployerApi[K]>;
};

/**
 * 工作台渲染层测试共用桩：为全部命名空间提供 vi.fn 默认实现，
 * 测试通过 overrides 覆盖关心的方法。永远不 mock electron（jsdom 直跑）。
 */
export function stubFeDeployer(overrides: DeepPartialApi = {}, settings: AppSettings = { ...DEFAULT_APP_SETTINGS }): FeDeployerApi {
  const api: FeDeployerApi = {
    branchMonitor: {
      getStatus: vi.fn(async () => []),
      getHistory: vi.fn(async () => []),
      checkNow: vi.fn(async () => undefined),
      resolve: vi.fn(async () => undefined),
      onUpdate: vi.fn(() => () => undefined),
      onCheck: vi.fn(() => () => undefined),
      onNavigate: vi.fn(() => () => undefined),
    },
    config: {
      list: vi.fn(async () => []),
      load: vi.fn(async () => { throw new Error('not stubbed'); }),
      create: vi.fn(async () => { throw new Error('not stubbed'); }),
      duplicate: vi.fn(async () => { throw new Error('not stubbed'); }),
      delete: vi.fn(async () => undefined),
      importFile: vi.fn(async () => { throw new Error('not stubbed'); }),
      importJson: vi.fn(async () => { throw new Error('not stubbed'); }),
      save: vi.fn(async () => { throw new Error('not stubbed'); }),
    },
    dialog: {
      chooseDirectory: vi.fn(async () => undefined),
      chooseFile: vi.fn(async () => undefined),
    },
    project: {
      inspect: vi.fn(async () => ({ exists: true, isDirectory: true, packageJsonExists: true, isGitRepository: false, availableBuildScripts: [], detectedArtifactDirectories: [], dirty: false, warnings: [], directory: 'C:/x' }) as never),
    },
    git: {
      status: vi.fn(async () => ({ currentCommit: '', currentBranch: '', detached: false, dirty: false, modifiedFiles: [], untrackedFiles: [], stagedFiles: [] })),
      refs: vi.fn(async () => []),
    },
    ssh: {
      test: vi.fn(async () => ({ ok: false, message: 'not used', capabilities: [] })),
    },
    deploy: {
      start: vi.fn(async () => { throw new Error('not stubbed'); }),
      cancel: vi.fn(async () => undefined),
      preview: vi.fn(async () => { throw new Error('not stubbed'); }),
      remoteReleases: vi.fn(async () => ({ mode: 'none' }) as never),
      rollbackTo: vi.fn(async () => ({ ok: true, message: 'ok' })),
      versionDiff: vi.fn(async () => []),
      onProgress: vi.fn(() => () => undefined),
    },
    recovery: {
      list: vi.fn(async () => []),
      restore: vi.fn(async () => ({ ok: true, message: 'ok' })),
      discard: vi.fn(async () => ({ ok: true, message: 'ok' })),
    },
    history: {
      list: vi.fn(async () => []),
    },
    dashboard: {
      overview: vi.fn(async () => { throw new Error('not stubbed'); }),
      refreshRemote: vi.fn(async () => []),
      onRemoteProgress: vi.fn(() => () => undefined),
    },
    taskQueue: {
      list: vi.fn(async () => []),
      onUpdated: vi.fn(() => () => undefined),
    },
    appSettings: {
      get: vi.fn(async () => settings),
      save: vi.fn(async (input: AppSettings) => input),
    },
    update: {
      getStatus: vi.fn(async () => ({ supported: true, currentVersion: '1.0.0', checking: false, available: false, downloaded: false })),
      check: vi.fn(async () => ({ supported: true, currentVersion: '1.0.0', checking: false, available: false, downloaded: false })),
      install: vi.fn(async () => ({ ok: true, message: 'ok' })),
      onStatus: vi.fn(() => () => undefined),
    },
    projects: {
      list: vi.fn(async () => []),
      get: vi.fn(async () => { throw new Error('not stubbed'); }),
      save: vi.fn(async () => { throw new Error('not stubbed'); }),
      delete: vi.fn(async () => undefined),
      findByDirectory: vi.fn(async () => undefined),
      revealEnv: vi.fn(async () => ({})),
      discoverScripts: vi.fn(async () => []),
      suggestFromDeployConfigs: vi.fn(async () => []),
      scanRoots: vi.fn(async () => []),
    },
    devServer: {
      list: vi.fn(async () => []),
      start: vi.fn(async () => { throw new Error('not stubbed'); }),
      stop: vi.fn(async () => undefined),
      restart: vi.fn(async () => { throw new Error('not stubbed'); }),
      logs: vi.fn(async () => []),
    },
    ports: {
      list: vi.fn(async () => []),
      kill: vi.fn(async () => ({ ok: true })),
    },
    vault: {
      list: vi.fn(async () => []),
      save: vi.fn(async () => { throw new Error('not stubbed'); }),
      delete: vi.fn(async () => undefined),
      revealSecret: vi.fn(async () => ({})),
      copySecret: vi.fn(async () => ({ ok: true })),
      runCommand: vi.fn(async () => ({ ok: true })),
    },
    bundle: {
      previewExport: vi.fn(async () => { throw new Error('not stubbed'); }),
      export: vi.fn(async () => { throw new Error('not stubbed'); }),
      previewImport: vi.fn(async () => { throw new Error('not stubbed'); }),
      import: vi.fn(async () => { throw new Error('not stubbed'); }),
    },
    workbench: {
      launchers: vi.fn(async () => []),
      openInLauncher: vi.fn(async () => undefined),
      openExternalUrl: vi.fn(async () => undefined),
      hotkeyStatus: vi.fn(async () => ({ registered: false })),
      onOpenPalette: vi.fn(() => () => undefined),
    },
  };
  const merged = { ...api } as FeDeployerApi;
  for (const [namespace, override] of Object.entries(overrides)) {
    const key = namespace as keyof FeDeployerApi;
    if (override && typeof override === 'object') {
      Object.assign(merged[key] as Record<string, unknown>, override as Record<string, unknown>);
    }
  }
  window.feDeployer = merged;
  return merged;
}
