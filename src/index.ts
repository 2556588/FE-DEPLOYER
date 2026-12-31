import { app, autoUpdater, BrowserWindow, dialog, Menu, Notification, Tray, nativeImage } from 'electron';
import type { MenuItemConstructorOptions, NativeImage } from 'electron';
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
import { BranchMonitorService, type BranchMonitorDeployOutcome } from './main/services/branch-monitor-service';
import { BranchMonitorNotifier } from './main/services/branch-monitor-notifier';
import { DashboardService } from './main/services/dashboard-service';
import { RemoteDeployService } from './main/services/remote-deploy-service';
import { TaskQueueService } from './main/services/task-queue-service';
import { TaskbarUpdateIndicator, UPDATE_OVERLAY_ICON_DATA_URL } from './main/services/taskbar-update-indicator';
import { TrayService, TRAY_ALERT_ICON_DATA_URL, TRAY_ICON_DATA_URL } from './main/services/tray-service';
import { ElectronSecretStorage } from './main/services/secret-storage';
import { ProjectRegistry } from './main/services/project-registry';
import { VaultService } from './main/services/vault-service';
import { BundleService } from './main/services/bundle-service';
import { DevServerManager } from './main/services/dev-server-manager';
import { ClipboardGuard } from './main/services/clipboard-guard';
import { HotkeyManager } from './main/hotkey-manager';
import { Win32Adapter } from './main/platform/win32-adapter';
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
let devServerManagerService: DevServerManager | undefined;
let taskbarUpdateIndicator: TaskbarUpdateIndicator<NativeImage> | undefined;
let trayService: TrayService<NativeImage> | undefined;
// 全局任务面板：记录手动/监听发布的运行与结果；变化即向渲染层广播最新列表。
const taskQueueService = new TaskQueueService(() => {
  for (const window of BrowserWindow.getAllWindows()) window.webContents.send('task-queue:updated', taskQueueService.list());
});
// 托盘「退出」与系统关机走 before-quit；此后窗口 close 不再被拦截为隐藏。
let quitting = false;

/** 从托盘/二次启动恢复主窗口：还原最小化、取消隐藏并聚焦。 */
function revealMainWindow(): void {
  const window = BrowserWindow.getAllWindows()[0];
  if (!window) return;
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
}

/** 托盘退出前的确认：仍有发布任务或托管服务运行时弹窗确认，避免误退中断任务/遗留孤儿进程。 */
function confirmAndQuit(): void {
  void (async () => {
    const runningServers = devServerManagerService?.list().filter((item) => item.status === 'running' || item.status === 'starting').length ?? 0;
    const activeDeploy = taskQueueService.list().some((item) => item.status === 'running');
    if (runningServers > 0 || activeDeploy) {
      const details: string[] = [];
      if (activeDeploy) details.push('有发布任务正在执行，退出可能中断构建/上传');
      if (runningServers > 0) details.push(`有 ${runningServers} 个托管 Dev Server 正在运行，退出将停止全部服务`);
      const { response } = await dialog.showMessageBox({
        type: 'warning',
        title: '确认退出',
        message: '仍有任务进行中，确定要退出吗？',
        detail: `${details.join('；')}。`,
        buttons: ['停止服务并退出', '取消'],
        defaultId: 1,
        cancelId: 1,
        noLink: true,
      });
      if (response !== 0) return;
    }
    quitting = true;
    void devServerManagerService?.stopAll().catch(() => undefined);
    app.quit();
  })();
}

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
  const smokeMode = isStartupSmoke(process.argv);
  const configDirectory = path.join(app.getPath('userData'), 'configs');
  const recoveryDirectory = path.join(app.getPath('userData'), 'recovery');
  const workDirectory = path.join(app.getPath('userData'), 'sessions');
  const history = new DeploymentHistoryService(path.join(app.getPath('userData'), 'history', 'deployments.json'));
  const appSettings = new AppSettingsService(path.join(app.getPath('userData'), 'app-settings.json'));
  const settings = await appSettings.get();
  // 关闭窗口是否驻留托盘可在应用设置中随时切换；smoke 模式保持默认行为以便正常退出。
  let closeToTray = settings.closeToTray !== false && !smokeMode;
  /** 开机自启只写 Windows 安装版的启动项；dev/打包目录运行不注册，避免注册 electron.exe。 */
  const applyLaunchAtLogin = (enabled: boolean): void => {
    try {
      if (process.platform === 'win32' && app.isPackaged) app.setLoginItemSettings({ openAtLogin: enabled });
    } catch {
      // 启动项注册失败不影响应用运行
    }
  };
  applyLaunchAtLogin(settings.launchAtLogin === true);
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
  // 工作台扩展服务：项目中心 / 凭证库 / 导出包 / 托管 Dev Server / 剪贴板守卫 / 平台适配 / 全局快捷键
  const projectsRegistry = new ProjectRegistry({
    filePath: path.join(app.getPath('userData'), 'projects.json'),
    secrets: secretStorage,
  });
  const vaultService = new VaultService({
    filePath: path.join(app.getPath('userData'), 'vault.json'),
    secrets: secretStorage,
  });
  const bundleService = new BundleService({ projects: projectsRegistry, vault: vaultService, configs: registry });
  const devServerManager = new DevServerManager();
  devServerManagerService = devServerManager;
  const clipboardGuard = new ClipboardGuard();
  const platformAdapter = new Win32Adapter();
  const hotkeyManager = new HotkeyManager();
  /** 全局快捷键触发：唤起主窗口并通知渲染层打开 Ctrl+K 命令面板。 */
  const applyGlobalHotkey = (accelerator: string | undefined): void => {
    void hotkeyManager.register(accelerator ?? '', () => {
      revealMainWindow();
      for (const window of BrowserWindow.getAllWindows()) window.webContents.send('workbench:open-palette');
    }).then((result) => {
      if (!result.registered && result.error) console.warn(`[workbench] ${result.error}`);
    }).catch(() => undefined);
  };
  applyGlobalHotkey(settings.globalHotkey);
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
  /** 监听发布执行体：按所选环境准备凭据并串行发布，返回聚合结果（供监听服务与任务面板共用）。 */
  const runMonitorDeploy = async (
    config: StoredDeployConfig,
    environmentIds: string[],
    releaseNotes: string,
    environmentNames: Map<string, string>,
  ): Promise<BranchMonitorDeployOutcome> => {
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
  };
  const branchMonitor = branchMonitorService ?? new BranchMonitorService({
    stateFile: path.join(app.getPath('userData'), 'branch-monitor-state.json'),
    listConfigs: async () => {
      const summaries = await registry.list();
      return Promise.all(summaries.filter((item) => item.valid).map((item) => registry.load(item.id)));
    },
    git,
    deploy: async ({ config, environmentIds, releaseNotes }) => {
      const environmentNames = new Map(listEnvironments(config).map((item) => [item.id, item.name]));
      const queueEntry = taskQueueService.start({
        kind: 'monitor',
        configId: config.id,
        configName: config.displayName,
        environmentNames: environmentIds.map((id) => environmentNames.get(id) || id),
      });
      try {
        const outcome = await runMonitorDeploy(config, environmentIds, releaseNotes, environmentNames);
        taskQueueService.finish(queueEntry.id, {
          status: outcome.status === 'success' ? 'success' : outcome.status === 'uncertain' ? 'uncertain' : outcome.status === 'cancelled' ? 'cancelled' : 'failed',
          message: outcome.message,
        });
        return outcome;
      } catch (error) {
        taskQueueService.finish(queueEntry.id, { status: 'failed', message: errorMessage(error) });
        throw error;
      }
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
    // 托管 Dev Server 运行中：仍 fetch 并提示新提交，仅暂缓自动发布等待人工确认。
    canAutoDeploy: (config) => !devServerManager.hasRunningForDirectory(config.project.directory),
  });
  branchMonitorService = branchMonitor;
  // 发布总览：本地聚合 + 按需串行读取各环境远端 current 指针（只读，不跳过主机指纹确认）。
  const dashboard = new DashboardService({
    listSummaries: () => registry.list(),
    loadConfig: (id) => registry.load(id),
    getMonitorStatuses: () => branchMonitor.getStatus(),
    listHistory: () => history.list(),
    readRemoteCurrent: async (configId, environmentId) => {
      const stored = await registry.load(configId);
      const resolvedEnvironment = environmentId === DEFAULT_ENVIRONMENT_ID ? undefined : environmentId;
      const resolved = resolvedEnvironment ? resolveEnvironment(stored, resolvedEnvironment) : stored;
      const credentials = await resolveStoredCredentials(resolved.server.authentication);
      const connection = await ssh.connect(resolved.server, credentials ?? {});
      try {
        return await new RemoteDeployService().readCurrentDeployment(connection, resolved.server.remotePath);
      } finally {
        connection.close();
      }
    },
  });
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
              // 托盘红点与任务栏角标同步：有待发布更新时叠加红点。
              trayService?.setAlert(statuses.length > 0);
              // 托盘 tooltip/菜单同步：托管服务运行数 + 待发布更新数。
              trayService?.updateStatus({
                runningServers: devServerManager.list().filter((item) => item.status === 'running' || item.status === 'starting').length,
                pendingUpdates: statuses.length,
              });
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
      dashboard,
      taskQueue: taskQueueService,
      projects: projectsRegistry,
      vault: vaultService,
      bundle: bundleService,
      devServer: devServerManager,
      platform: platformAdapter,
      clipboardGuard,
      hotkey: hotkeyManager,
      refreshUpdateIndicator: () => refreshTaskbarIndicator({ flash: false }),
      onGlobalHotkeyChanged: (accelerator) => applyGlobalHotkey(accelerator),
      applyLaunchAtLogin,
      onCloseToTrayChanged: (enabled) => { closeToTray = enabled && !smokeMode; },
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
  // 托盘常驻：关闭窗口隐藏而不是退出；真正退出（托盘菜单/系统关机）时 quitting 已置位。
  mainWindow.on('close', (event) => {
    if (quitting || !closeToTray) return;
    event.preventDefault();
    mainWindow.hide();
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
  // 托管服务状态变化即同步托盘 tooltip/菜单（与任务栏角标刷新同循环）。
  devServerManager.onUpdate(() => { void refreshTaskbarIndicator({ flash: false }); });
  // 托盘只创建一次（activate 重建窗口时复用）；smoke 模式不驻留托盘。
  if (!trayService) {
    trayService = new TrayService<NativeImage>({
      createIcon: () => nativeImage.createFromDataURL(TRAY_ICON_DATA_URL),
      createAlertIcon: () => nativeImage.createFromDataURL(TRAY_ALERT_ICON_DATA_URL),
      createTray: (icon) => new Tray(icon),
      createMenu: (template) => Menu.buildFromTemplate(template as MenuItemConstructorOptions[]),
      actions: {
        showMainWindow: revealMainWindow,
        stopAllDevServers: () => { void devServerManager.stopAll(); },
        quit: () => { void confirmAndQuit(); },
      },
    });
  }
  if (!smokeMode) trayService.create();
  void refreshTaskbarIndicator({ flash: true });
  if (isStartupSmoke(process.argv)) completeStartupSmoke(app, process.stdout);
}

if (!ownsSingleInstance) {
  app.quit();
} else {
  app.on('second-instance', () => {
    revealMainWindow();
  });

  app.whenReady().then(() => createWindow()).catch((error: unknown) => {
    exitAfterStartupFailure(app, error);
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });

  app.on('before-quit', () => {
    quitting = true;
    branchMonitorService?.stop();
    trayService?.destroy();
    // 兜底清理：确保托管 Dev Server 不遗留孤儿进程。
    void devServerManagerService?.stopAll().catch(() => undefined);
  });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) void createWindow();
  });
}
