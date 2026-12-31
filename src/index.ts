import { app, autoUpdater, BrowserWindow, Notification, nativeImage } from 'electron';
import type { NativeImage } from 'electron';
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
import { BranchMonitorNotifier } from './main/services/branch-monitor-notifier';
import { TaskbarUpdateIndicator, UPDATE_OVERLAY_ICON_DATA_URL } from './main/services/taskbar-update-indicator';
import { ElectronSecretStorage } from './main/services/secret-storage';
import { DEFAULT_ENVIRONMENT_ID, listEnvironments, resolveEnvironment } from './shared/deploy-environments';
import { errorMessage } from './shared/errors';
import type { DeploymentResult, RuntimeCredentials, StoredDeployConfig } from './shared/config-types';
import { exitAfterStartupFailure } from './main/startup-failure';
import { completeStartupSmoke, isStartupSmoke } from './main/startup-smoke';

declare const MAIN_WINDOW_WEBPACK_ENTRY: string;
declare const MAIN_WINDOW_PRELOAD_WEBPACK_ENTRY: string;

const ownsSingleInstance = !started && app.requestSingleInstanceLock();

// userData 目录按应用名解析；固定为 fe-deployer，避免临时/测试打包改名后读写到空目录。
app.setName('fe-deployer');

// Windows 系统通知依赖 AppUserModelId；不设置时打包后的发布结果通知不会弹出。
// Squirrel 安装器生成的快捷方式以可执行文件路径作为 AUMID，因此使用 process.execPath。
if (process.platform === 'win32') app.setAppUserModelId(process.execPath);

let handlersRegistered = false;
let branchMonitorService: BranchMonitorService | undefined;
let taskbarUpdateIndicator: TaskbarUpdateIndicator<NativeImage> | undefined;

const MONITOR_DEPLOY_STATUS_LABEL: Record<DeploymentResult['status'], string> = {
  success: '成功',
  failed: '失败',
  rolledBack: '已回滚',
  partialSuccess: '部分成功',
  cancelled: '已取消',
  uncertain: '结果未知',
};

/** 汇总监听发布的多环境结果：状态规则与手动多环境发布一致，全部成功才算 success。 */
function summarizeMonitorDeploy(
  results: DeploymentResult[],
  environmentNames: Map<string, string>,
): { status: string; message: string; environments: Array<{ environmentId?: string; environmentName?: string; status: string; message: string; commit?: string }> } {
  const nameFor = (result: DeploymentResult): string => result.environmentName
    || (result.environmentId ? environmentNames.get(result.environmentId) || result.environmentId : '默认环境');
  const parts = results.map((result) => {
    const name = nameFor(result);
    return `${name}：${MONITOR_DEPLOY_STATUS_LABEL[result.status]}${result.status === 'success' ? '' : `（${result.message.slice(0, 160)}）`}`;
  });
  const succeeded = results.filter((item) => item.status === 'success').length;
  const status = results.length > 0 && succeeded === results.length
    ? 'success'
    : results.some((item) => item.status === 'uncertain')
      ? 'uncertain'
      : succeeded > 0
        ? 'partialSuccess'
        : results.length > 0 && results.every((item) => item.status === 'cancelled')
          ? 'cancelled'
          : 'failed';
  const message = results.length === 1
    ? (results[0]!.status === 'success' ? `发布成功：${nameFor(results[0]!)}` : results[0]!.message)
    : status === 'success'
      ? `全部 ${results.length} 个环境发布成功：${parts.join('；')}`
      : `多环境发布结束（成功 ${succeeded}/${results.length}）：${parts.join('；')}`;
  return {
    status,
    message,
    environments: results.map((result) => ({
      environmentId: result.environmentId,
      environmentName: result.environmentName || nameFor(result),
      status: result.status,
      message: result.message,
      commit: result.status === 'success' ? result.commit : undefined,
    })),
  };
}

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
  const resolveStoredCredentials = async (
    authentication: StoredDeployConfig['server']['authentication'],
  ): Promise<RuntimeCredentials | undefined> => {
    if (authentication.type === 'password' && authentication.encryptedPassword) {
      return { password: await secretStorage.decrypt(authentication.encryptedPassword) };
    }
    if (authentication.type === 'privateKey' && authentication.encryptedPrivateKey) {
      return { privateKey: await secretStorage.decrypt(authentication.encryptedPrivateKey), passphrase: undefined };
    }
    return undefined;
  };
  const branchMonitorNotifier = new BranchMonitorNotifier({
    isSupported: () => Notification.isSupported(),
    isWindowForeground: () => BrowserWindow.getAllWindows().some((window) => window.isFocused() && !window.isMinimized()),
    createNotification: (options) => new Notification(options),
    onClick: ({ configId, pendingCommit }) => {
      const windows = BrowserWindow.getAllWindows();
      const targetWindow = windows[0];
      if (targetWindow) {
        if (targetWindow.isMinimized()) targetWindow.restore();
        targetWindow.show();
        targetWindow.focus();
      }
      for (const window of windows) window.webContents.send('branch-monitor:navigate', { configId, pendingCommit });
    },
  });
  const taskbarIndicator = taskbarUpdateIndicator ?? new TaskbarUpdateIndicator<NativeImage>({
    getWindows: () => BrowserWindow.getAllWindows(),
    createOverlayIcon: () => nativeImage.createFromDataURL(UPDATE_OVERLAY_ICON_DATA_URL),
    platform: process.platform,
  });
  taskbarUpdateIndicator = taskbarIndicator;
  /** 按当前所有可见待处理更新统一刷新任务栏红色角标与闪烁，避免多配置互相清掉提示。 */
  let refreshTaskbarIndicator: (options?: { flash?: boolean }) => Promise<void> = async () => undefined;
  const branchMonitor = branchMonitorService ?? new BranchMonitorService({
    stateFile: path.join(app.getPath('userData'), 'branch-monitor-state.json'),
    listConfigs: async () => {
      const summaries = await registry.list();
      return Promise.all(summaries.filter((item) => item.valid).map((item) => registry.load(item.id)));
    },
    git,
    deploy: async ({ config, environmentIds, releaseNotes }) => {
      const environmentNames = new Map(listEnvironments(config).map((item) => [item.id, item.name]));
      const items: Array<{
        runtime: { config: StoredDeployConfig; credentials: RuntimeCredentials | undefined };
        releaseNotes: string;
        environment?: { id: string; name: string };
      }> = [];
      const resultsById = new Map<string, DeploymentResult>();
      for (const environmentId of environmentIds) {
        const environmentName = environmentNames.get(environmentId) || environmentId;
        const environment = environmentId === DEFAULT_ENVIRONMENT_ID ? undefined : { id: environmentId, name: environmentName };
        try {
          const resolved = resolveEnvironment(config, environmentId);
          const credentials = await resolveStoredCredentials(resolved.server.authentication);
          items.push({ runtime: { config: resolved, credentials }, releaseNotes, environment });
        } catch (error) {
          // 单个环境准备失败（如凭据解密失败）记为失败并继续其余环境。
          resultsById.set(environmentId, {
            sessionId: '',
            releaseId: '',
            status: 'failed',
            message: errorMessage(error),
            configId: config.id,
            configName: config.displayName,
            environmentId: environment?.id,
            environmentName: environment?.name,
          });
        }
      }
      if (items.length) {
        const batchResults = items.length > 1
          ? await orchestrator.executeBatch(items, { configId: config.id, configName: config.displayName })
          : [await orchestrator.execute({
            ...items[0]!,
            config: { id: config.id, name: config.displayName },
          })];
        for (const [index, result] of batchResults.entries()) {
          const item = items[index]!;
          resultsById.set(item.environment?.id || DEFAULT_ENVIRONMENT_ID, result);
        }
      }
      const results = environmentIds.map((environmentId): DeploymentResult => resultsById.get(environmentId) || {
        sessionId: '',
        releaseId: '',
        status: 'failed',
        message: '发布未执行',
        configId: config.id,
        configName: config.displayName,
        environmentId: environmentId === DEFAULT_ENVIRONMENT_ID ? undefined : environmentId,
        environmentName: environmentId === DEFAULT_ENVIRONMENT_ID ? undefined : environmentNames.get(environmentId) || environmentId,
      });
      return summarizeMonitorDeploy(results, environmentNames);
    },
    onUpdate: (update) => {
      for (const window of BrowserWindow.getAllWindows()) window.webContents.send('branch-monitor:update', update);
    },
    onCheck: (record) => {
      for (const window of BrowserWindow.getAllWindows()) window.webContents.send('branch-monitor:checked', record);
      // 检查记录覆盖发现更新、发布成功/失败、忽略提交等情况，统一据此校正任务栏提示。
      void refreshTaskbarIndicator({ flash: false });
    },
    onNotify: (event) => {
      branchMonitorNotifier.handle(event);
      void refreshTaskbarIndicator({ flash: event.kind === 'updateAvailable' });
    },
    isProjectBusy: (config) => defaultResourceLockService.isLocked(`project:${path.resolve(config.project.directory)}`),
  });
  branchMonitorService = branchMonitor;
  let queuedIndicatorRefresh: { flash?: boolean } | undefined;
  let indicatorRefreshRunning: Promise<void> | undefined;
  refreshTaskbarIndicator = (options = {}) => {
    queuedIndicatorRefresh = { flash: queuedIndicatorRefresh?.flash === true || options.flash === true };
    if (!indicatorRefreshRunning) {
      indicatorRefreshRunning = (async () => {
        try {
          while (queuedIndicatorRefresh) {
            const current = queuedIndicatorRefresh;
            queuedIndicatorRefresh = undefined;
            try {
              const statuses = await branchMonitor.getStatus();
              if (statuses.length > 0) taskbarIndicator.show({ flash: current.flash === true });
              else taskbarIndicator.clear();
            } catch {
              // 任务栏提示读取失败不影响监听检查与发布
            }
          }
        } finally {
          indicatorRefreshRunning = undefined;
        }
      })();
    }
    return indicatorRefreshRunning;
  };

  // Clean up orphaned session directories and stale recovery journals from
  // previous runs. This reclaims disk space from node_modules backups that
  // were not removed due to crashes or Windows file-lock issues.
  // 跨盘项目把会话目录放在项目所在磁盘旁的 `.fe-deployer-sessions`，同样需要按已保存配置补扫。
  let projectSessionRoots: string[] = [];
  try {
    const summaries = await registry.list();
    projectSessionRoots = summaries
      .map((item) => item.projectDirectory.trim())
      .filter(Boolean)
      .map((directory) => path.join(path.dirname(path.resolve(directory)), '.fe-deployer-sessions'));
  } catch {
    projectSessionRoots = [];
  }
  await recovery.cleanupStale(workDirectory, projectSessionRoots).catch(() => undefined);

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
      refreshUpdateIndicator: () => refreshTaskbarIndicator({ flash: false }),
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
  mainWindow.on('focus', () => taskbarIndicator.handleWindowFocus());
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (!isAllowedRendererNavigation(url, MAIN_WINDOW_WEBPACK_ENTRY)) event.preventDefault();
  });
  mainWindow.webContents.on('will-attach-webview', (event) => {
    event.preventDefault();
  });
  await loadRendererEntry(mainWindow, MAIN_WINDOW_WEBPACK_ENTRY);
  branchMonitor.start();
  void refreshTaskbarIndicator({ flash: true });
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
