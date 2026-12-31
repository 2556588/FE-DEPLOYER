import path from 'node:path';
import { BrowserWindow, Notification, dialog, ipcMain } from 'electron';
import type { IpcMainInvokeEvent } from 'electron';
import type {
  PublicDeployConfig,
  RuntimeCredentials,
  StoredDeployConfig,
  GitSessionState,
  DeploymentHistoryRecord,
  DeploymentResult,
  DeployPreview,
  RemoteCurrentDeployment,
  RemoteReleasesResult,
} from '../../shared/config-types';
import type { DeployRequest, DeployStartResult, SaveConfigRequest } from '../../shared/ipc-types';
import type { AppSettingsInput } from '../../shared/update-types';
import { listEnvironments, resolveEnvironment, incompleteDeployFields } from '../../shared/deploy-environments';
import { CONFIG_CORRUPT_ERROR_PREFIX, errorMessage, UserFacingError } from '../../shared/errors';
import { ConfigRegistry } from '../services/config-registry';
import { removeTree } from '../services/build-service';
import { DeploymentOrchestrator, type BatchDeployItem } from '../services/deployment-orchestrator';
import { GitService, isFullCommitHash } from '../services/git-service';
import { ProjectInspector } from '../services/project-inspector';
import { RecoveryService } from '../services/recovery-service';
import { restoreDirectoryFromBackup } from '../services/recovery-paths';
import { ElectronSecretStorage, type SecretStorageAdapter } from '../services/secret-storage';
import { SshService } from '../services/ssh-service';
import { RemoteDeployService } from '../services/remote-deploy-service';
import { DeploymentHistoryService } from '../services/deployment-history';
import { AppSettingsService, DEFAULT_APP_SETTINGS } from '../services/app-settings';
import { UpdateService } from '../services/update-service';
import { BranchMonitorService } from '../services/branch-monitor-service';
import { DashboardService } from '../services/dashboard-service';
import { TaskQueueService } from '../services/task-queue-service';
import { ProjectRegistry } from '../services/project-registry';
import { VaultService } from '../services/vault-service';
import { BundleService } from '../services/bundle-service';
import { DevServerManager } from '../services/dev-server-manager';
import { ClipboardGuard } from '../services/clipboard-guard';
import { HotkeyManager } from '../hotkey-manager';
import { Win32Adapter } from '../platform/win32-adapter';
import { registerProjectHandlers } from './project-handlers';
import { registerVaultHandlers } from './vault-handlers';
import { registerBundleHandlers } from './bundle-handlers';

import type { DashboardRemoteRefreshResult } from '../../shared/dashboard-types';
import type { TaskQueueEntry } from '../../shared/task-queue-types';
import { buildDeployNotificationContent, shouldNotifyDeployResult } from '../services/deploy-notify-content';
import { defaultResourceLockService, type ResourceLockService } from '../services/resource-lock';
import { isAllowedRendererNavigation } from '../navigation-policy';
import { editableToStored } from './credential-wiring';
import {
  appSettingsSaveArgsSchema,
  defaultPathArgsSchema,
  deployStartArgsSchema,
  directoryArgsSchema,
  duplicateArgsSchema,
  idArgsSchema,
  branchMonitorResolveArgsSchema,
  importArgsSchema,
  importJsonArgsSchema,
  noArgsSchema,
  optionalDisplayNameArgsSchema,
  parseIpcArgs,
  remoteArgsSchema,
  rollbackArgsSchema,
  saveArgsSchema,
  sshPreviewArgsSchema,
  sshTestArgsSchema,
  versionDiffArgsSchema,
} from './schemas';

export interface IpcDependencies {
  registry: ConfigRegistry;
  inspector: ProjectInspector;
  git: GitService;
  ssh: SshService;
  recovery: RecoveryService;
  orchestrator: DeploymentOrchestrator;
  secretStorage?: SecretStorageAdapter;
  workDirectory?: string;
  history?: DeploymentHistoryService;
  resourceLocks?: ResourceLockService;
  appSettings?: AppSettingsService;
  updateService?: UpdateService;
  branchMonitor?: BranchMonitorService;
  /** 发布总览聚合服务（可选，测试环境可缺省）。 */
  dashboard?: DashboardService;
  /** 全局任务面板（可选，测试环境可缺省）：记录每次手动发布的运行与结果。 */
  taskQueue?: TaskQueueService;
  /** 监听待处理状态变化后刷新任务栏角标/闪烁（由主进程注入）。 */
  refreshUpdateIndicator?: () => void | Promise<void>;
  /** 保存应用设置后注册/注销开机自启（由主进程注入；仅 Windows 安装版实际生效）。 */
  applyLaunchAtLogin?: (enabled: boolean) => void;
  /** 托盘驻留开关变化后同步窗口关闭行为（由主进程注入）。 */
  onCloseToTrayChanged?: (enabled: boolean) => void;
  /** 工作台扩展服务（可选，测试环境可缺省）。 */
  projects?: ProjectRegistry;
  vault?: VaultService;
  bundle?: BundleService;
  devServer?: DevServerManager;
  platform?: Win32Adapter;
  clipboardGuard?: ClipboardGuard;
  hotkey?: HotkeyManager;
  /** 全局快捷键设置变化后重新注册（由主进程注入）。 */
  onGlobalHotkeyChanged?: (accelerator: string | undefined) => void;
  rendererEntry: string;
}

export function registerIpcHandlers(dependencies: IpcDependencies): void {
  const secretStorage = dependencies.secretStorage || new ElectronSecretStorage();
  let activeController: AbortController | undefined;
  const handle = (
    channel: string,
    schema: Parameters<typeof parseIpcArgs>[0],
    handler: (args: unknown[]) => unknown,
  ): void => guardedHandle(channel, schema, handler, dependencies.rendererEntry);
  /** 把 DeploymentResult 的状态映射为任务面板状态并结束对应条目。 */
  const finishTaskQueue = (entry: TaskQueueEntry | undefined, status: DeploymentResult['status'], message: string | undefined): void => {
    if (!entry || !dependencies.taskQueue) return;
    const queueStatus: TaskQueueEntry['status'] = status === 'success'
      ? 'success'
      : status === 'uncertain' ? 'uncertain' : status === 'cancelled' ? 'cancelled' : 'failed';
    dependencies.taskQueue.finish(entry.id, { status: queueStatus, message });
  };

  handle('task-queue:list', noArgsSchema, () => dependencies.taskQueue?.list() ?? []);
  handle('config:list', noArgsSchema, () => dependencies.registry.list());
  // 工作台扩展通道：项目中心 / 托管服务 / 端口 / 凭证库 / 导出包 / 快捷键
  registerProjectHandlers(handle, {
    configs: dependencies.registry,
    projects: dependencies.projects,
    vault: dependencies.vault,
    devServer: dependencies.devServer,
    platform: dependencies.platform,
    appSettings: dependencies.appSettings,
    hotkey: dependencies.hotkey,
  });
  registerVaultHandlers(handle, {
    vault: dependencies.vault,
    projects: dependencies.projects,
    clipboardGuard: dependencies.clipboardGuard,
    platform: dependencies.platform,
    appSettings: dependencies.appSettings,
  });
  registerBundleHandlers(handle, { bundle: dependencies.bundle });
  handle('branch-monitor:status', noArgsSchema, () => dependencies.branchMonitor?.getStatus() ?? []);
  handle('branch-monitor:history', idArgsSchema, async (args) => dependencies.branchMonitor?.getHistory(args[0] as string) ?? []);
  handle('branch-monitor:check', idArgsSchema, async (args) => dependencies.branchMonitor?.checkNow(args[0] as string, { manual: true }));
  handle('branch-monitor:resolve', branchMonitorResolveArgsSchema, async (args) => {
    const [configId, action, releaseNotes, confirmation] = args as [string, 'publish' | 'later' | 'disable', string | undefined, string | undefined];
    if (!dependencies.branchMonitor) return;
    try {
      if (action === 'disable') {
        const config = await dependencies.registry.load(configId);
        config.branchMonitor.enabled = false;
        await dependencies.registry.save(config);
        return await dependencies.branchMonitor.resolvePending(configId, 'dismissed');
      }
      return await dependencies.branchMonitor.resolvePending(configId, action === 'publish' ? 'deployed' : 'dismissed', releaseNotes, confirmation);
    } finally {
      await dependencies.refreshUpdateIndicator?.();
    }
  });
  handle('config:load', idArgsSchema, async (args) => dependencies.registry.toPublic(await dependencies.registry.load(args[0] as string)));
  handle('config:create', optionalDisplayNameArgsSchema, async (args) => dependencies.registry.toPublic(await dependencies.registry.create(args[0] as string | undefined)));
  handle('config:duplicate', duplicateArgsSchema, async (args) => dependencies.registry.toPublic(await dependencies.registry.duplicate(args[0] as string, args[1] as string | undefined)));
  handle('config:delete', idArgsSchema, async (args) => {
    const id = args[0] as string;
    await dependencies.registry.delete(id);
    await dependencies.branchMonitor?.removeConfig(id).catch(() => undefined);
    // 工作台联动：删除发布配置时解除各项目的关联引用。
    await dependencies.projects?.unlinkDeployConfig(id).catch(() => undefined);
    await dependencies.refreshUpdateIndicator?.();
  });
  handle('config:import', importArgsSchema, async (args) => dependencies.registry.toPublic(await dependencies.registry.importFile(args[0] as string, args[1] as string | undefined)));
  handle('config:import-json', importJsonArgsSchema, async (args) => dependencies.registry.toPublic(await dependencies.registry.importJson(args[0] as string, args[1] as string | undefined)));
  handle('config:save', saveArgsSchema, async (args) => {
    const request = args[0] as SaveConfigRequest;
    const existing = await loadExisting(dependencies.registry, request.config.id, { overwriteCorrupt: request.overwriteCorrupt === true });
    const stored = await editableToStored(request.config, existing, request.credentials, secretStorage, true, request.environmentId);
    const saved = await dependencies.registry.save(stored);
    await dependencies.refreshUpdateIndicator?.();
    return dependencies.registry.toPublic(saved);
  });

  handle('dialog:choose-directory', defaultPathArgsSchema, async (args) => {
    const defaultPath = args[0] as string | undefined;
    const result = await dialog.showOpenDialog({
      title: '选择前端项目目录',
      defaultPath: defaultPath || undefined,
      properties: ['openDirectory', 'createDirectory'],
    });
    return result.canceled ? undefined : result.filePaths[0];
  });
  handle('dialog:choose-file', noArgsSchema, async () => {
    const result = await dialog.showOpenDialog({
      title: '选择配置文件',
      properties: ['openFile'],
      filters: [{ name: 'FE Deployer 配置', extensions: ['json'] }, { name: '所有文件', extensions: ['*'] }],
    });
    return result.canceled ? undefined : result.filePaths[0];
  });

  handle('project:inspect', directoryArgsSchema, (args) => dependencies.inspector.inspect(args[0] as string));
  handle('git:status', directoryArgsSchema, (args) => dependencies.git.getStatus(args[0] as string));
  handle('git:refs', remoteArgsSchema, (args) => dependencies.git.listRefs(args[0] as string, args[1] as string | undefined));

  handle('ssh:test', sshTestArgsSchema, async (args) => {
    const config = args[0] as PublicDeployConfig;
    const credentials = args[1] as RuntimeCredentials | undefined;
    const trustUnknownHost = args[2] as boolean | undefined;
    const environmentId = args[3] as string | undefined;
    const existing = await loadExisting(dependencies.registry, config.id);
    const stored = await editableToStored(config, existing, credentials, secretStorage, false, environmentId);
    const resolved = resolveRuntimeEnvironment(stored, environmentId);
    const resolvedCredentials = await resolveCredentials(resolved.runtime, credentials, secretStorage);
    return dependencies.ssh.testConnection(resolved.runtime.server, resolvedCredentials, { trustUnknownHost });
  });

  handle('deploy:start', deployStartArgsSchema, async (args) => {
    const request = args[0] as DeployRequest;
    if (activeController) throw new UserFacingError('deploy-active', '已有发布任务正在执行');
    // 工作台门禁 1：待补全配置（缺目录/主机/账号/远端路径）直接拦截。
    const incomplete = incompleteDeployFields(request.config);
    if (incomplete.length) {
      throw new UserFacingError('config-incomplete', `配置缺少必填字段（${incomplete.join('、')}），请补全后再发布`);
    }
    // 工作台门禁 2：同目录/父子目录有托管 Dev Server 运行时，先让用户选择处理方式。
    const devServerConflicts = dependencies.devServer?.findConflictsForDirectory(request.config.project.directory) ?? [];
    if (devServerConflicts.length && !request.forceIgnoreDevServer && !request.stopConflictingDevServers) {
      return { status: 'conflict', conflicts: devServerConflicts };
    }
    if (devServerConflicts.length && request.stopConflictingDevServers) {
      await dependencies.devServer?.stopForDirectory(request.config.project.directory);
    }
    const controller = new AbortController();
    activeController = controller;
    let queueEntry: TaskQueueEntry | undefined;
    try {
      const environmentIds = request.environmentIds?.length
        ? [...new Set(request.environmentIds)]
        : [request.environmentId || 'default'];
      // 多环境串行发布：同一项目的资源锁不支持并发，失败后继续剩余环境，最后聚合结果。
      const multiEnvironment = environmentIds.length > 1;
      const environmentNames = await loadEnvironmentNames(dependencies, request.config);
      queueEntry = dependencies.taskQueue?.start({
        kind: 'manual',
        configId: request.config.id,
        configName: request.config.displayName,
        environmentNames: environmentIds.map((id) => environmentNames.get(id) || id),
      });
      const existing = await loadExisting(dependencies.registry, request.config.id);
      const credentialOwner = request.environmentId || 'default';
      const results: DeploymentResult[] = [];
      const items: BatchDeployItem[] = [];
      for (const [index, environmentId] of environmentIds.entries()) {
        const environmentLabel = environmentNames.get(environmentId) || environmentId;
        try {
          // 本次输入的凭据只归属 environmentId 对应的环境；其余环境沿用各自已保存凭据。
          // 旧版单环境请求（无 environmentIds）始终使用本次输入的凭据，行为不变。
          const credentialEnvironmentId = environmentId === 'default' ? undefined : environmentId;
          const itemCredentials = !multiEnvironment || environmentId === credentialOwner ? request.credentials : undefined;
          const stored = await editableToStored(request.config, existing, itemCredentials, secretStorage, false, credentialEnvironmentId);
          const resolved = resolveRuntimeEnvironment(stored, credentialEnvironmentId);
          const credentials = await resolveCredentials(resolved.runtime, itemCredentials, secretStorage);
          const releaseNotes = multiEnvironment
            ? request.releaseNotesByEnvironment?.[environmentId]?.trim() || undefined
            : request.releaseNotes;
          items.push({
            runtime: { config: resolved.runtime, credentials },
            trustUnknownHost: request.trustUnknownHost,
            releaseNotes,
            environment: resolved.environment,
            onProgress: (progress) => {
              // 多环境时日志加环境前缀、百分比按环境数分段折算，整体仍覆盖 0-100。
              const percent = multiEnvironment && progress.percent !== undefined
                ? Math.round(((index + Math.max(0, Math.min(100, progress.percent)) / 100) / environmentIds.length) * 100)
                : progress.percent;
              const message = multiEnvironment ? `[${environmentLabel} ${index + 1}/${environmentIds.length}] ${progress.message}` : progress.message;
              for (const window of BrowserWindow.getAllWindows()) window.webContents.send('deploy:progress', { ...progress, message, percent });
            },
          });
        } catch (error) {
          // 单环境保持抛错（渲染层按原逻辑展示）；多环境记为该环境失败后继续。
          if (!multiEnvironment) throw error;
          results.push({
            sessionId: '',
            releaseId: '',
            status: 'failed',
            message: errorMessage(error),
            configId: request.config.id,
            configName: request.config.displayName,
            environmentId: environmentId === 'default' ? undefined : environmentId,
            environmentName: environmentId === 'default' ? undefined : environmentLabel,
          });
        }
      }
      if (items.length > 1) {
        // 同源环境共享一次构建：批次内按生效源码配置分组，组内复用同一份发布包。
        results.push(...await dependencies.orchestrator.executeBatch(items, {
          signal: controller.signal,
          configId: request.config.id,
          configName: request.config.displayName,
          skipBuild: request.skipBuild,
        }));
      } else if (items.length === 1) {
        const item = items[0]!;
        results.push(await dependencies.orchestrator.execute({
          runtime: item.runtime,
          signal: controller.signal,
          trustUnknownHost: item.trustUnknownHost,
          releaseNotes: item.releaseNotes,
          config: { id: request.config.id, name: request.config.displayName },
          environment: item.environment,
          skipBuild: request.skipBuild,
          onProgress: item.onProgress,
        }));
      }
      if (!multiEnvironment) {
        const single = results[0];
        if (!single) throw new UserFacingError('deploy-cancelled', '发布任务未执行');
        finishTaskQueue(queueEntry, single.status, single.message);
        await syncBranchMonitorAfterManualDeploy(dependencies, request.config.id, [single]);
        notifyDeployOutcome(single);
        return single;
      }
      const aggregate = aggregateDeployResults(results, environmentIds, environmentNames, request, controller.signal.aborted);
      finishTaskQueue(queueEntry, aggregate.status, aggregate.message);
      await syncBranchMonitorAfterManualDeploy(dependencies, request.config.id, aggregate.environmentResults ?? results);
      notifyDeployOutcome(aggregate);
      return aggregate;
    } catch (error) {
      if (queueEntry && dependencies.taskQueue) {
        const cancelled = error instanceof UserFacingError && (error.code === 'deploy-cancelled' || error.code === 'cancelled');
        dependencies.taskQueue.finish(queueEntry.id, { status: cancelled ? 'cancelled' : 'failed', message: errorMessage(error) });
      }
      throw error;
    } finally {
      if (activeController === controller) activeController = undefined;
    }
  });
  handle('deploy:cancel', noArgsSchema, () => {
    activeController?.abort();
  });

  // 发布内容预览：读取远端 current 指针 + 本地 git log diff，纯只读操作。
  handle('deploy:preview', sshPreviewArgsSchema, async (args) => {
    const config = args[0] as PublicDeployConfig;
    const credentials = args[1] as RuntimeCredentials | undefined;
    const trustUnknownHost = args[2] as boolean | undefined;
    const environmentId = args[3] as string | undefined;
    const existing = await loadExisting(dependencies.registry, config.id);
    const stored = await editableToStored(config, existing, credentials, secretStorage, false, environmentId);
    const resolved = resolveRuntimeEnvironment(stored, environmentId);
    const resolvedCredentials = await resolveCredentials(resolved.runtime, credentials, secretStorage);
    return previewDeployment(dependencies, resolved.runtime, resolvedCredentials, { trustUnknownHost });
  });

  // 版本对比：两个远端保留版本之间的本地提交列表（纯 git log，只读）。SHA 格式由 schema 校验。
  handle('deploy:version-diff', versionDiffArgsSchema, async (args) => {
    const [config, fromCommit, toCommit] = args as [PublicDeployConfig, string, string];
    return dependencies.git.listCommits(config.project.directory, fromCommit.toLowerCase(), toCommit.toLowerCase());
  });

  // 一键回滚数据源：列出远端保留的历史版本（只读），并用本地发布历史按 SHA 回填提交/说明。
  handle('deploy:remote-releases', sshPreviewArgsSchema, async (args) => {
    const config = args[0] as PublicDeployConfig;
    const credentials = args[1] as RuntimeCredentials | undefined;
    const trustUnknownHost = args[2] as boolean | undefined;
    const environmentId = args[3] as string | undefined;
    // 与 ssh:test / deploy:preview 一致：按界面当前编辑态（含未保存的 host/remotePath/指纹）建连。
    const existing = await loadExisting(dependencies.registry, config.id);
    const stored = await editableToStored(config, existing, credentials, secretStorage, false, environmentId);
    const resolved = resolveRuntimeEnvironment(stored, environmentId);
    const resolvedCredentials = await resolveCredentials(resolved.runtime, credentials, secretStorage);
    const connection = await dependencies.ssh.connect(resolved.runtime.server, resolvedCredentials, { trustUnknownHost });
    let snapshot;
    try {
      snapshot = await new RemoteDeployService().listRemoteDeployments(connection, resolved.runtime.server.remotePath);
    } finally {
      connection.close();
    }
    const history = dependencies.history ? await dependencies.history.list().catch(() => []) : [];
    return joinHistory(snapshot, history);
  });

  // 一键回滚：版本目录原子切换符号链接，或原地历史包叠加解压，并更新 current 指针。
  handle('deploy:remote-rollback', rollbackArgsSchema, async (args) => {
    const config = args[0] as PublicDeployConfig;
    const credentials = args[1] as RuntimeCredentials | undefined;
    const trustUnknownHost = args[2] as boolean | undefined;
    const releaseId = args[3] as string;
    const kind = args[4] as 'release' | 'package';
    const environmentId = args[5] as string | undefined;
    const existing = await loadExisting(dependencies.registry, config.id);
    const stored = await editableToStored(config, existing, credentials, secretStorage, false, environmentId);
    const resolved = resolveRuntimeEnvironment(stored, environmentId);
    const resolvedCredentials = await resolveCredentials(resolved.runtime, credentials, secretStorage);
    const connection = await dependencies.ssh.connect(resolved.runtime.server, resolvedCredentials, { trustUnknownHost });
    try {
      await new RemoteDeployService().rollbackToRelease(connection, resolved.runtime.server.remotePath, releaseId, {
        kind,
        requiredFile: resolved.runtime.project.requiredFiles[0],
        requiredFiles: resolved.runtime.project.requiredFiles,
      });
    } finally {
      connection.close();
    }
    return { ok: true, message: `已回滚到历史版本 ${releaseId}` };
  });

  handle('recovery:list', noArgsSchema, () => dependencies.recovery.listActive());
  handle('recovery:restore', idArgsSchema, async (args) => recoverSession(args[0] as string, dependencies));
  handle('recovery:discard', idArgsSchema, async (args) => discardSession(args[0] as string, dependencies));
  handle('history:list', noArgsSchema, () => dependencies.history?.list() || Promise.resolve([]));

  // 发布总览：本地聚合（配置 + 历史 + 监听状态）；线上版本需显式刷新（只读 SSH，逐环境回报）。
  handle('dashboard:overview', noArgsSchema, async () => dependencies.dashboard?.getOverview());
  handle('dashboard:refresh-remote', noArgsSchema, async () => {
    if (!dependencies.dashboard) return [] as DashboardRemoteRefreshResult[];
    const sendProgress = (result: DashboardRemoteRefreshResult): void => {
      for (const window of BrowserWindow.getAllWindows()) window.webContents.send('dashboard:remote-progress', result);
    };
    return dependencies.dashboard.refreshRemote(sendProgress);
  });

  // 发布任务状态供更新服务判断：更新重启不能打断正在执行的构建/上传。
  dependencies.updateService?.setDeployActiveGetter(() => Boolean(activeController));
  dependencies.updateService?.subscribe((status) => {
    for (const window of BrowserWindow.getAllWindows()) window.webContents.send('update:status', status);
  });
  const requireUpdateService = (): UpdateService => {
    if (!dependencies.updateService) throw new UserFacingError('update-unavailable', '当前环境未启用应用自动更新');
    return dependencies.updateService;
  };
  handle('app-settings:get', noArgsSchema, () => dependencies.appSettings?.get() ?? Promise.resolve({ ...DEFAULT_APP_SETTINGS }));
  handle('app-settings:save', appSettingsSaveArgsSchema, async (args) => {
    const input = args[0] as AppSettingsInput;
    const settings = dependencies.appSettings
      ? await dependencies.appSettings.save(input)
      : {
        ...DEFAULT_APP_SETTINGS,
        updateFeedUrl: input.updateFeedUrl?.trim() || undefined,
        autoCheckUpdates: input.autoCheckUpdates ?? true,
        closeToTray: input.closeToTray ?? true,
        launchAtLogin: input.launchAtLogin ?? false,
        globalHotkey: input.globalHotkey?.trim() || undefined,
      };
    dependencies.onCloseToTrayChanged?.(settings.closeToTray);
    dependencies.applyLaunchAtLogin?.(settings.launchAtLogin);
    // 全局快捷键变化后由主进程重新注册（注册失败不崩启动）。
    dependencies.onGlobalHotkeyChanged?.(settings.globalHotkey);
    await dependencies.updateService?.refreshSettings();
    return settings;
  });
  handle('update:get-status', noArgsSchema, () => requireUpdateService().getStatus());
  handle('update:check', noArgsSchema, () => requireUpdateService().check());
  handle('update:install', noArgsSchema, () => requireUpdateService().install());
}

/**
 * 发布结束后，若应用不在前台（窗口失焦或最小化），用系统通知提醒用户结果；
 * 点击通知会恢复并聚焦主窗口。前台时页面 banner 已足够，不打扰。
 */
function notifyDeployOutcome(result: DeploymentResult): void {
  if (!shouldNotifyDeployResult(result.status)) return;
  const windows = BrowserWindow.getAllWindows();
  if (windows.some((window) => window.isFocused() && !window.isMinimized())) return;
  if (!Notification.isSupported()) return;
  const { title, body } = buildDeployNotificationContent(result);
  const notification = new Notification({
    title,
    body,
    silent: false,
    // Windows 上通知默认几秒后自动收起，用户不在屏幕前会错过；
    // 'never' 让通知一直停留在屏幕上直到用户手动关闭（关闭后仍保留在通知中心）。
    ...(process.platform === 'win32' ? { timeoutType: 'never' } : {}),
  });
  notification.on('click', () => {
    const window = windows[0];
    if (!window) return;
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
  });
  notification.show();
  // 任务栏图标闪烁双保险：Windows 上持续闪烁直到窗口获得焦点，防止用户错过通知。
  for (const window of windows) window.flashFrame(true);
}

function guardedHandle(
  channel: string,
  schema: Parameters<typeof parseIpcArgs>[0],
  handler: (args: unknown[]) => unknown,
  rendererEntry: string,
): void {
  ipcMain.handle(channel, async (event, ...rawArgs: unknown[]) => {
    assertTrustedIpcSender(event, rendererEntry);
    const args = parseIpcArgs(schema, rawArgs) as unknown[];
    return handler(args);
  });
}

export function assertTrustedIpcSender(event: IpcMainInvokeEvent, rendererEntry: string): void {
  const senderId = event.sender.id;
  const isKnownWindow = BrowserWindow.getAllWindows().some((window) => window.webContents.id === senderId);
  if (!isKnownWindow) throw new UserFacingError('ipc-untrusted-sender', '拒绝来自未知窗口的 IPC 请求');
  const frameUrl = event.senderFrame?.url || event.sender.getURL();
  if (!isAllowedRendererNavigation(frameUrl, rendererEntry)) {
    throw new UserFacingError('ipc-untrusted-sender', '拒绝来自非应用页面的 IPC 请求');
  }
}

/**
 * 手动发布成功后把各环境实际部署提交同步给分支监听，避免监听仍按旧检查点重复提示旧提交。
 * 仅监听目标环境全部成功且提交一致时才会前移检查点；同步失败不影响发布结果返回。
 */
async function syncBranchMonitorAfterManualDeploy(
  dependencies: IpcDependencies,
  configId: string,
  results: DeploymentResult[],
): Promise<void> {
  if (!dependencies.branchMonitor || !results.length) return;
  try {
    await dependencies.branchMonitor.recordManualDeployment(
      configId,
      results.map((result) => ({
        environmentId: result.environmentId,
        status: result.status,
        commit: result.commit,
      })),
    );
  } catch {
    // 监听状态同步失败只影响提示刷新，不应改变本次发布结果。
  }
}

function resolveRuntimeEnvironment(config: StoredDeployConfig, environmentId?: string): { runtime: StoredDeployConfig; environment?: { id: string; name: string } } {
  if (!environmentId || environmentId === 'default') return { runtime: config };
  const environment = listEnvironments(config).find((item) => item.id === environmentId);
  return {
    runtime: resolveEnvironment(config, environmentId),
    environment: { id: environmentId, name: environment?.name || environmentId },
  };
}

/** 加载配置内的环境名称映射（id → 展示名，含默认环境），供多环境发布日志与汇总展示。 */
async function loadEnvironmentNames(dependencies: IpcDependencies, config: PublicDeployConfig): Promise<Map<string, string>> {
  const names = new Map<string, string>([['default', '默认环境']]);
  for (const environment of config.environments ?? []) names.set(environment.id, environment.name);
  // 以已保存配置为准补齐（临时界面修改可能缺少环境定义）。
  try {
    const existing = await loadExisting(dependencies.registry, config.id);
    for (const environment of listEnvironments(existing ?? ({} as StoredDeployConfig))) {
      if (!names.has(environment.id)) names.set(environment.id, environment.name);
    }
  } catch {
    // 名称仅用于展示，读取失败不影响发布。
  }
  return names;
}

/**
 * 聚合多环境发布结果：失败后继续的策略下，逐环境状态汇总为一条结果。
 * 全部成功 → success；任一结果未知 → uncertain；有成功 → partialSuccess；全部取消 → cancelled；其余 → failed。
 */
function aggregateDeployResults(
  results: DeploymentResult[],
  environmentIds: string[],
  environmentNames: Map<string, string>,
  request: DeployRequest,
  cancelled: boolean,
): DeployStartResult {
  const succeeded = results.filter((item) => item.status === 'success');
  const attempted = new Set(results.map((item) => item.environmentId || 'default'));
  const skipped = environmentIds.filter((id) => !attempted.has(id));
  const statusLabel: Record<DeploymentResult['status'], string> = {
    success: '成功',
    failed: '失败',
    rolledBack: '已回滚',
    partialSuccess: '部分成功',
    cancelled: '已取消',
    uncertain: '结果未知',
  };
  const parts = results.map((item) => {
    const label = item.environmentName || (item.environmentId ? environmentNames.get(item.environmentId) || item.environmentId : '默认环境');
    return `${label}：${statusLabel[item.status]}${item.status === 'success' ? '' : `（${item.message.slice(0, 160)}）`}`;
  });
  if (skipped.length) {
    parts.push(`${skipped.map((id) => environmentNames.get(id) || id).join('、')}：未执行（任务${cancelled ? '已取消' : '中止'}）`);
  }
  let status: DeploymentResult['status'];
  if (succeeded.length === environmentIds.length) status = 'success';
  else if (results.some((item) => item.status === 'uncertain')) status = 'uncertain';
  else if (succeeded.length > 0) status = 'partialSuccess';
  else if (results.length > 0 && results.every((item) => item.status === 'cancelled')) status = 'cancelled';
  else status = 'failed';
  const message = status === 'success'
    ? `全部 ${environmentIds.length} 个环境发布成功：${parts.join('；')}`
    : `多环境发布结束（成功 ${succeeded.length}/${environmentIds.length}）：${parts.join('；')}`;
  const firstSuccess = succeeded[0];
  return {
    sessionId: firstSuccess?.sessionId || results[0]?.sessionId || '',
    releaseId: firstSuccess?.releaseId || '',
    status,
    message,
    configId: request.config.id,
    configName: request.config.displayName,
    environmentResults: results,
  };
}

/**
 * 按配置的认证方式解析本次任务凭据：只采用与 auth.type 匹配的运行时输入，
 * 忽略切换认证方式后残留的另一种凭据；运行时未输入时才回退到已保存的加密凭据。
 */
export async function resolveCredentials(config: StoredDeployConfig, runtime: RuntimeCredentials | undefined, secretStorage: SecretStorageAdapter): Promise<RuntimeCredentials> {
  const authentication = config.server.authentication;
  if (authentication.type === 'password') {
    if (runtime?.password) return { password: runtime.password };
    if (authentication.encryptedPassword) return { password: await secretStorage.decrypt(authentication.encryptedPassword) };
    return {};
  }
  if (runtime?.privateKey) return { privateKey: runtime.privateKey, passphrase: runtime.passphrase };
  if (authentication.encryptedPrivateKey) {
    return { privateKey: await secretStorage.decrypt(authentication.encryptedPrivateKey), passphrase: runtime?.passphrase };
  }
  return {};
}

/**
 * 用本地发布历史回填远端版本行的提交/说明信息：远端 manifest 优先（只回填缺失字段），
 * 历史 join 键优先 artifact.sha256，其次 releaseId（inplace 包名剥离 fe-deployer 前缀和时间戳）。
 */
function joinHistory(snapshot: RemoteReleasesResult, history: DeploymentHistoryRecord[]): RemoteReleasesResult {
  const bySha = new Map<string, DeploymentHistoryRecord>();
  const byReleaseId = new Map<string, DeploymentHistoryRecord>();
  for (const record of history) {
    if (record.artifact?.sha256) bySha.set(record.artifact.sha256, record);
    if (record.releaseId && !byReleaseId.has(record.releaseId)) byReleaseId.set(record.releaseId, record);
  }
  const releases = snapshot.releases.map((release) => {
    const manifestId = release.kind === 'package'
      ? release.releaseId.replace(/^fe-deployer-/u, '').replace(/-\d{13}$/u, '')
      : release.releaseId;
    const record = (release.sha256 ? bySha.get(release.sha256) : undefined) ?? byReleaseId.get(manifestId);
    return {
      ...release,
      commit: release.commit ?? record?.commit,
      branch: release.branch ?? record?.branch,
      releaseNotes: release.releaseNotes ?? record?.releaseNotes,
    };
  });
  return { ...snapshot, releases };
}

/**
 * 发布内容预览：连接远端读取 current 指针，结合本地 Git 解析目标版本并列出之间的提交。
 * 远端读取失败会抛出（由渲染层展示）；指针缺失则返回不含 current 的降级结果。
 */
async function previewDeployment(
  dependencies: IpcDependencies,
  config: StoredDeployConfig,
  credentials: RuntimeCredentials,
  options: { trustUnknownHost?: boolean },
): Promise<DeployPreview> {
  const remoteDeploy = new RemoteDeployService();
  const connection = await dependencies.ssh.connect(config.server, credentials, { trustUnknownHost: options.trustUnknownHost });
  let current: RemoteCurrentDeployment | undefined;
  try {
    current = await remoteDeploy.readCurrentDeployment(connection, config.server.remotePath);
  } finally {
    connection.close();
  }

  const directory = config.project.directory;
  const remote = config.source.remote || 'origin';
  const status = await dependencies.git.tryGetStatus(directory);
  const dirty = status?.dirty ?? false;

  let targetCommit: string;
  let targetName: string;
  if (config.source.refType === 'workspace') {
    targetCommit = status?.currentCommit || '';
    targetName = '当前工作区';
  } else {
    const ref = config.source.defaultRef.trim() || status?.currentBranch || '';
    if (!ref) throw new UserFacingError('deploy-preview-invalid', '没有可用的目标版本：请填写目标分支/标签，或确认项目位于 Git 仓库中');
    const resolved = await dependencies.git.resolveRef(directory, ref, config.source.refType, remote);
    targetCommit = resolved.commit;
    // 展示层去掉 refs/remotes|heads|tags 前缀：refs/remotes/origin/xxx → origin/xxx，refs/tags/v1 → v1。
    targetName = resolved.name.replace(/^refs\/(?:remotes|heads|tags)\//u, '');
  }

  // 远端指针里的 commit 必须是完整 40 位 hash 才参与对比；无效（旧指针/被篡改）时按“无法获取线上版本”降级。
  const commits = current?.commit && isFullCommitHash(current.commit) && isFullCommitHash(targetCommit)
    ? await dependencies.git.listCommits(directory, current.commit, targetCommit)
    : [];
  return { current, target: { name: targetName, commit: targetCommit }, commits, dirty };
}

async function loadExisting(
  registry: ConfigRegistry,
  id: string,
  options: { overwriteCorrupt?: boolean } = {},
): Promise<StoredDeployConfig | undefined> {
  try {
    return await registry.load(id);
  } catch (error) {
    // A future-version file is deliberately read-only. Do not let a crafted
    // v2 IPC payload overwrite it simply because the current runtime cannot
    // parse the newer schema.
    if (error instanceof UserFacingError && error.code === 'config-future-version') throw error;
    // 只有文件不存在才算“尚无已保存配置”；已存在的损坏配置绝不静默当作空配置覆盖。
    if (isMissingFileError(error)) return undefined;
    if (!isCorruptConfigError(error)) throw error;
    if (options.overwriteCorrupt === true) {
      await registry.backupCorruptFile(id);
      return undefined;
    }
    throw new UserFacingError(
      'config-corrupt',
      `${CONFIG_CORRUPT_ERROR_PREFIX}已保存的配置文件「${id}」损坏或无法解析（${errorMessage(error)}）；为保护原文件，已拒绝直接覆盖。确认用当前界面内容覆盖时会先把原文件备份为 .corrupt-<时间戳>.bak。`,
    );
  }
}

function isMissingFileError(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && 'code' in error && (error as { code?: unknown }).code === 'ENOENT');
}

function isCorruptConfigError(error: unknown): boolean {
  if (error instanceof UserFacingError) return error.code === 'config-json' || error.code === 'config-version';
  return error instanceof Error && (error.name === 'ZodError' || Array.isArray((error as { issues?: unknown }).issues));
}

async function recoverSession(sessionId: string, dependencies: IpcDependencies): Promise<{ ok: boolean; message: string }> {
  const session = (await dependencies.recovery.listActive()).find((item) => item.sessionId === sessionId);
  if (!session) return { ok: false, message: '找不到需要恢复的会话' };
  const state = session.state;
  let recoveryPaths: RecoveryPaths;
  try {
    recoveryPaths = validateRecoveryPaths(sessionId, state, dependencies.workDirectory);
  } catch (error) {
    const message = errorMessage(error);
    await dependencies.recovery.update(session, { status: 'failed', error: message });
    return { ok: false, message };
  }
  const resourceLock = (dependencies.resourceLocks || defaultResourceLockService).acquire([
    `project:${recoveryPaths.projectDirectory}`,
  ]);
  try {
    if (state.artifactDirectory && state.artifactBackupDirectory) {
      const restored = await restoreDirectoryFromBackup(recoveryPaths.artifactDirectory!, recoveryPaths.artifactBackupDirectory!);
      if (!restored) throw new UserFacingError('recovery-backup-missing', '产物备份不存在，已保留当前目录，无法完成自动恢复');
    }
    if (state.dependenciesBackupDirectory) {
      const restored = await restoreDirectoryFromBackup(recoveryPaths.nodeModulesDirectory, recoveryPaths.dependenciesBackupDirectory!);
      if (!restored) throw new UserFacingError('recovery-backup-missing', '依赖备份不存在，已保留当前目录，无法完成自动恢复');
    }
    if (await dependencies.git.isRepository(recoveryPaths.projectDirectory)) await dependencies.git.restore({ ...state, projectDirectory: recoveryPaths.projectDirectory });
    await dependencies.recovery.markRecovered(session);
    // Clean up the session directory after successful recovery.
    await removeTree(recoveryPaths.sessionDirectory).catch(() => undefined);
    return { ok: true, message: '本地项目和产物已恢复' };
  } catch (error) {
    const message = errorMessage(error);
    await dependencies.recovery.update(session, { status: 'failed', error: message });
    return { ok: false, message };
  } finally {
    resourceLock.release();
  }
}

/**
 * 用户确认「清除」恢复任务：删除会话目录（构建/产物备份）并移除恢复日志，
 * 本地项目与产物保持当前状态不再自动恢复。即使路径校验失败也要移除日志，
 * 避免横幅永远残留；会话目录只在校验通过（属于本工具管理的会话根）时才删除。
 */
async function discardSession(sessionId: string, dependencies: IpcDependencies): Promise<{ ok: boolean; message: string }> {
  const session = (await dependencies.recovery.listActive()).find((item) => item.sessionId === sessionId);
  if (!session) return { ok: false, message: '找不到需要清除的会话' };
  let message = '已清除该恢复任务，本地状态保持当前样子';
  try {
    const recoveryPaths = validateRecoveryPaths(sessionId, session.state, dependencies.workDirectory);
    await removeTree(recoveryPaths.sessionDirectory).catch(() => undefined);
  } catch (error) {
    message += `；会话目录未清理：${errorMessage(error)}`;
  }
  await dependencies.recovery.remove(session);
  return { ok: true, message };
}

interface RecoveryPaths {
  projectDirectory: string;
  sessionDirectory: string;
  artifactDirectory?: string;
  artifactBackupDirectory?: string;
  dependenciesBackupDirectory?: string;
  nodeModulesDirectory: string;
}

/**
 * Journal files are local state, but they are still input to privileged file
 * operations. Restrict every recorded path to the project or the session
 * roots owned by this application before moving or deleting anything.
 */
export function validateRecoveryPaths(
  sessionId: string,
  state: Pick<GitSessionState, 'projectDirectory' | 'sessionDirectory' | 'artifactDirectory' | 'artifactBackupDirectory' | 'dependenciesBackupDirectory'>,
  workDirectory?: string,
): RecoveryPaths {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/u.test(sessionId)) {
    throw new UserFacingError('recovery-path-invalid', '恢复日志会话标识无效，已拒绝操作');
  }
  if (!state.projectDirectory.trim()) {
    throw new UserFacingError('recovery-path-invalid', '恢复日志缺少项目目录，已拒绝操作');
  }
  const projectDirectory = path.resolve(state.projectDirectory);
  const projectSessionRoot = path.join(path.dirname(projectDirectory), '.fe-deployer-sessions');
  const roots = [workDirectory, projectSessionRoot]
    .filter((root): root is string => Boolean(root))
    .map((root) => path.resolve(root));
  const expectedSessionDirectories = roots.map((root) => path.join(root, sessionId));
  const recordedSessionDirectory = state.sessionDirectory
    ? path.resolve(state.sessionDirectory)
    : expectedSessionDirectories[0];
  if (!recordedSessionDirectory || !expectedSessionDirectories.some((candidate) => samePath(candidate, recordedSessionDirectory))) {
    throw new UserFacingError('recovery-path-invalid', '恢复日志中的会话目录不属于 FE Deployer 管理范围，已拒绝操作');
  }

  const artifactDirectory = state.artifactDirectory ? path.resolve(state.artifactDirectory) : undefined;
  const artifactBackupDirectory = state.artifactBackupDirectory ? path.resolve(state.artifactBackupDirectory) : undefined;
  const dependenciesBackupDirectory = state.dependenciesBackupDirectory ? path.resolve(state.dependenciesBackupDirectory) : undefined;
  if (artifactBackupDirectory && !artifactDirectory) {
    throw new UserFacingError('recovery-path-invalid', '恢复日志缺少产物目录，已拒绝操作');
  }
  if (artifactDirectory && !isStrictlyInside(projectDirectory, artifactDirectory)) {
    throw new UserFacingError('recovery-path-invalid', '恢复日志中的产物目录不在项目目录内，已拒绝操作');
  }
  if (artifactBackupDirectory && !isStrictlyInside(recordedSessionDirectory, artifactBackupDirectory)) {
    throw new UserFacingError('recovery-path-invalid', '恢复日志中的产物备份不在会话目录内，已拒绝操作');
  }
  if (dependenciesBackupDirectory && !isStrictlyInside(recordedSessionDirectory, dependenciesBackupDirectory)) {
    throw new UserFacingError('recovery-path-invalid', '恢复日志中的依赖备份不在会话目录内，已拒绝操作');
  }
  return {
    projectDirectory,
    sessionDirectory: recordedSessionDirectory,
    artifactDirectory,
    artifactBackupDirectory,
    dependenciesBackupDirectory,
    nodeModulesDirectory: path.join(projectDirectory, 'node_modules'),
  };
}

function isStrictlyInside(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return Boolean(relative) && !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`);
}

function samePath(left: string, right: string): boolean {
  return process.platform === 'win32'
    ? left.toLowerCase() === right.toLowerCase()
    : left === right;
}
