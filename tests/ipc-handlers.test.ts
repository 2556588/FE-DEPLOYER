import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { IpcMainInvokeEvent } from 'electron';
import { DEFAULT_CONFIG } from '../src/shared/config-schema';
import { CONFIG_CORRUPT_ERROR_PREFIX } from '../src/shared/errors';
import type { PublicDeployConfig, RuntimeCredentials, StoredDeployConfig } from '../src/shared/config-types';
import { ConfigRegistry } from '../src/main/services/config-registry';
import { MemorySecretStorage } from '../src/main/services/secret-storage';
import { registerIpcHandlers, resolveCredentials } from '../src/main/ipc/handlers';
import type { IpcDependencies } from '../src/main/ipc/handlers';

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
    expect(harness.registered).toHaveLength(36);
    expect([...new Set(harness.registered)]).toHaveLength(36);
    expect([...harness.handlers.keys()].sort()).toEqual([
      'app-settings:get',
      'app-settings:save',
      'branch-monitor:check',
      'branch-monitor:history',
      'branch-monitor:resolve',
      'branch-monitor:status',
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
      'dialog:choose-directory',
      'dialog:choose-file',
      'git:refs',
      'git:status',
      'history:list',
      'project:inspect',
      'recovery:discard',
      'recovery:list',
      'recovery:restore',
      'ssh:test',
      'task-queue:list',
      'update:check',
      'update:get-status',
      'update:install',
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
});
