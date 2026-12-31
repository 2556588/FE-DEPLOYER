import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { IpcMainInvokeEvent } from 'electron';
import { DEFAULT_CONFIG } from '../src/shared/config-schema';
import { CONFIG_CORRUPT_ERROR_PREFIX } from '../src/shared/errors';
import type { PublicDeployConfig, RuntimeCredentials, StoredDeployConfig } from '../src/shared/config-types';
import { ConfigRegistry } from '../src/main/services/config-registry';
import { ProjectRegistry } from '../src/main/services/project-registry';
import { VaultService } from '../src/main/services/vault-service';
import { BundleService } from '../src/main/services/bundle-service';
import { MemorySecretStorage } from '../src/main/services/secret-storage';
import { registerIpcHandlers, resolveCredentials } from '../src/main/ipc/handlers';
import type { IpcDependencies } from '../src/main/ipc/handlers';
import type { PublicProjectRecord } from '../src/shared/project-types';
import type { PublicVaultEntry } from '../src/shared/vault-types';
import type { BundleImportPreview, BundleImportResult, BundleExportSummary } from '../src/shared/bundle-types';
import type { DevServerInstance } from '../src/shared/dev-server-types';

function invokeTyped<T>(channel: string, ...args: unknown[]): Promise<T> {
  return invoke(channel, ...args) as Promise<T>;
}

const harness = vi.hoisted(() => ({
  handlers: new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => Promise<unknown>>(),
  registered: [] as string[],
  windows: [{ webContents: { id: 101, send: vi.fn() }, isFocused: () => true, isMinimized: () => false }],
}));

vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => harness.windows },
  Notification: class {
    static isSupported(): boolean { return false; }
    on(): void {}
    show(): void {}
  },
  dialog: { showOpenDialog: vi.fn() },
  ipcMain: {
    handle: vi.fn((channel: string, listener: (event: IpcMainInvokeEvent, ...args: unknown[]) => Promise<unknown>) => {
      harness.registered.push(channel);
      harness.handlers.set(channel, listener);
    }),
  },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (value: string) => Buffer.from(value),
    decryptString: (value: Buffer) => value.toString('utf8'),
  },
}));

const rendererEntry = 'file:///D:/apps/fe-deployer/index.html';
const event = {
  sender: { id: 101, getURL: () => rendererEntry },
  senderFrame: { url: rendererEntry },
} as unknown as IpcMainInvokeEvent;

function eventFrom(senderId: number, url: string): IpcMainInvokeEvent {
  return {
    sender: { id: senderId, getURL: () => url },
    senderFrame: { url },
  } as unknown as IpcMainInvokeEvent;
}

function register(dependencies: Partial<IpcDependencies>): void {
  harness.handlers.clear();
  harness.registered.length = 0;
  // 仅注册 handlers；未用到的依赖在对应通道被调用前不会被访问。
  registerIpcHandlers({ rendererEntry, ...dependencies } as IpcDependencies);
}

function invoke(channel: string, ...args: unknown[]): Promise<unknown> {
  const listener = harness.handlers.get(channel);
  if (!listener) throw new Error(`未注册 IPC 通道：${channel}`);
  return listener(event, ...args);
}

function invokeFrom(from: IpcMainInvokeEvent, channel: string, ...args: unknown[]): Promise<unknown> {
  const listener = harness.handlers.get(channel);
  if (!listener) throw new Error(`未注册 IPC 通道：${channel}`);
  return listener(from, ...args);
}

function storedConfig(overrides: Partial<StoredDeployConfig> = {}): StoredDeployConfig {
  const config = structuredClone(DEFAULT_CONFIG);
  return {
    ...config,
    id: 'demo',
    displayName: 'Demo',
    project: { ...config.project, directory: 'C:/projects/demo' },
    server: { ...config.server, host: 'stored.example.com', port: 22, username: 'deploy', remotePath: '/srv/stored' },
    ...overrides,
  } as StoredDeployConfig;
}

function publicConfigOf(config: StoredDeployConfig): PublicDeployConfig {
  return new ConfigRegistry({ directory: os.tmpdir() }).toPublic(config);
}

describe('IPC 发布/保存通道', () => {
  it('resolveCredentials 只使用与当前认证方式匹配的运行时凭据', async () => {
    const storage = new MemorySecretStorage();
    const encryptedPassword = await storage.encrypt('saved-password');
    const encryptedPrivateKey = await storage.encrypt('saved-private-key');

    const passwordConfig = storedConfig({
      server: {
        ...storedConfig().server,
        authentication: { type: 'password', savePassword: true, encryptedPassword },
      },
    });
    const privateKeyConfig = storedConfig({
      server: {
        ...storedConfig().server,
        authentication: { type: 'privateKey', savePassword: true, encryptedPrivateKey },
      },
    });

    // 切换到密码后残留的私钥输入必须被忽略，当前密码优先于已保存密码。
    await expect(resolveCredentials(passwordConfig, { privateKey: 'stale-key', passphrase: 'stale-pass' }, storage))
      .resolves.toEqual({ password: 'saved-password' });
    await expect(resolveCredentials(passwordConfig, { password: 'runtime-password', privateKey: 'stale-key' }, storage))
      .resolves.toEqual({ password: 'runtime-password' });

    // 切换到私钥后残留的密码输入必须被忽略，当前私钥优先于已保存私钥。
    await expect(resolveCredentials(privateKeyConfig, { password: 'stale-password' }, storage))
      .resolves.toEqual({ privateKey: 'saved-private-key', passphrase: undefined });
    await expect(resolveCredentials(privateKeyConfig, { privateKey: 'runtime-key', passphrase: 'runtime-pass', password: 'stale' }, storage))
      .resolves.toEqual({ privateKey: 'runtime-key', passphrase: 'runtime-pass' });
  });

  it('deploy:remote-releases 与 deploy:remote-rollback 使用界面编辑态的服务器与凭据', async () => {
    const storage = new MemorySecretStorage();
    const stored = storedConfig({
      server: {
        ...storedConfig().server,
        authentication: { type: 'password', savePassword: true, encryptedPassword: await storage.encrypt('stored-password') },
      },
    });
    const savedPublic = publicConfigOf(stored);
    const registry = { load: vi.fn(async () => stored) } as unknown as ConfigRegistry;
    const connection = {
      fingerprint: 'SHA256:test',
      exec: vi.fn(async (command: string) => {
        if (command.includes('FE_DEPLOYER_RELEASES_BEGIN')) return { code: 0, stdout: 'FE_DEPLOYER_NO_CONTROL\n', stderr: '' };
        return { code: 0, stdout: '', stderr: '' };
      }),
      upload: async () => undefined,
      writeFile: async () => undefined,
      close: vi.fn(),
    };
    const connect = vi.fn(async () => connection);
    register({
      registry,
      secretStorage: storage,
      ssh: { connect } as unknown as IpcDependencies['ssh'],
      history: { list: async () => [] } as unknown as IpcDependencies['history'],
    });

    const edited: PublicDeployConfig = {
      ...savedPublic,
      server: {
        ...savedPublic.server,
        host: 'edited.example.com',
        port: 2222,
        remotePath: '/srv/edited',
        authentication: { type: 'password', savePassword: false, hasSavedCredential: false },
      },
    };
    const credentials: RuntimeCredentials = { password: 'runtime-password' };
    const expectedServer = expect.objectContaining({ host: 'edited.example.com', port: 2222, remotePath: '/srv/edited' });

    await expect(invoke('deploy:remote-releases', edited, credentials, false, undefined)).resolves.toMatchObject({ mode: 'none' });
    expect(connect).toHaveBeenCalledWith(expectedServer, { password: 'runtime-password' }, { trustUnknownHost: false });

    connect.mockClear();
    await expect(invoke('deploy:remote-rollback', edited, credentials, false, 'rel-old', 'release', undefined))
      .resolves.toMatchObject({ ok: true });
    expect(connect).toHaveBeenCalledWith(expectedServer, { password: 'runtime-password' }, { trustUnknownHost: false });
    expect(connection.close).toHaveBeenCalledTimes(2);
  });

  it('deploy:start 成功后把手动发布结果同步给分支监听，且同步失败不影响发布结果', async () => {
    const storage = new MemorySecretStorage();
    const stored = storedConfig();
    const registry = { load: vi.fn(async () => stored) } as unknown as ConfigRegistry;
    const commit = 'c'.repeat(40);
    const execute = vi.fn(async () => ({
      sessionId: 'session-1',
      releaseId: 'release-1',
      status: 'success',
      message: '发布完成',
      configId: 'demo',
      configName: 'Demo',
      commit,
    }));
    const recordManualDeployment = vi.fn(async () => undefined);
    register({
      registry,
      secretStorage: storage,
      orchestrator: { execute } as unknown as IpcDependencies['orchestrator'],
      branchMonitor: { recordManualDeployment } as unknown as IpcDependencies['branchMonitor'],
    });
    const publicConfig = publicConfigOf(stored);

    await expect(invoke('deploy:start', { config: publicConfig })).resolves.toMatchObject({ status: 'success', commit });
    expect(recordManualDeployment).toHaveBeenCalledWith('demo', [{ environmentId: undefined, status: 'success', commit }]);

    recordManualDeployment.mockRejectedValueOnce(new Error('监听状态写入失败'));
    await expect(invoke('deploy:start', { config: publicConfig })).resolves.toMatchObject({ status: 'success', commit });
  });

  it('deploy:start 多环境发布后把各环境结果同步给分支监听', async () => {
    const storage = new MemorySecretStorage();
    const stored = storedConfig();
    const registry = { load: vi.fn(async () => stored) } as unknown as ConfigRegistry;
    const commit = 'd'.repeat(40);
    const batchResults = [
      { sessionId: 'face-1', releaseId: 'release-1', status: 'success', message: '默认环境发布完成', configId: 'demo', configName: 'Demo', commit },
      { sessionId: 'face-2', releaseId: 'release-1', status: 'success', message: '测试环境发布完成', configId: 'demo', configName: 'Demo', environmentId: 'env-test', environmentName: '测试', commit },
    ];
    const executeBatch = vi.fn(async () => batchResults);
    const recordManualDeployment = vi.fn(async () => undefined);
    register({
      registry,
      secretStorage: storage,
      orchestrator: { executeBatch } as unknown as IpcDependencies['orchestrator'],
      branchMonitor: { recordManualDeployment } as unknown as IpcDependencies['branchMonitor'],
    });
    const base = publicConfigOf(stored);
    const publicConfig: PublicDeployConfig = {
      ...base,
      environments: [{
        id: 'env-test',
        name: '测试',
        server: { ...base.server, host: 'test.example.com', remotePath: '/srv/test' },
      }],
    };

    await expect(invoke('deploy:start', { config: publicConfig, environmentIds: ['default', 'env-test'] }))
      .resolves.toMatchObject({ status: 'success' });
    expect(executeBatch).toHaveBeenCalledTimes(1);
    expect(recordManualDeployment).toHaveBeenCalledWith('demo', [
      { environmentId: undefined, status: 'success', commit },
      { environmentId: 'env-test', status: 'success', commit },
    ]);
  });

  it('config:save 拒绝静默覆盖损坏配置，确认后才备份原文件并写入', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fe-deployer-ipc-corrupt-'));
    try {
      const registry = new ConfigRegistry({ directory: path.join(root, 'configs') });
      const saved = await registry.save(storedConfig());
      const configPath = path.join(root, 'configs', 'demo.fe-deploy.json');
      const original = '{broken config';
      await fs.writeFile(configPath, original, 'utf8');

      register({ registry, secretStorage: new MemorySecretStorage() });
      const edited = { ...publicConfigOf(saved), displayName: 'Renamed' };

      await expect(invoke('config:save', { config: edited })).rejects.toMatchObject({
        code: 'config-corrupt',
        message: expect.stringContaining(CONFIG_CORRUPT_ERROR_PREFIX),
      });
      expect(await fs.readFile(configPath, 'utf8')).toBe(original);
      expect((await fs.readdir(path.join(root, 'configs'))).some((name) => name.includes('.corrupt-'))).toBe(false);

      const overwritten = await invoke('config:save', { config: edited, overwriteCorrupt: true }) as PublicDeployConfig;
      expect(overwritten.displayName).toBe('Renamed');
      expect(JSON.parse(await fs.readFile(configPath, 'utf8'))).toMatchObject({ id: 'demo', displayName: 'Renamed' });

      const backups = (await fs.readdir(path.join(root, 'configs'))).filter((name) => name.startsWith('demo.fe-deploy.json.corrupt-') && name.endsWith('.bak'));
      expect(backups).toHaveLength(1);
      expect(await fs.readFile(path.join(root, 'configs', backups[0]!), 'utf8')).toBe(original);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

describe('IPC 通道注册与参数校验', () => {
  it('注册全部预期通道且不重复注册', () => {
    register({});
    expect(harness.registered).toHaveLength(66);
    expect([...new Set(harness.registered)]).toHaveLength(66);
    expect([...harness.handlers.keys()].sort()).toEqual([
      'app-settings:get',
      'app-settings:save',
      'branch-monitor:check',
      'branch-monitor:history',
      'branch-monitor:resolve',
      'branch-monitor:status',
      'bundle:export',
      'bundle:import',
      'bundle:preview-export',
      'bundle:preview-import',
      'config:create',
      'config:delete',
      'config:duplicate',
      'config:import',
      'config:import-json',
      'config:list',
      'config:load',
      'config:save',
      'dashboard:overview',
      'dashboard:refresh-remote',
      'deploy:cancel',
      'deploy:preview',
      'deploy:remote-releases',
      'deploy:remote-rollback',
      'deploy:start',
      'deploy:version-diff',
      'dev-server:list',
      'dev-server:logs',
      'dev-server:restart',
      'dev-server:start',
      'dev-server:stop',
      'dialog:choose-directory',
      'dialog:choose-file',
      'git:refs',
      'git:status',
      'history:list',
      'ports:kill',
      'ports:list',
      'project:inspect',
      'projects:delete',
      'projects:discover-scripts',
      'projects:find-by-directory',
      'projects:get',
      'projects:list',
      'projects:reveal-env',
      'projects:save',
      'projects:scan',
      'projects:suggest',
      'recovery:discard',
      'recovery:list',
      'recovery:restore',
      'ssh:test',
      'task-queue:list',
      'update:check',
      'update:get-status',
      'update:install',
      'vault:copy-secret',
      'vault:delete',
      'vault:list',
      'vault:reveal-secret',
      'vault:run-command',
      'vault:save',
      'workbench:hotkey-status',
      'workbench:launchers',
      'workbench:open-in-launcher',
      'workbench:open-url',
    ]);
  });

  it('task-queue:list 在未注入服务时返回空数组', async () => {
    register({});
    await expect(invoke('task-queue:list')).resolves.toEqual([]);
  });

  it('无参数通道拒绝多余参数，且不会调用依赖', async () => {
    const list = vi.fn(async () => []);
    register({ history: { list } as unknown as IpcDependencies['history'] });
    await expect(invoke('history:list', 'unexpected')).rejects.toMatchObject({ code: 'ipc-invalid-input' });
    expect(list).not.toHaveBeenCalled();
    await expect(invoke('history:list')).resolves.toEqual([]);
    expect(list).toHaveBeenCalledTimes(1);
  });

  it('拒绝非法环境 id、路径穿越 id 与未声明的凭据字段', async () => {
    const load = vi.fn(async () => storedConfig());
    const registry = { load } as unknown as ConfigRegistry;
    register({ registry, secretStorage: new MemorySecretStorage() });

    for (const badId of ['../evil', '', 'bad id', 'a/b']) {
      await expect(invoke('config:load', badId)).rejects.toMatchObject({ code: 'ipc-invalid-input' });
    }
    expect(load).not.toHaveBeenCalled();

    const valid = publicConfigOf(storedConfig());
    await expect(invoke('ssh:test', valid, { password: 'x', unexpected: 'y' })).rejects.toMatchObject({ code: 'ipc-invalid-input' });
    await expect(invoke('deploy:preview', valid, undefined, false, '../staging')).rejects.toMatchObject({ code: 'ipc-invalid-input' });
    await expect(invoke('deploy:start', { config: valid, environmentIds: ['../staging'] })).rejects.toMatchObject({ code: 'ipc-invalid-input' });
    await expect(invoke('deploy:remote-rollback', valid, undefined, false, 'rel-old', 'invalid-kind', undefined))
      .rejects.toMatchObject({ code: 'ipc-invalid-input' });
    await expect(invoke('branch-monitor:resolve', 'demo', 'unknown-action')).rejects.toMatchObject({ code: 'ipc-invalid-input' });
    await expect(invoke('app-settings:save', { updateFeedUrl: 'https://example.com/appcast', extra: true }))
      .rejects.toMatchObject({ code: 'ipc-invalid-input' });
  });

  it('拒绝缺失或越界的配置字段', async () => {
    register({});
    const valid = publicConfigOf(storedConfig());
    const badPort = { ...valid, server: { ...valid.server, port: 70000 } };
    const badUrl = { ...valid, server: { ...valid.server, downloadUrl: 'x'.repeat(4097) } };
    await expect(invoke('ssh:test', badPort)).rejects.toMatchObject({ code: 'ipc-invalid-input' });
    await expect(invoke('deploy:preview', badUrl)).rejects.toMatchObject({ code: 'ipc-invalid-input' });
    await expect(invoke('config:save', { config: { ...valid, displayName: '' } })).rejects.toMatchObject({ code: 'ipc-invalid-input' });
  });

  it('拒绝未知窗口与不在应用入口页面的 IPC 调用', async () => {
    const list = vi.fn(async () => []);
    register({ history: { list } as unknown as IpcDependencies['history'] });

    await expect(invokeFrom(eventFrom(999, rendererEntry), 'history:list'))
      .rejects.toMatchObject({ code: 'ipc-untrusted-sender' });
    await expect(invokeFrom(eventFrom(101, 'https://evil.example/index.html'), 'history:list'))
      .rejects.toMatchObject({ code: 'ipc-untrusted-sender' });
    expect(list).not.toHaveBeenCalled();

    await expect(invokeFrom(eventFrom(101, rendererEntry), 'history:list')).resolves.toEqual([]);
    expect(list).toHaveBeenCalledTimes(1);
  });

  it('未启用更新服务时更新通道返回明确错误，其余只读通道返回默认值', async () => {
    const recovery = { listActive: vi.fn(async () => []) };
    register({ recovery: recovery as unknown as IpcDependencies['recovery'] });
    await expect(invoke('update:get-status')).rejects.toMatchObject({ code: 'update-unavailable' });
    await expect(invoke('app-settings:get')).resolves.toMatchObject({ autoCheckUpdates: true, closeToTray: true, launchAtLogin: false });
    await expect(invoke('history:list')).resolves.toEqual([]);
    await expect(invoke('branch-monitor:status')).resolves.toEqual([]);
    await expect(invoke('recovery:list')).resolves.toEqual([]);
    await expect(invoke('dashboard:overview')).resolves.toBeUndefined();
    await expect(invoke('dashboard:refresh-remote')).resolves.toEqual([]);
  });

  it('dashboard:refresh-remote 逐环境回报进度事件并聚合返回结果', async () => {
    const results = [
      { configId: 'demo', environmentId: 'default', status: 'checking' },
      { configId: 'demo', environmentId: 'default', status: 'ok', current: { releaseId: 'r1', commit: 'a'.repeat(40) } },
      { configId: 'demo', environmentId: 'staging', status: 'checking' },
      { configId: 'demo', environmentId: 'staging', status: 'error', error: '尚未保存主机指纹' },
    ];
    const dashboard = { refreshRemote: vi.fn(async (onProgress: (item: unknown) => void) => {
      for (const item of results) onProgress(item);
      return results.filter((item) => item.status !== 'checking');
    }) };
    register({ dashboard: dashboard as unknown as IpcDependencies['dashboard'] });
    await expect(invoke('dashboard:refresh-remote')).resolves.toEqual(results.filter((item) => item.status !== 'checking'));
    const sent = harness.windows[0]!.webContents.send.mock.calls.map(([channel, payload]) => [channel, payload]);
    expect(sent.filter(([channel]) => channel === 'dashboard:remote-progress')).toEqual([
      ['dashboard:remote-progress', results[0]],
      ['dashboard:remote-progress', results[1]],
      ['dashboard:remote-progress', results[2]],
      ['dashboard:remote-progress', results[3]],
    ]);
  });

  it('app-settings:save 保存后同步托盘驻留与开机自启开关', async () => {
    const onCloseToTrayChanged = vi.fn();
    const applyLaunchAtLogin = vi.fn();
    register({ onCloseToTrayChanged, applyLaunchAtLogin });
    await invoke('app-settings:save', { autoCheckUpdates: false, closeToTray: false, launchAtLogin: true });
    expect(onCloseToTrayChanged).toHaveBeenCalledWith(false);
    expect(applyLaunchAtLogin).toHaveBeenCalledWith(true);
  });

  it('app-settings:save 保存后触发全局快捷键重注册回调', async () => {
    const onGlobalHotkeyChanged = vi.fn();
    register({ onGlobalHotkeyChanged });
    await invoke('app-settings:save', { autoCheckUpdates: true, closeToTray: true, launchAtLogin: false, globalHotkey: 'Alt+Space' });
    expect(onGlobalHotkeyChanged).toHaveBeenCalledWith('Alt+Space');
    await invoke('app-settings:save', { autoCheckUpdates: true, closeToTray: true, launchAtLogin: false });
    expect(onGlobalHotkeyChanged).toHaveBeenLastCalledWith(undefined);
  });
});

describe('工作台通道（projects / dev-server / ports / vault / bundle / workbench）', () => {
  it('projects:save 走注册中心加密落盘，公共视图只回键名', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fe-deployer-wb-projects-'));
    try {
      const filePath = path.join(root, 'projects.json');
      const projects = new ProjectRegistry({ filePath, secrets: new MemorySecretStorage() });
      register({ projects, registry: new ConfigRegistry({ directory: path.join(root, 'configs') }) });

      const saved = await invokeTyped<PublicProjectRecord>('projects:save', { name: 'demo', directory: 'C:/x', devCommands: [{ label: 'dev', program: 'npm.cmd', args: ['run', 'dev'], source: 'script' }] });
      expect(saved).toMatchObject({ name: 'demo', pendingDirectory: false });
      const preset = saved.devCommands[0]!;
      const updated = await invokeTyped<PublicProjectRecord>('projects:save', { id: saved.id, name: 'demo', devCommands: [{ id: preset.id, label: 'dev', program: 'npm.cmd', args: ['run', 'dev'], source: 'script' }] }, { [preset.id]: { TOKEN: 'plain-wb-token' } });
      expect(updated.devCommands[0]!.envKeys).toEqual(['TOKEN']);
      expect(JSON.stringify(updated)).not.toContain('plain-wb-token');
      expect(await fs.readFile(filePath, 'utf8')).not.toContain('plain-wb-token');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('projects:delete 联动把项目名下 Vault 条目迁移到全局作用域', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fe-deployer-wb-unlink-'));
    try {
      const projects = new ProjectRegistry({ filePath: path.join(root, 'projects.json'), secrets: new MemorySecretStorage() });
      const vault = new VaultService({ filePath: path.join(root, 'vault.json'), secrets: new MemorySecretStorage() });
      register({ projects, vault, registry: new ConfigRegistry({ directory: path.join(root, 'configs') }) });

      const project = await invokeTyped<PublicProjectRecord>('projects:save', { name: 'demo', directory: 'C:/x' });
      await invoke('vault:save', { kind: 'link', scope: 'project', projectId: project.id, title: '环境入口', url: 'https://example.com' });
      await invoke('projects:delete', project.id);
      const entries = await invokeTyped<PublicVaultEntry[]>('vault:list');
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({ scope: 'global' });
      // 持久化后 projectId 键被 JSON 丢弃，运行时读取为 undefined
      expect('projectId' in (entries[0] ?? {})).toBe(false);
      expect((entries[0] as { projectId?: string } | undefined)?.projectId).toBeUndefined();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('config:delete 联动解除各项目的发布配置引用', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fe-deployer-wb-config-'));
    try {
      const registry = new ConfigRegistry({ directory: path.join(root, 'configs') });
      const created = await registry.create('Demo');
      const projects = new ProjectRegistry({ filePath: path.join(root, 'projects.json'), secrets: new MemorySecretStorage() });
      const project = await projects.save({ name: 'demo', directory: 'C:/x', deployConfigIds: [created.id] });
      register({ registry, projects, secretStorage: new MemorySecretStorage() });

      await invoke('config:delete', created.id);
      const listed = await invokeTyped<PublicProjectRecord[]>('projects:list');
      expect(listed.find((item) => item.id === project.id)?.deployConfigIds).toEqual([]);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('deploy:start 在托管 Dev Server 运行时返回冲突响应，选择停止后继续发布', async () => {
    const storage = new MemorySecretStorage();
    const stored = storedConfig();
    const registry = { load: vi.fn(async () => stored) } as unknown as ConfigRegistry;
    const conflicts = [{ id: 'dev1', label: 'dev', status: 'running', directory: 'C:/projects/demo' }];
    const devServer = {
      findConflictsForDirectory: vi.fn(() => conflicts),
      stopForDirectory: vi.fn(async () => undefined),
    };
    const execute = vi.fn(async () => ({
      sessionId: 'session-1', releaseId: 'release-1', status: 'success', message: '发布完成',
      configId: 'demo', configName: 'Demo', commit: 'c'.repeat(40),
    }));
    register({
      registry,
      secretStorage: storage,
      orchestrator: { execute } as unknown as IpcDependencies['orchestrator'],
      devServer: devServer as unknown as IpcDependencies['devServer'],
    });
    const publicConfig = publicConfigOf(stored);

    const conflictOutcome = await invokeTyped<{ status: string; conflicts: DevServerInstance[] }>('deploy:start', { config: publicConfig });
    expect(conflictOutcome).toMatchObject({ status: 'conflict' });
    expect(conflictOutcome.conflicts).toHaveLength(1);
    expect(execute).not.toHaveBeenCalled();

    await expect(invoke('deploy:start', { config: publicConfig, forceIgnoreDevServer: true })).resolves.toMatchObject({ status: 'success' });
    expect(devServer.stopForDirectory).not.toHaveBeenCalled();

    await expect(invoke('deploy:start', { config: publicConfig, stopConflictingDevServers: true })).resolves.toMatchObject({ status: 'success' });
    expect(devServer.stopForDirectory).toHaveBeenCalledWith('C:/projects/demo');
  });

  it('deploy:start 拦截缺项配置（待补全状态不可发布）', async () => {
    register({});
    const incomplete = publicConfigOf(storedConfig({ project: { ...structuredClone(DEFAULT_CONFIG).project, directory: '' } }));
    await expect(invoke('deploy:start', { config: incomplete })).rejects.toMatchObject({ code: 'config-incomplete' });
  });

  it('vault:save 密文落盘、vault:run-command 强制确认并在可见终端执行', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fe-deployer-wb-vault-'));
    try {
      const projects = new ProjectRegistry({ filePath: path.join(root, 'projects.json'), secrets: new MemorySecretStorage() });
      const project = await projects.save({ name: 'demo', directory: 'C:/projects/demo' });
      const vault = new VaultService({ filePath: path.join(root, 'vault.json'), secrets: new MemorySecretStorage() });
      const openCommandInTerminal = vi.fn(async () => undefined);
      const platform = { openCommandInTerminal } as unknown as IpcDependencies['platform'];
      register({ projects, vault, platform, registry: new ConfigRegistry({ directory: path.join(root, 'configs') }) });

      const credential = await invokeTyped<PublicVaultEntry>('vault:save', { kind: 'credential', scope: 'global', title: '账号', username: 'u', secret: 'vault-plain-secret' });
      expect(JSON.stringify(credential)).not.toContain('vault-plain-secret');
      expect(await invoke('vault:reveal-secret', credential.id)).toEqual({ secret: 'vault-plain-secret', fields: undefined });

      const command = await invokeTyped<PublicVaultEntry>('vault:save', { kind: 'command', scope: 'project', projectId: project.id, title: 'dev', program: 'npm.cmd', args: ['run', 'dev'], cwdScope: 'project' });
      // 未携带 confirmed=true → schema 直接拒绝
      await expect(invoke('vault:run-command', { entryId: command.id })).rejects.toMatchObject({ code: 'ipc-invalid-input' });
      await expect(invoke('vault:run-command', { entryId: command.id, confirmed: false })).rejects.toMatchObject({ code: 'ipc-invalid-input' });

      await expect(invoke('vault:run-command', { entryId: command.id, confirmed: true })).resolves.toMatchObject({ ok: true, cwd: 'C:/projects/demo' });
      expect(openCommandInTerminal).toHaveBeenCalledWith('C:/projects/demo', { program: 'npm.cmd', args: ['run', 'dev'] }, 'windowsTerminal');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('ports 与 workbench 通道委托平台适配层并执行 URL 白名单校验', async () => {
    const listListeningPorts = vi.fn(async () => [{ address: '0.0.0.0', port: 8080, pid: 5 }]);
    const killProcessTree = vi.fn(async () => ({ ok: true }));
    const openInLauncher = vi.fn(async () => undefined);
    const openExternalUrl = vi.fn(async () => undefined);
    const detectLaunchers = vi.fn(async () => [{ id: 'vscode', available: true, path: 'C:/code.exe' }]);
    register({ platform: { listListeningPorts, killProcessTree, openInLauncher, openExternalUrl, detectLaunchers } as unknown as IpcDependencies['platform'] });

    await expect(invoke('ports:list')).resolves.toEqual([{ address: '0.0.0.0', port: 8080, pid: 5 }]);
    await invoke('ports:kill', 5);
    expect(killProcessTree).toHaveBeenCalledWith(5);
    await expect(invoke('workbench:launchers')).resolves.toEqual([{ id: 'vscode', available: true, path: 'C:/code.exe' }]);
    await invoke('workbench:open-in-launcher', 'vscode', 'C:/proj');
    expect(openInLauncher).toHaveBeenCalledWith('vscode', 'C:/proj', undefined);
    // URL 白名单校验在 Win32Adapter 内实现（win32-adapter.test.ts 已覆盖），此处仅验证通道委托
    await invoke('workbench:open-url', 'https://example.com');
    expect(openExternalUrl).toHaveBeenCalledWith('https://example.com');
  });

  it('bundle:export 写出脱敏包且 bundle:import 能读回', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fe-deployer-wb-bundle-'));
    try {
      const configs = new ConfigRegistry({ directory: path.join(root, 'configs') });
      const projects = new ProjectRegistry({ filePath: path.join(root, 'projects.json'), secrets: new MemorySecretStorage() });
      const vault = new VaultService({ filePath: path.join(root, 'vault.json'), secrets: new MemorySecretStorage() });
      const bundle = new BundleService({ projects, vault, configs });
      register({ registry: configs, projects, vault, bundle, secretStorage: new MemorySecretStorage() });

      const project = await invokeTyped<PublicProjectRecord>('projects:save', { name: 'demo', directory: 'C:/x', deployConfigIds: [] });
      await invoke('vault:save', { kind: 'credential', scope: 'project', projectId: project.id, title: '账号', username: 'u', secret: 'bundle-plain-secret' });
      const exportRoot = path.join(root, 'out');
      const exported = await invokeTyped<{ filePath: string; summary: BundleExportSummary }>('bundle:export', { scope: 'all', includeServerInfo: false }, { directory: exportRoot });
      expect(exported.summary.projects).toBe(1);
      expect(await fs.readFile(exported.filePath, 'utf8')).not.toContain('bundle-plain-secret');

      const preview = await invokeTyped<BundleImportPreview>('bundle:preview-import', exported.filePath);
      expect(preview.conflicts).toEqual({ projects: 1, deployConfigs: 0, vaultEntries: 1 });
      const imported = await invokeTyped<BundleImportResult>('bundle:import', exported.filePath, { conflictStrategy: 'duplicate' });
      expect(imported.imported).toEqual({ projects: 1, deployConfigs: 0, vaultEntries: 1 });
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
