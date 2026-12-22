import { app, autoUpdater, BrowserWindow } from 'electron';
import started from 'electron-squirrel-startup';
import path from 'node:path';
import { registerIpcHandlers } from './main/ipc/handlers';
import { ConfigRegistry } from './main/services/config-registry';
import { DeploymentOrchestrator } from './main/services/deployment-orchestrator';
import { GitService } from './main/services/git-service';
import { ProjectInspector } from './main/services/project-inspector';
import { RecoveryService } from './main/services/recovery-service';
import { SshService } from './main/services/ssh-service';
import { DeploymentHistoryService } from './main/services/deployment-history';
import { AppSettingsService } from './main/services/app-settings';
import { UpdateService } from './main/services/update-service';
import { defaultResourceLockService } from './main/services/resource-lock';
import { loadRendererEntry } from './main/renderer-entry';
import { isAllowedRendererNavigation } from './main/navigation-policy';
import { BranchMonitorService } from './main/services/branch-monitor-service';
import { ElectronSecretStorage } from './main/services/secret-storage';
import { exitAfterStartupFailure } from './main/startup-failure';
import { completeStartupSmoke, isStartupSmoke } from './main/startup-smoke';

declare const MAIN_WINDOW_WEBPACK_ENTRY: string;
declare const MAIN_WINDOW_PRELOAD_WEBPACK_ENTRY: string;

const ownsSingleInstance = !started && app.requestSingleInstanceLock();

// Windows 系统通知依赖 AppUserModelId；不设置时打包后的发布结果通知不会弹出。
// Squirrel 安装器生成的快捷方式以可执行文件路径作为 AUMID，因此使用 process.execPath。
if (process.platform === 'win32') app.setAppUserModelId(process.execPath);

let handlersRegistered = false;
let branchMonitorService: BranchMonitorService | undefined;

async function createWindow(): Promise<void> {
  const configDirectory = path.join(app.getPath('userData'), 'configs');
  const recoveryDirectory = path.join(app.getPath('userData'), 'recovery');
  const workDirectory = path.join(app.getPath('userData'), 'sessions');
  const history = new DeploymentHistoryService(path.join(app.getPath('userData'), 'history', 'deployments.json'));
  const appSettings = new AppSettingsService(path.join(app.getPath('userData'), 'app-settings.json'));
  const updateService = new UpdateService({
    settings: appSettings,
    autoUpdater,
    currentVersion: app.getVersion(),
  });
  const git = new GitService();
  const recovery = new RecoveryService(recoveryDirectory);
  const registry = new ConfigRegistry({ directory: configDirectory });
  const ssh = new SshService();
  const inspector = new ProjectInspector(git);
  const orchestrator = new DeploymentOrchestrator({ recovery, workDirectory, git, ssh, history, resourceLocks: defaultResourceLockService });
  const secretStorage = new ElectronSecretStorage();
  const branchMonitor = branchMonitorService ?? new BranchMonitorService({
    stateFile: path.join(app.getPath('userData'), 'branch-monitor-state.json'),
    listConfigs: async () => {
      const summaries = await registry.list();
      return Promise.all(summaries.filter((item) => item.valid).map((item) => registry.load(item.id)));
    },
    git,
    deploy: async (config, releaseNotes) => {
      const auth = config.server.authentication;
      const credentials = auth.type === 'password' && auth.encryptedPassword
        ? { password: await secretStorage.decrypt(auth.encryptedPassword) }
        : auth.type === 'privateKey' && auth.encryptedPrivateKey
          ? { privateKey: await secretStorage.decrypt(auth.encryptedPrivateKey), passphrase: undefined }
          : undefined;
      const result = await orchestrator.execute({
        runtime: { config, credentials },
        releaseNotes,
        config: { id: config.id, name: config.displayName },
      });
      return result;
    },
    onUpdate: (update) => {
      for (const window of BrowserWindow.getAllWindows()) window.webContents.send('branch-monitor:update', update);
    },
    onCheck: (record) => {
      for (const window of BrowserWindow.getAllWindows()) window.webContents.send('branch-monitor:checked', record);
    },
    isProjectBusy: (config) => defaultResourceLockService.isLocked(`project:${path.resolve(config.project.directory)}`),
  });
  branchMonitorService = branchMonitor;

  // Clean up orphaned session directories and stale recovery journals from
  // previous runs. This reclaims disk space from node_modules backups that
  // were not removed due to crashes or Windows file-lock issues.
  await recovery.cleanupStale(workDirectory).catch(() => undefined);

  if (!handlersRegistered) {
    registerIpcHandlers({
      registry,
      inspector,
      git,
      ssh,
      recovery,
      orchestrator,
      workDirectory,
      history,
      resourceLocks: defaultResourceLockService,
      appSettings,
      updateService,
      branchMonitor,
      rendererEntry: MAIN_WINDOW_WEBPACK_ENTRY,
    });
    handlersRegistered = true;
    updateService.start();
    void updateService.refreshSettings();
    updateService.scheduleAutoCheck();
  }

  const mainWindow = new BrowserWindow({
    width: 1260,
    height: 860,
    minWidth: 1024,
    minHeight: 700,
    backgroundColor: '#f5f7fb',
    webPreferences: {
      preload: MAIN_WINDOW_PRELOAD_WEBPACK_ENTRY,
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
    },
  });
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (!isAllowedRendererNavigation(url, MAIN_WINDOW_WEBPACK_ENTRY)) event.preventDefault();
  });
  mainWindow.webContents.on('will-attach-webview', (event) => {
    event.preventDefault();
  });
  await loadRendererEntry(mainWindow, MAIN_WINDOW_WEBPACK_ENTRY);
  branchMonitor.start();
  if (isStartupSmoke(process.argv)) completeStartupSmoke(app, process.stdout);
}

if (!ownsSingleInstance) {
  app.quit();
} else {
  app.on('second-instance', () => {
    const window = BrowserWindow.getAllWindows()[0];
    if (!window) return;
    if (window.isMinimized()) window.restore();
    window.focus();
  });

  app.whenReady().then(() => createWindow()).catch((error: unknown) => {
    exitAfterStartupFailure(app, error);
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });

  app.on('before-quit', () => branchMonitorService?.stop());

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) void createWindow();
  });
}
