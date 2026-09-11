import { promises as fs } from 'node:fs';
import path from 'node:path';
import { BrowserWindow, dialog, ipcMain } from 'electron';
import type {
  PublicDeployConfig,
  RuntimeCredentials,
  ServerAuthentication,
  StoredDeployConfig,
} from '../../shared/config-types';
import type { DeployRequest, SaveConfigRequest } from '../../shared/ipc-types';
import { parseDeployConfig } from '../../shared/config-schema';
import { errorMessage, UserFacingError } from '../../shared/errors';
import { ConfigRegistry } from '../services/config-registry';
import { crossDeviceRename, removeTree } from '../services/build-service';
import { DeploymentOrchestrator } from '../services/deployment-orchestrator';
import { GitService } from '../services/git-service';
import { ProjectInspector } from '../services/project-inspector';
import { RecoveryService } from '../services/recovery-service';
import { ElectronSecretStorage, type SecretStorageAdapter } from '../services/secret-storage';
import { SshService } from '../services/ssh-service';

export interface IpcDependencies {
  registry: ConfigRegistry;
  inspector: ProjectInspector;
  git: GitService;
  ssh: SshService;
  recovery: RecoveryService;
  orchestrator: DeploymentOrchestrator;
  secretStorage?: SecretStorageAdapter;
  workDirectory?: string;
}

export function registerIpcHandlers(dependencies: IpcDependencies): void {
  const secretStorage = dependencies.secretStorage || new ElectronSecretStorage();
  let activeController: AbortController | undefined;

  ipcMain.handle('config:list', () => dependencies.registry.list());
  ipcMain.handle('config:load', async (_event, id: string) => dependencies.registry.toPublic(await dependencies.registry.load(id)));
  ipcMain.handle('config:create', async (_event, displayName?: string) => dependencies.registry.toPublic(await dependencies.registry.create(displayName)));
  ipcMain.handle('config:duplicate', async (_event, id: string, displayName?: string) => dependencies.registry.toPublic(await dependencies.registry.duplicate(id, displayName)));
  ipcMain.handle('config:delete', async (_event, id: string) => dependencies.registry.delete(id));
  ipcMain.handle('config:import', async (_event, filePath: string, requestedId?: string) => dependencies.registry.toPublic(await dependencies.registry.importFile(filePath, requestedId)));
  ipcMain.handle('config:save', async (_event, request: SaveConfigRequest) => {
    const existing = await loadExisting(dependencies.registry, request.config.id);
    const stored = await editableToStored(request.config, existing, request.credentials, secretStorage);
    return dependencies.registry.toPublic(await dependencies.registry.save(stored));
  });

  ipcMain.handle('dialog:choose-directory', async (_event, defaultPath?: string) => {
    const result = await dialog.showOpenDialog({
      title: '选择前端项目目录',
      defaultPath: defaultPath || undefined,
      properties: ['openDirectory', 'createDirectory'],
    });
    return result.canceled ? undefined : result.filePaths[0];
  });
  ipcMain.handle('dialog:choose-file', async () => {
    const result = await dialog.showOpenDialog({
      title: '选择配置文件',
      properties: ['openFile'],
      filters: [{ name: 'FE Deployer 配置', extensions: ['json'] }, { name: '所有文件', extensions: ['*'] }],
    });
    return result.canceled ? undefined : result.filePaths[0];
  });

  ipcMain.handle('project:inspect', (_event, directory: string) => dependencies.inspector.inspect(directory));
  ipcMain.handle('git:status', (_event, directory: string) => dependencies.git.getStatus(directory));
  ipcMain.handle('git:refs', (_event, directory: string, remote?: string) => dependencies.git.listRefs(directory, remote));

  ipcMain.handle('ssh:test', async (_event, config: PublicDeployConfig, credentials?: RuntimeCredentials, trustUnknownHost?: boolean) => {
    const existing = await loadExisting(dependencies.registry, config.id);
    const stored = await editableToStored(config, existing, credentials, secretStorage, false);
    const resolvedCredentials = await resolveCredentials(stored, credentials, secretStorage);
    return dependencies.ssh.testConnection(stored.server, resolvedCredentials, { trustUnknownHost });
  });

  ipcMain.handle('deploy:start', async (_event, request: DeployRequest) => {
    if (activeController) throw new UserFacingError('deploy-active', '已有发布任务正在执行');
    const controller = new AbortController();
    activeController = controller;
    try {
      const existing = await loadExisting(dependencies.registry, request.config.id);
      const stored = await editableToStored(request.config, existing, request.credentials, secretStorage, false);
      const credentials = await resolveCredentials(stored, request.credentials, secretStorage);
      return await dependencies.orchestrator.execute({
        runtime: { config: stored, credentials },
        signal: controller.signal,
        trustUnknownHost: request.trustUnknownHost,
        onProgress: (progress) => {
          for (const window of BrowserWindow.getAllWindows()) window.webContents.send('deploy:progress', progress);
        },
      });
    } finally {
      if (activeController === controller) activeController = undefined;
    }
  });
  ipcMain.handle('deploy:cancel', () => {
    activeController?.abort();
  });

  ipcMain.handle('recovery:list', () => dependencies.recovery.listActive());
  ipcMain.handle('recovery:restore', async (_event, sessionId: string) => recoverSession(sessionId, dependencies));
}

async function editableToStored(
  editable: PublicDeployConfig,
  existing: StoredDeployConfig | undefined,
  credentials: RuntimeCredentials | undefined,
  secretStorage: SecretStorageAdapter,
  persistCredential = true,
): Promise<StoredDeployConfig> {
  const authenticationInput = editable.server.authentication;
  const authentication: ServerAuthentication = authenticationInput.type === 'password'
    ? { type: 'password', savePassword: authenticationInput.savePassword }
    : { type: 'privateKey', savePassword: authenticationInput.savePassword };
  const existingAuthentication = existing?.server.authentication;
  if (persistCredential && authentication.savePassword && credentials) {
    if (authentication.type === 'password' && credentials.password) authentication.encryptedPassword = await secretStorage.encrypt(credentials.password);
    if (authentication.type === 'privateKey' && credentials.privateKey) authentication.encryptedPrivateKey = await secretStorage.encrypt(credentials.privateKey);
  } else if (persistCredential && authentication.savePassword && existingAuthentication?.type === authentication.type) {
    if (authentication.type === 'password' && existingAuthentication.type === 'password') authentication.encryptedPassword = existingAuthentication.encryptedPassword;
    if (authentication.type === 'privateKey' && existingAuthentication.type === 'privateKey') authentication.encryptedPrivateKey = existingAuthentication.encryptedPrivateKey;
  } else if (!persistCredential && existingAuthentication?.type === authentication.type) {
    if (authentication.type === 'password' && existingAuthentication.type === 'password') authentication.encryptedPassword = existingAuthentication.encryptedPassword;
    if (authentication.type === 'privateKey' && existingAuthentication.type === 'privateKey') authentication.encryptedPrivateKey = existingAuthentication.encryptedPrivateKey;
  }
  const stored = {
    ...editable,
    server: {
      ...editable.server,
      authentication,
    },
  } as unknown as StoredDeployConfig;
  return parseDeployConfig(stored);
}

async function resolveCredentials(config: StoredDeployConfig, runtime: RuntimeCredentials | undefined, secretStorage: SecretStorageAdapter): Promise<RuntimeCredentials> {
  if (runtime && (runtime.password || runtime.privateKey)) return runtime;
  const authentication = config.server.authentication;
  if (authentication.type === 'password' && authentication.encryptedPassword) return { password: await secretStorage.decrypt(authentication.encryptedPassword) };
  if (authentication.type === 'privateKey' && authentication.encryptedPrivateKey) return { privateKey: await secretStorage.decrypt(authentication.encryptedPrivateKey), passphrase: runtime?.passphrase };
  return runtime || {};
}

async function loadExisting(registry: ConfigRegistry, id: string): Promise<StoredDeployConfig | undefined> {
  try {
    return await registry.load(id);
  } catch {
    return undefined;
  }
}

async function recoverSession(sessionId: string, dependencies: IpcDependencies): Promise<{ ok: boolean; message: string }> {
  const session = (await dependencies.recovery.listActive()).find((item) => item.sessionId === sessionId);
  if (!session) return { ok: false, message: '找不到需要恢复的会话' };
  try {
    const { state } = session;
    if (state.artifactDirectory && state.artifactBackupDirectory) {
      const generated = `${state.artifactDirectory}.fe-deployer-recovery-${Date.now()}`;
      if (await exists(state.artifactDirectory)) await crossDeviceRename(state.artifactDirectory, generated);
      if (await exists(state.artifactBackupDirectory)) await crossDeviceRename(state.artifactBackupDirectory, state.artifactDirectory);
      if (await exists(generated)) await removeTree(generated);
    }
    if (state.dependenciesBackupDirectory) {
      const projectNodeModules = path.join(state.projectDirectory, 'node_modules');
      const generated = `${projectNodeModules}.fe-deployer-recovery-${Date.now()}`;
      if (await exists(projectNodeModules)) await crossDeviceRename(projectNodeModules, generated);
      if (await exists(state.dependenciesBackupDirectory)) await crossDeviceRename(state.dependenciesBackupDirectory, projectNodeModules);
      if (await exists(generated)) await removeTree(generated);
    }
    if (await dependencies.git.isRepository(state.projectDirectory)) await dependencies.git.restore(state);
    await dependencies.recovery.markRecovered(session);
    // Clean up the session directory after successful recovery.
    const sessionDirectory = state.sessionDirectory || (dependencies.workDirectory
      ? path.join(dependencies.workDirectory, session.sessionId)
      : undefined);
    if (sessionDirectory) await removeTree(sessionDirectory).catch(() => undefined);
    if (state.artifactBackupDirectory) await removeTree(path.dirname(state.artifactBackupDirectory));
    return { ok: true, message: '本地项目和产物已恢复' };
  } catch (error) {
    const message = errorMessage(error);
    await dependencies.recovery.update(session, { status: 'failed', error: message });
    return { ok: false, message };
  }
}

async function exists(filePath: string): Promise<boolean> {
  return fs.stat(filePath).then(() => true).catch(() => false);
}
