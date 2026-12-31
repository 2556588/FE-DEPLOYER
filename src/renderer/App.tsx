import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import QRCode from 'qrcode';
import {
  applyNextjsOutputMode,
  applyProjectTypePreset,
  NEXTJS_OUTPUT_PRESETS,
  PROJECT_TYPE_PRESETS,
  resolveNextjsOutputMode,
} from '../shared/config-schema';
import { DEFAULT_ENVIRONMENT_ID, listMonitorEnvironmentOptions } from '../shared/deploy-environments';
import { CONFIG_CORRUPT_ERROR_PREFIX } from '../shared/errors';
import type {
  ConfigSummary,
  DeployEnvironment,
  DeployPreview,
  DeployProgress,
  DeploymentResult,
  GitRef,
  NextjsOutputMode,
  ProjectInspection,
  ProjectType,
  BranchMonitorStatus,
  BranchMonitorCheckRecord,
  DeployCommit,
  HealthCheckConfig,
  PublicDeployConfig,
  RecoverySession,
  RemoteReleasesResult,
  RuntimeCredentials,
} from '../shared/config-types';
import { BranchPicker } from './components/BranchPicker';
import { HistoryModal, type HistoryDialogState } from './components/HistoryModal';
import { AppSettingsModal } from './components/AppSettingsModal';
import { CommandPalette, type CommandItem } from './components/CommandPalette';
import { BundleModal, type BundleModalTab } from './components/BundleModal';
import { DeployConflictModal } from './components/DeployConflictModal';
import { visibleModules } from './module-registry';
import ProjectsView from './modules/projects';
import VaultView from './modules/vault';
import { useTheme } from './hooks/useTheme';
import type { ThemePreference } from '../shared/module-types';
import type { DevServerInstance } from '../shared/dev-server-types';
import type { PublicProjectRecord } from '../shared/project-types';
import { OverviewView, type OverviewRemoteStates } from './components/OverviewView';
import { dashboardRemoteKeyOf } from '../shared/dashboard-types';
import type { DashboardOverview } from '../shared/dashboard-types';
import type { TaskQueueEntry } from '../shared/task-queue-types';
import type { AppSettings, UpdateStatus } from '../shared/update-types';

export { BranchPicker } from './components/BranchPicker';

type Notice = { kind: 'success' | 'error' | 'warning' | 'info'; text: string };
const MONITOR_OUTCOME_LABEL: Record<BranchMonitorCheckRecord['outcome'], string> = {
  baseline: '建立基线',
  unchanged: '无更新',
  updateAvailable: '发现更新',
  publishSuccess: '发布成功',
  publishFailed: '发布失败',
  checkFailed: '检查失败',
  skippedBusy: '跳过检查',
  invalidTarget: '目标无效',
  windowDeferred: '等待发布窗口',
};
const TASK_STATUS_LABEL: Record<TaskQueueEntry['status'], string> = {
  running: '运行中',
  success: '成功',
  failed: '失败',
  cancelled: '已取消',
  uncertain: '结果未知',
};
/** 任务面板时间列：只展示本机时分秒，日期信息交给 tooltip/说明文案。 */
const formatTaskTime = (iso: string): string => {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleTimeString('zh-CN', { hour12: false });
};
type NameDialogState = { mode: 'create' | 'duplicate'; value: string };
type JsonImportDialogState = { value: string };
type DeployConfirmDialogState = { value: string };
type ApkQrDialogState = { url: string; dataUrl: string };
type LastDeployState = DeploymentResult & { configId: string };
type PreviewDialogState = {
  loading: boolean;
  error?: string;
  current?: DeployPreview['current'];
  target?: DeployPreview['target'];
  commits?: DeployPreview['commits'];
  dirty?: boolean;
};
type RollbackDialogState = {
  loading: boolean;
  rollingReleaseId?: string;
  pendingReleaseId?: string;
  error?: string;
  result?: RemoteReleasesResult;
  /** 版本对比：某保留版本与当前线上版本之间的提交列表（本地 git log）。 */
  versionDiff?: { releaseId: string; loading: boolean; commits?: DeployCommit[]; error?: string };
};
type ConfirmDialogState =
  | { mode: 'discard' }
  | { mode: 'switch'; nextId: string }
  | { mode: 'overwrite-corrupt' }
  | { mode: 'delete'; configId: string; displayName: string }
  | { mode: 'discard-recovery'; sessionId: string; branchLabel: string };

const emptyInspection: ProjectInspection = {
  exists: false,
  isDirectory: false,
  packageJsonExists: false,
  isGitRepository: false,
  availableBuildScripts: [],
  detectedArtifactDirectories: [],
  dirty: false,
  warnings: [],
};

function getArtifactHint(project: PublicDeployConfig['project']): string {
  if (project.type === 'nextjs') {
    return resolveNextjsOutputMode(project) === 'staticExport'
      ? "Next.js 静态导出目录，默认 out；要求 next.config 设置 output: 'export'"
      : 'Next.js 构建输出目录，默认 .next；发布时自动组装 standalone + .next/static + public';
  }
  if (project.type === 'reactNative') return 'Gradle APK 输出目录，默认 android/app/build/outputs/apk/release';
  return '相对于项目目录，默认 build';
}

function getRequiredFilesHint(project: PublicDeployConfig['project']): string {
  if (project.type === 'nextjs') {
    return resolveNextjsOutputMode(project) === 'staticExport'
      ? '多个文件用英文逗号分隔，用于构建完成校验'
      : '逗号分隔，第一个文件会在远端解压后校验；standalone 模板为 server.js';
  }
  if (project.type === 'reactNative') return 'APK 文件名，默认 app-release.apk；发布后可通过远程目录地址提供下载';
  return '多个文件用英文逗号分隔，用于构建完成校验';
}

export function App(): JSX.Element {
  const [summaries, setSummaries] = useState<ConfigSummary[]>([]);
  const [config, setConfig] = useState<PublicDeployConfig | undefined>();
  const [selectedId, setSelectedId] = useState('');
  const [credentials, setCredentials] = useState<RuntimeCredentials>({});
  const [inspection, setInspection] = useState<ProjectInspection>(emptyInspection);
  const [refs, setRefs] = useState<GitRef[]>([]);
  const [recoverySessions, setRecoverySessions] = useState<RecoverySession[]>([]);
  const [logs, setLogs] = useState<string[]>([]);
  const [progress, setProgress] = useState<DeployProgress | undefined>();
  const [busy, setBusy] = useState(false);
  const [deploying, setDeploying] = useState(false);
  const [notice, setNotice] = useState<Notice | undefined>();
  const [trustUnknownHost, setTrustUnknownHost] = useState(false);
  const [pendingFingerprint, setPendingFingerprint] = useState('');
  const [nameDialog, setNameDialog] = useState<NameDialogState | undefined>();
  const [jsonImportDialog, setJsonImportDialog] = useState<JsonImportDialogState | undefined>();
  const [deployConfirmDialog, setDeployConfirmDialog] = useState<DeployConfirmDialogState | undefined>();
  const [apkQrDialog, setApkQrDialog] = useState<ApkQrDialogState | undefined>();
  const [lastDeploy, setLastDeploy] = useState<LastDeployState | undefined>();
  const [previewDialog, setPreviewDialog] = useState<PreviewDialogState | undefined>();
  const [rollbackDialog, setRollbackDialog] = useState<RollbackDialogState | undefined>();
  const [historyDialog, setHistoryDialog] = useState<HistoryDialogState | undefined>();
  const [appSettings, setAppSettings] = useState<AppSettings | undefined>();
  const [updateStatus, setUpdateStatus] = useState<UpdateStatus | undefined>();
  /** 视图切换：workspace = 当前配置工作台；overview = 多配置发布总览。 */
  const [view, setView] = useState<'workspace' | 'overview' | 'projects' | 'vault'>('workspace');
  const [dashboardOverview, setDashboardOverview] = useState<DashboardOverview | undefined>();
  const [dashboardLoading, setDashboardLoading] = useState(false);
  const [dashboardRefreshing, setDashboardRefreshing] = useState(false);
  const [dashboardRemoteStates, setDashboardRemoteStates] = useState<OverviewRemoteStates>({});
  // 全局任务面板：手动/监听发布的运行与最近结果；onUpdated 推送全量列表。
  const [taskQueueEntries, setTaskQueueEntries] = useState<TaskQueueEntry[]>([]);
  const [taskQueueOpen, setTaskQueueOpen] = useState(false);
  // 总览视图实时刷新：监听/发布事件防抖后静默重载本地聚合；viewRef 供事件回调读取最新视图。
  const viewRef = useRef<'workspace' | 'overview' | 'projects' | 'vault'>('workspace');
  const dashboardReloadTimer = useRef<number | undefined>(undefined);
  const [branchUpdates, setBranchUpdates] = useState<BranchMonitorStatus[]>([]);
  const branchUpdatesRef = useRef<BranchMonitorStatus[]>([]);
  const branchUpdate = branchUpdates[0];
  const [branchUpdateNotes, setBranchUpdateNotes] = useState('');
  const [branchUpdateConfirmation, setBranchUpdateConfirmation] = useState('');
  const [monitorHistory, setMonitorHistory] = useState<BranchMonitorCheckRecord[]>([]);
  const [monitorChecking, setMonitorChecking] = useState(false);
  const [appSettingsOpen, setAppSettingsOpen] = useState(false);
  // 工作台壳层：命令面板 / 脱敏导出导入弹窗 / 发布冲突弹窗 / 项目中心数据
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [bundleModal, setBundleModal] = useState<{ open: boolean; tab: BundleModalTab }>({ open: false, tab: 'export' });
  const [deployConflicts, setDeployConflicts] = useState<DevServerInstance[] | undefined>();
  const [workbenchProjects, setWorkbenchProjects] = useState<PublicProjectRecord[]>([]);
  const [dismissedUpdate, setDismissedUpdate] = useState('');
  const [releaseNotes, setReleaseNotes] = useState('');
  const [skipBuild, setSkipBuild] = useState(false);
  const [confirmDialog, setConfirmDialog] = useState<ConfirmDialogState | undefined>();
  const [showPassword, setShowPassword] = useState(false);
  const [configMenuOpen, setConfigMenuOpen] = useState(false);
  const [isDirty, setIsDirty] = useState(false);
  /** 当前选中的发布环境 id（单配置多环境）；'default' 表示顶层共享配置。 */
  const [activeEnvironmentId, setActiveEnvironmentId] = useState(DEFAULT_ENVIRONMENT_ID);
  /** 发布环境多选器：本次发布要依次发布的环境 id 列表（'default' 表示默认环境）。 */
  const [deployEnvSelection, setDeployEnvSelection] = useState<string[]>([DEFAULT_ENVIRONMENT_ID]);
  const [deployEnvPickerOpen, setDeployEnvPickerOpen] = useState(false);
  /** 说明来源：默认与「默认环境」一致（可二次修改，仅本次发布生效）；'' = 各环境各自说明。 */
  const [notesSourceId, setNotesSourceId] = useState(DEFAULT_ENVIRONMENT_ID);
  const [syncedNotes, setSyncedNotes] = useState('');
  const loadRequestRef = useRef(0);
  const logWindowRef = useRef<HTMLDivElement>(null);
  const logStickBottomRef = useRef(true);

  const getStageForPhase = (phase: DeployProgress['phase']): number => {
    const buildPhases: DeployProgress['phase'][] = ['validating', 'recording-state', 'fetching', 'switching-branch', 'backing-up-artifact', 'installing', 'building', 'packaging', 'restoring-local'];
    const uploadPhases: DeployProgress['phase'][] = ['connecting', 'uploading'];
    const deployPhases: DeployProgress['phase'][] = ['deploying'];
    const checkPhases: DeployProgress['phase'][] = ['health-checking', 'rolling-back', 'completed', 'failed', 'cancelled'];
    if (buildPhases.includes(phase)) return 1;
    if (uploadPhases.includes(phase)) return 2;
    if (deployPhases.includes(phase)) return 3;
    if (checkPhases.includes(phase)) return 4;
    return 0;
  };

  const getStageStatus = (stage: number, currentPhase: DeployProgress['phase'] | undefined): 'pending' | 'active' | 'completed' | 'failed' => {
    if (!currentPhase) return 'pending';
    const currentStage = getStageForPhase(currentPhase);
    if (currentPhase === 'failed' || currentPhase === 'cancelled') return stage === currentStage ? 'failed' : stage < currentStage ? 'completed' : 'pending';
    if (currentPhase === 'completed') return 'completed';
    if (stage < currentStage) return 'completed';
    if (stage === currentStage) return 'active';
    return 'pending';
  };

  const refreshSummaries = useCallback(async (): Promise<ConfigSummary[]> => {
    const result = await window.feDeployer.config.list();
    setSummaries(result);
    return result;
  }, []);

  const loadConfig = useCallback(async (id: string, clearDirty = false): Promise<void> => {
    if (!id) return;
    const requestId = ++loadRequestRef.current;
    const loaded = await window.feDeployer.config.load(id);
    if (requestId !== loadRequestRef.current) return;
    setConfig(loaded);
    setSelectedId(id);
    setCredentials({});
    setPendingFingerprint('');
    setTrustUnknownHost(false);
    setRefs([]);
    setInspection(emptyInspection);
    setLogs([]);
    setNotice(undefined);
    // 发布说明按配置（及环境）记忆在 localStorage，下次发布自动带出、可修改。
    // 说明来源默认选「默认环境」，输入框载入其已保存说明供二次修改。
    try { setReleaseNotes(localStorage.getItem(environmentNotesKey(id, DEFAULT_ENVIRONMENT_ID)) || ''); } catch { setReleaseNotes(''); }
    setNotesSourceId(DEFAULT_ENVIRONMENT_ID);
    try { setSyncedNotes(localStorage.getItem(environmentNotesKey(id, DEFAULT_ENVIRONMENT_ID)) || ''); } catch { setSyncedNotes(''); }
    if (clearDirty) setIsDirty(false);
    if (loaded.project.directory) {
      void inspectProject(loaded.project.directory, (next) => {
        if (requestId === loadRequestRef.current) setInspection(next);
      }, (next) => {
        if (requestId === loadRequestRef.current) setNotice(next);
      });
    }
  }, []);

  useEffect(() => {
    let disposed = false;
    void (async () => {
      try {
        // 0 配置是合法状态（工作台空态引导新建/导入），不再自动创建第一个配置。
        const result = await refreshSummaries();
        if (result.length && !disposed) {
          const first = result[0];
          if (first) await loadConfig(first.id, true);
        }
        const recoveries = await window.feDeployer.recovery.list();
        if (!disposed) setRecoverySessions(recoveries);
      } catch (error) {
        if (!disposed) setNotice({ kind: 'error', text: getErrorMessage(error) });
      }
    })();
    return () => { disposed = true; };
  }, [loadConfig, refreshSummaries]);

  useEffect(() => window.feDeployer.deploy.onProgress((next) => {
    setProgress(next);
    setLogs((previous) => [...previous, `[${next.phase}] ${next.message}`].slice(-300));
  }), []);

  useEffect(() => window.feDeployer.dashboard.onRemoteProgress((result) => {
    setDashboardRemoteStates((previous) => ({ ...previous, [dashboardRemoteKeyOf(result)]: result }));
  }), []);

  useEffect(() => {
    void window.feDeployer.taskQueue.list().then((entries) => setTaskQueueEntries(entries)).catch(() => undefined);
    return window.feDeployer.taskQueue.onUpdated((entries) => setTaskQueueEntries(entries));
  }, []);

  useEffect(() => {
    viewRef.current = view;
  }, [view]);

  useEffect(() => {
    branchUpdatesRef.current = branchUpdates;
  }, [branchUpdates]);

  /** 总览后台静默刷新：只重载本地聚合（配置/监听/历史），保留已读取的远程版本行。 */
  const reloadDashboardOverview = async (): Promise<void> => {
    try {
      setDashboardOverview(await window.feDeployer.dashboard.overview());
    } catch { /* 后台刷新失败不打扰当前视图，用户可手动刷新重试 */ }
  };

  /** 监听/发布事件到达时防抖 2 秒刷新总览；离开总览视图后到期的定时器直接跳过。 */
  const scheduleDashboardReload = (): void => {
    if (dashboardReloadTimer.current !== undefined) window.clearTimeout(dashboardReloadTimer.current);
    dashboardReloadTimer.current = window.setTimeout(() => {
      dashboardReloadTimer.current = undefined;
      if (viewRef.current !== 'overview') return;
      void reloadDashboardOverview();
    }, 2000);
  };

  useEffect(() => () => {
    if (dashboardReloadTimer.current !== undefined) window.clearTimeout(dashboardReloadTimer.current);
  }, []);

  useEffect(() => {
    let disposed = false;
    const receive = (status: BranchMonitorStatus): void => {
      if (status.phase === 'updateAvailable' || status.phase === 'error') {
        setBranchUpdates((previous) => previous.some((item) => item.configId === status.configId)
          ? previous.map((item) => item.configId === status.configId ? status : item)
          : [...previous, status]);
        scheduleDashboardReload();
      }
    };
    const unsubscribe = window.feDeployer.branchMonitor.onUpdate(receive);
    void window.feDeployer.branchMonitor.getStatus().then((statuses) => {
      if (!disposed) statuses.forEach(receive);
    }).catch(() => undefined);
    return () => { disposed = true; unsubscribe(); };
  }, []);

  // 点击监听相关系统通知：聚焦后定位对应配置的更新弹窗；当前编辑有未保存修改时不切换配置。
  useEffect(() => {
    const unsubscribe = window.feDeployer.branchMonitor.onNavigate(({ configId, pendingCommit }) => {
      void (async () => {
        let status = branchUpdatesRef.current.find((item) => item.configId === configId && (!pendingCommit || item.pendingCommit === pendingCommit))
          || branchUpdatesRef.current.find((item) => item.configId === configId);
        if (!status) {
          try {
            const statuses = await window.feDeployer.branchMonitor.getStatus();
            status = statuses.find((item) => item.configId === configId && (!pendingCommit || item.pendingCommit === pendingCommit))
              || statuses.find((item) => item.configId === configId);
          } catch {
            return;
          }
        }
        if (!status) return;
        const target = status;
        setBranchUpdates((previous) => [target, ...previous.filter((item) => item.configId !== target.configId)]);
        if (selectedId === configId) return;
        if (isDirty) {
          setNotice({ kind: 'info', text: `已打开配置「${target.configName}」的更新弹窗；当前配置有未保存修改，未切换配置以免丢失编辑。` });
          return;
        }
        if (busy) return;
        try {
          await loadConfig(configId, true);
        } catch (error) {
          setNotice({ kind: 'error', text: getErrorMessage(error) });
        }
      })();
    });
    return unsubscribe;
  }, [selectedId, isDirty, busy, loadConfig]);

  useEffect(() => {
    if (!branchUpdate) return;
    setBranchUpdateNotes(branchUpdate.commits.map(({ sha, subject }) => `${sha.slice(0, 7)} ${subject}`).join('\n'));
    setBranchUpdateConfirmation('');
  }, [branchUpdate?.configId, branchUpdate?.pendingCommit]);

  useEffect(() => {
    let disposed = false;
    const refresh = async (): Promise<void> => {
      try {
        const records = await window.feDeployer.branchMonitor.getHistory(selectedId);
        if (!disposed) setMonitorHistory(records);
      } catch { /* 历史读取失败不影响配置编辑和发布 */ }
    };
    setMonitorHistory([]);
    if (selectedId) void refresh();
    const unsubscribe = window.feDeployer.branchMonitor.onCheck((record) => {
      // 检查/自动发布都会改变总览数据（监听状态、最近发布记录），防抖刷新。
      scheduleDashboardReload();
      if (record.configId === selectedId) void refresh();
      if (record.outcome === 'publishSuccess') {
        setBranchUpdates((previous) => previous.filter((item) => item.configId !== record.configId));
      } else if (record.outcome === 'updateAvailable') {
        // 已有待发布提交时主进程不会重复推送 onUpdate：由检查记录主动同步一次状态，补齐弹窗/入口。
        void (async () => {
          try {
            const statuses = await window.feDeployer.branchMonitor.getStatus();
            const status = statuses.find((item) => item.configId === record.configId);
            if (!status) return;
            setBranchUpdates((previous) => previous.some((item) => item.configId === status.configId)
              ? previous.map((item) => item.configId === status.configId ? status : item)
              : [...previous, status]);
          } catch { /* 读取待发布状态失败不影响检查结果提示 */ }
        })();
      }
    });
    return () => { disposed = true; unsubscribe(); };
  }, [selectedId]);

  const clearBranchUpdate = (configId: string): void => setBranchUpdates((previous) => previous.filter((item) => item.configId !== configId));

  const resolveBranchUpdate = async (action: 'publish' | 'later' | 'disable'): Promise<void> => {
    if (!branchUpdate) return;
    const { configId } = branchUpdate;
    try {
      await window.feDeployer.branchMonitor.resolve(configId, action, branchUpdateNotes, branchUpdateConfirmation);
      clearBranchUpdate(configId);
      scheduleDashboardReload();
      if (action === 'disable' && selectedId === configId) await loadConfig(configId, true);
    } catch (error) {
      setNotice({ kind: 'error', text: getErrorMessage(error) });
    }
  };

  const checkMonitorNow = async (): Promise<void> => {
    if (!config || monitorChecking) return;
    setMonitorChecking(true);
    setNotice({ kind: 'info', text: '正在检查远端分支，请稍候…' });
    try {
      const result = await window.feDeployer.branchMonitor.checkNow(config.id);
      setMonitorHistory(await window.feDeployer.branchMonitor.getHistory(config.id));
      if (!result) {
        setNotice({ kind: 'warning', text: '检查未启动：请确认已保存配置并开启远端更新监听。' });
        return;
      }
      if (result.outcome === 'updateAvailable') {
        try {
          // 手动检查发现待发布更新时，将当前配置的更新弹窗置顶显示（包括此前点过“稍后”的同一提交）。
          const statuses = await window.feDeployer.branchMonitor.getStatus();
          const status = statuses.find((item) => item.configId === config.id);
          if (status) {
            setBranchUpdates((previous) => [status, ...previous.filter((item) => item.configId !== status.configId)]);
          }
        } catch { /* 读取待发布状态失败不影响检查结果提示 */ }
      }
      const defaultText: Record<BranchMonitorCheckRecord['outcome'], string> = {
        baseline: '首次检查已建立基线。',
        unchanged: '检查完成，远端没有更新。',
        updateAvailable: '已发现远端更新。',
        publishSuccess: '自动发布已完成。',
        publishFailed: '自动发布失败。',
        checkFailed: '远端检查失败。',
        skippedBusy: '项目正在发布，本次检查已跳过。',
        invalidTarget: '监听目标无效，无法检查。',
        windowDeferred: '存在待发布提交，等待发布窗口自动发布。',
      };
      const detail = result.message || defaultText[result.outcome];
      const commitCount = result.commitCount !== undefined ? `（${result.commitCount} 条新提交）` : '';
      const kind: Notice['kind'] = result.outcome === 'checkFailed' || result.outcome === 'publishFailed' || result.outcome === 'invalidTarget'
        ? 'error'
        : result.outcome === 'skippedBusy'
          ? 'warning'
          : result.outcome === 'windowDeferred' ? 'info' : 'success';
      setNotice({ kind, text: `${detail}${result.outcome === 'updateAvailable' ? commitCount : ''}` });
    } catch (error) {
      setNotice({ kind: 'error', text: getErrorMessage(error) });
    } finally {
      setMonitorChecking(false);
    }
  };

  // 应用自身设置与更新状态：状态变化由主进程主动推送。
  useEffect(() => {
    let disposed = false;
    void (async () => {
      try {
        const [settings, status] = await Promise.all([
          window.feDeployer.appSettings.get(),
          window.feDeployer.update.getStatus(),
        ]);
        if (!disposed) {
          setAppSettings(settings);
          setUpdateStatus(status);
        }
      } catch {
        // 设置读取失败不影响发布功能。
      }
    })();
    const unsubscribe = window.feDeployer.update.onStatus((status) => setUpdateStatus(status));
    return () => { disposed = true; unsubscribe(); };
  }, []);

  // 工作台壳层：主题 Token 写入 documentElement；Ctrl+K 与全局快捷键唤起命令面板。
  useTheme(appSettings?.theme);
  useEffect(() => {
    let disposed = false;
    void window.feDeployer.projects.list().then((records) => { if (!disposed) setWorkbenchProjects(records); }).catch(() => undefined);
    return () => { disposed = true; };
  }, []);
  useEffect(() => {
    const onKeyDown = (event: globalThis.KeyboardEvent): void => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setPaletteOpen((open) => !open);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    const unsubscribe = window.feDeployer.workbench.onOpenPalette(() => setPaletteOpen(true));
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      unsubscribe();
    };
  }, []);

  useEffect(() => {
    if (!logs.length) {
      logStickBottomRef.current = true;
      return;
    }
    const element = logWindowRef.current;
    if (element && logStickBottomRef.current) element.scrollTop = element.scrollHeight;
  }, [logs]);

  useEffect(() => {
    const handleBeforeUnload = (event: BeforeUnloadEvent): void => {
      if (isDirty) {
        event.preventDefault();
        event.returnValue = '';
      }
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => window.removeEventListener('beforeunload', handleBeforeUnload);
  }, [isDirty]);

  const branchRefs = useMemo(() => refs.filter((item) => item.type === 'localBranch' || item.type === 'remoteBranch'), [refs]);

  const updateConfig = useCallback((updater: (previous: PublicDeployConfig) => PublicDeployConfig): void => {
    setConfig((previous) => previous ? updater(previous) : previous);
    setIsDirty(true);
  }, []);

  // ---- 单配置多环境：环境解析（在回调与渲染前声明，供下方闭包引用） ----
  const environments = config?.environments ?? [];
  const activeEnvironment = environments.find((item) => item.id === activeEnvironmentId);
  /** 选中环境的生效 source：有覆盖项时合并，否则沿用共享配置。 */
  const effectiveSource: PublicDeployConfig['source'] | undefined = config
    ? (activeEnvironment?.sourceOverrides ? { ...config.source, ...activeEnvironment.sourceOverrides } : config.source)
    : undefined;
  /** 选中环境的生效 deployment：有覆盖项时合并，否则沿用共享配置。 */
  const effectiveDeployment: PublicDeployConfig['deployment'] | undefined = config
    ? (activeEnvironment?.deploymentOverrides ? { ...config.deployment, ...activeEnvironment.deploymentOverrides } : config.deployment)
    : undefined;
  /** 选中环境的生效 server：环境选中时用环境的 server，否则用顶层共享 server。 */
  const effectiveServer: PublicDeployConfig['server'] | undefined = activeEnvironment ? activeEnvironment.server : config?.server;

  /** 切换发布环境：清空本任务凭据与指纹状态，并按环境加载记忆的发布说明。 */
  const switchEnvironment = (environmentId: string): void => {
    if (!config || environmentId === activeEnvironmentId) return;
    setActiveEnvironmentId(environmentId);
    setCredentials({});
    setPendingFingerprint('');
    setTrustUnknownHost(false);
    // 说明来源保持不变（默认「默认环境」，与编辑环境解耦）；仅刷新当前编辑环境各自说明。
    try { setReleaseNotes(localStorage.getItem(environmentNotesKey(config.id, environmentId)) || ''); } catch { setReleaseNotes(''); }
  };

  // ---- 发布环境多选：可勾选默认环境与附加环境的任意组合，按顺序串行发布 ----
  const deployEnvironmentOptions = useMemo(() => [
    { id: DEFAULT_ENVIRONMENT_ID, name: '默认环境' },
    ...environments.map((item) => ({ id: item.id, name: item.name })),
  ], [environments]);
  /** 过滤掉已被删除的环境；全部失效时回退到默认环境，保证至少发布一个目标。 */
  const deployTargetIds = useMemo(() => {
    const valid = deployEnvSelection.filter((id) => deployEnvironmentOptions.some((item) => item.id === id));
    return valid.length ? valid : [DEFAULT_ENVIRONMENT_ID];
  }, [deployEnvSelection, deployEnvironmentOptions]);
  const deployTargetLabel = useMemo(() => {
    if (deployEnvironmentOptions.length > 1 && deployTargetIds.length === deployEnvironmentOptions.length) return `全部环境（${deployTargetIds.length}）`;
    return deployTargetIds.map((id) => deployEnvironmentOptions.find((item) => item.id === id)?.name || id).join('、');
  }, [deployTargetIds, deployEnvironmentOptions]);
  /** 本次目标环境的确认要求与目标服务器：任一目标环境开启 requireDeployConfirm 即需整体确认。 */
  const deployConfirmTargets = useMemo(() => {
    if (!config) return [];
    return deployTargetIds.map((id) => {
      const environment = id === DEFAULT_ENVIRONMENT_ID ? undefined : config.environments?.find((item) => item.id === id);
      const deployment = environment?.deploymentOverrides
        ? { ...config.deployment, ...environment.deploymentOverrides }
        : config.deployment;
      return {
        id,
        name: deployEnvironmentOptions.find((item) => item.id === id)?.name || id,
        server: environment?.server ?? config.server,
        requiresConfirm: Boolean(deployment.requireDeployConfirm),
      };
    });
  }, [config, deployTargetIds, deployEnvironmentOptions]);
  const deployConfirmRequired = deployConfirmTargets.some((item) => item.requiresConfirm);
  const deployConfirmEnvironmentNames = deployConfirmTargets.filter((item) => item.requiresConfirm).map((item) => item.name);

  /** 勾选/取消一个发布环境；至少保留一个目标，最后一个不允许取消。 */
  const toggleDeployEnvironment = (environmentId: string): void => {
    setDeployEnvSelection((previous) => {
      if (!previous.includes(environmentId)) {
        const order = deployEnvironmentOptions.map((item) => item.id);
        return order.filter((id) => previous.includes(id) || id === environmentId);
      }
      if (previous.length <= 1) return previous;
      const order = deployEnvironmentOptions.map((item) => item.id);
      return order.filter((id) => previous.includes(id) && id !== environmentId);
    });
  };

  // ---- 远端更新监听：可选发布目标环境（默认环境 + 未覆盖成不同分支的附加环境） ----
  const monitorEnvironmentOptions = useMemo(() => (config ? listMonitorEnvironmentOptions(config) : []), [config]);
  const monitorSelectedEnvironmentIds = useMemo(() => {
    const raw = config?.branchMonitor.environmentIds;
    return raw && raw.length ? raw : [DEFAULT_ENVIRONMENT_ID];
  }, [config]);
  const monitorConfirmEnvironments = useMemo(
    () => monitorEnvironmentOptions.filter((item) => monitorSelectedEnvironmentIds.includes(item.id) && item.monitorable && item.requiresDeployConfirm),
    [monitorEnvironmentOptions, monitorSelectedEnvironmentIds],
  );

  /** 勾选/取消一个监听发布目标环境；至少保留一个，不可监听的环境不能被勾选。 */
  const toggleMonitorEnvironment = (environmentId: string): void => {
    if (!config) return;
    updateConfig((previous) => {
      const current = previous.branchMonitor.environmentIds?.length
        ? [...previous.branchMonitor.environmentIds]
        : [DEFAULT_ENVIRONMENT_ID];
      if (current.includes(environmentId)) {
        const next = current.filter((id) => id !== environmentId);
        if (!next.length) {
          const options = listMonitorEnvironmentOptions(previous);
          const removedOption = options.find((item) => item.id === environmentId);
          const defaultOption = options.find((item) => item.id === DEFAULT_ENVIRONMENT_ID);
          // 最后一个有效勾选不可取消；若最后一个勾选本身已不可监听，则回退为默认环境以便修正。
          if (removedOption && !removedOption.monitorable && environmentId !== DEFAULT_ENVIRONMENT_ID && defaultOption?.monitorable) {
            next.push(DEFAULT_ENVIRONMENT_ID);
          } else {
            return previous;
          }
        }
        return { ...previous, branchMonitor: { ...previous.branchMonitor, environmentIds: next } };
      }
      const option = listMonitorEnvironmentOptions(previous).find((item) => item.id === environmentId);
      if (!option?.monitorable) return previous;
      const wanted = new Set([...current, environmentId]);
      const ordered = listMonitorEnvironmentOptions(previous).map((item) => item.id).filter((id) => wanted.has(id));
      return { ...previous, branchMonitor: { ...previous.branchMonitor, environmentIds: ordered } };
    });
  };

  /** 某个环境的发布说明：当前编辑环境用输入框实时内容，其余环境读按环境记忆的 localStorage。 */
  const releaseNotesFor = (environmentId: string): string => {
    if (environmentId === activeEnvironmentId) return releaseNotes.trim();
    if (!config) return '';
    try { return (localStorage.getItem(environmentNotesKey(config.id, environmentId)) || '').trim(); } catch { return ''; }
  };

  /** 选定说明来源：载入来源环境已保存的说明供二次修改；清空来源恢复“各环境各自说明”。 */
  const chooseNotesSource = (environmentId: string): void => {
    setNotesSourceId(environmentId);
    setSyncedNotes(environmentId ? releaseNotesFor(environmentId) : '');
  };

  /** 添加环境：复制当前环境的服务器配置作为起点，字段（含保存的加密凭据）独立维护。 */
  const addEnvironment = (): void => {
    if (!config) return;
    const id = `env-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    updateConfig((previous) => ({
      ...previous,
      environments: [
        ...(previous.environments ?? []),
        {
          id,
          name: `环境${(previous.environments?.length ?? 0) + 1}`,
          server: JSON.parse(JSON.stringify(activeEnvironment?.server ?? previous.server)) as PublicDeployConfig['server'],
        },
      ],
    }));
    setActiveEnvironmentId(id);
    setCredentials({});
    setNotice({ kind: 'info', text: '已添加环境（复制当前环境的服务器配置）；请修改名称、服务器和远程发布目录，然后保存配置。' });
  };

  const removeEnvironment = (): void => {
    if (!activeEnvironment) return;
    const name = activeEnvironment.name;
    updateConfig((previous) => ({ ...previous, environments: (previous.environments ?? []).filter((item) => item.id !== activeEnvironment.id) }));
    setActiveEnvironmentId(DEFAULT_ENVIRONMENT_ID);
    setCredentials({});
    setNotice({ kind: 'info', text: `已移除环境「${name}」；点击“保存配置”后生效。` });
  };

  const renameEnvironment = (name: string): void => {
    if (!activeEnvironment) return;
    updateConfig((previous) => ({
      ...previous,
      environments: (previous.environments ?? []).map((item) => item.id === activeEnvironment.id ? { ...item, name: name.trim() || item.name } : item),
    }));
  };

  /** server 字段写入当前选中环境：默认环境写顶层 server，附加环境写 environments[i].server。 */
  const updateActiveServer = (updater: (server: PublicDeployConfig['server']) => PublicDeployConfig['server']): void => {
    updateConfig((previous) => {
      if (!activeEnvironment) return { ...previous, server: updater(previous.server) };
      return {
        ...previous,
        environments: (previous.environments ?? []).map((item) => item.id === activeEnvironment.id ? { ...item, server: updater(item.server) } : item),
      };
    });
  };

  /** 环境的分支/引用覆盖项写入（仅在附加环境选中时使用）。 */
  const updateSourceOverrides = (updater: (overrides: NonNullable<DeployEnvironment['sourceOverrides']>) => NonNullable<DeployEnvironment['sourceOverrides']>): void => {
    if (!activeEnvironment) return;
    updateConfig((previous) => ({
      ...previous,
      environments: (previous.environments ?? []).map((item) => item.id === activeEnvironment.id ? { ...item, sourceOverrides: updater(item.sourceOverrides ?? {}) } : item),
    }));
  };

  /** 环境的部署选项覆盖项写入（仅在附加环境选中时使用）。 */
  const updateDeploymentOverrides = (updater: (overrides: NonNullable<DeployEnvironment['deploymentOverrides']>) => NonNullable<DeployEnvironment['deploymentOverrides']>): void => {
    if (!activeEnvironment) return;
    updateConfig((previous) => ({
      ...previous,
      environments: (previous.environments ?? []).map((item) => item.id === activeEnvironment.id ? { ...item, deploymentOverrides: updater(item.deploymentOverrides ?? {}) } : item),
    }));
  };

  /** 健康检查局部更新：环境覆盖开启时写入 overrides，否则写共享 deployment。 */
  const updateHealthCheck = (patch: Partial<HealthCheckConfig>): void => {
    if (deployOverrideActive) {
      updateDeploymentOverrides((overrides) => ({ ...overrides, healthCheck: { ...(overrides.healthCheck ?? config!.deployment.healthCheck), ...patch } }));
    } else {
      updateConfig((previous) => ({ ...previous, deployment: { ...previous.deployment, healthCheck: { ...previous.deployment.healthCheck, ...patch } } }));
    }
  };

  /** 自动发布窗口（本机时间）：任一字段为空即视为未配置窗口。 */
  const updatePublishWindow = (field: 'start' | 'end', value: string): void => {
    updateConfig((previous) => {
      const next = { ...(previous.branchMonitor.publishWindow ?? { start: '', end: '' }), [field]: value };
      const publishWindow = next.start && next.end ? { start: next.start, end: next.end } : undefined;
      return { ...previous, branchMonitor: { ...previous.branchMonitor, publishWindow } };
    });
  };

  /** 提交说明前缀过滤（触发门槛，可选）：逗号/中文逗号分隔，全部为空即视为未配置。 */
  const updateSubjectPrefixes = (value: string): void => {
    const prefixes = value.split(/[,，]/u).map((item) => item.trim()).filter(Boolean);
    updateConfig((previous) => ({ ...previous, branchMonitor: { ...previous.branchMonitor, subjectPrefixes: prefixes.length ? prefixes : undefined } }));
  };

  /** 环境覆盖分支开关：开启时以共享分支配置为起点，关闭时清空覆盖项（沿用共享配置）。 */
  const toggleSourceOverride = (checked: boolean): void => {
    if (!activeEnvironment || !config) return;
    updateConfig((previous) => ({
      ...previous,
      environments: (previous.environments ?? []).map((item) => item.id === activeEnvironment.id
        ? { ...item, sourceOverrides: checked ? { refType: previous.source.refType, defaultRef: previous.source.defaultRef } : undefined }
        : item),
    }));
  };

  /** 环境覆盖部署选项开关：开启时以共享部署配置为起点。 */
  const toggleDeploymentOverride = (checked: boolean): void => {
    if (!activeEnvironment || !config) return;
    updateConfig((previous) => ({
      ...previous,
      environments: (previous.environments ?? []).map((item) => item.id === activeEnvironment.id
        ? { ...item, deploymentOverrides: checked ? { keepReleases: previous.deployment.keepReleases } : undefined }
        : item),
    }));
  };

  const chooseProjectDirectory = async (): Promise<void> => {
    const directory = await window.feDeployer.dialog.chooseDirectory(config?.project.directory);
    if (!directory || !config) return;
    updateConfig((previous) => ({ ...previous, project: { ...previous.project, directory } }));
    await inspectProject(directory, setInspection, setNotice);
  };

  const applyTypePreset = (type: ProjectType): void => {
    // 检测到 next.config 使用 output: 'export' 时，切换到 Next.js 类型直接带入静态导出模式。
    const suggestedMode = type === 'nextjs' ? inspection.suggestedNextOutputMode : undefined;
    updateConfig((previous) => {
      let project = applyProjectTypePreset(previous.project, type);
      if (suggestedMode) project = applyNextjsOutputMode(project, suggestedMode);
      return { ...previous, project };
    });
    const modeSuffix = suggestedMode ? `（${NEXTJS_OUTPUT_PRESETS[suggestedMode].label}）` : '';
    setNotice({ kind: 'info', text: `已应用「${PROJECT_TYPE_PRESETS[type].label}${modeSuffix}」模板：构建命令、产物目录和必需文件已更新，保存前请确认。` });
  };

  const applyOutputMode = (mode: NextjsOutputMode): void => {
    updateConfig((previous) => ({ ...previous, project: applyNextjsOutputMode(previous.project, mode) }));
    setNotice({ kind: 'info', text: `已切换为「${NEXTJS_OUTPUT_PRESETS[mode].label}」：产物目录和必需文件已更新，保存前请确认。` });
  };

  const inspectCurrentProject = async (): Promise<void> => {
    if (!config?.project.directory) return;
    await inspectProject(config.project.directory, setInspection, setNotice);
  };

  const refreshBranches = async (): Promise<void> => {
    if (!config?.project.directory) return;
    try {
      const nextRefs = await window.feDeployer.git.refs(config.project.directory, config.source.remote || 'origin');
      setRefs(nextRefs);
      const status = await window.feDeployer.git.status(config.project.directory);
      setInspection((previous) => ({ ...previous, currentBranch: status.currentBranch, currentCommit: status.currentCommit, dirty: status.dirty, isGitRepository: true }));
      setNotice({ kind: 'success', text: `已读取 ${nextRefs.length} 个分支/标签引用，当前分支：${status.currentBranch || '分离 HEAD'}` });
    } catch (error) {
      setNotice({ kind: 'error', text: getErrorMessage(error) });
    }
  };

  const saveConfig = async (options: { overwriteCorrupt?: boolean } = {}): Promise<void> => {
    if (!config) return;
    setBusy(true);
    try {
      // 凭据归属当前编辑环境：附加环境保存时带上 environmentId，避免密码写进默认环境。
      const saved = await window.feDeployer.config.save({
        config,
        credentials,
        environmentId: activeEnvironmentId !== DEFAULT_ENVIRONMENT_ID ? activeEnvironmentId : undefined,
        ...(options.overwriteCorrupt ? { overwriteCorrupt: true } : {}),
      });
      setConfig(saved);
      setSelectedId(saved.id);
      setCredentials({});
      setPendingFingerprint('');
      setTrustUnknownHost(false);
      setIsDirty(false);
      setConfirmDialog(undefined);
      await refreshSummaries();
      setNotice({ kind: 'success', text: options.overwriteCorrupt
        ? '配置已保存；损坏的原文件已备份为 .corrupt-<时间戳>.bak。'
        : '配置已保存；未保存的界面修改不会自动写入文件。' });
    } catch (error) {
      const message = getErrorMessage(error);
      if (!options.overwriteCorrupt && message.includes(CONFIG_CORRUPT_ERROR_PREFIX)) {
        // 已存配置损坏：不静默覆盖，弹确认框；确认后主进程先备份原文件再写入。
        setConfirmDialog({ mode: 'overwrite-corrupt' });
        setNotice({ kind: 'warning', text: message.replace(CONFIG_CORRUPT_ERROR_PREFIX, '') });
      } else {
        setNotice({ kind: 'error', text: message });
      }
    } finally {
      setBusy(false);
    }
  };

  const discardChanges = (): void => {
    if (!isDirty || !selectedId || busy) return;
    setConfirmDialog({ mode: 'discard' });
  };

  const requestConfigSwitch = (nextId: string): void => {
    if (nextId === selectedId || busy) return;
    if (isDirty) {
      setConfirmDialog({ mode: 'switch', nextId });
      return;
    }
    setIsDirty(false);
    void loadConfig(nextId);
  };

  /** 打开发布总览：本地聚合（配置 + 历史 + 监听），远程版本行回到「未读取」。 */
  const openOverview = async (): Promise<void> => {
    setView('overview');
    setDashboardLoading(true);
    setDashboardRemoteStates({});
    try {
      setDashboardOverview(await window.feDeployer.dashboard.overview());
    } catch (error) {
      setNotice({ kind: 'error', text: getErrorMessage(error) });
    } finally {
      setDashboardLoading(false);
    }
  };

  /** 打开任务面板并同步一次全量列表（后续由 onUpdated 推送刷新）。 */
  const openTaskQueue = async (): Promise<void> => {
    setTaskQueueOpen(true);
    try {
      setTaskQueueEntries(await window.feDeployer.taskQueue.list());
    } catch { /* 列表读取失败时保留已推送的数据 */ }
  };

  /** 串行刷新各环境线上版本：逐行进度由 onRemoteProgress 订阅实时更新。 */
  const refreshDashboardRemote = async (): Promise<void> => {
    if (dashboardRefreshing) return;
    setDashboardRefreshing(true);
    try {
      const results = await window.feDeployer.dashboard.refreshRemote();
      setDashboardRemoteStates((previous) => {
        const next = { ...previous };
        for (const result of results) next[dashboardRemoteKeyOf(result)] = result;
        return next;
      });
    } catch (error) {
      setNotice({ kind: 'error', text: getErrorMessage(error) });
    } finally {
      setDashboardRefreshing(false);
    }
  };

  const openConfigFromOverview = (configId: string): void => {
    setView('workspace');
    requestConfigSwitch(configId);
  };

  const submitConfirmDialog = async (): Promise<void> => {
    const dialog = confirmDialog;
    if (!dialog || busy) return;
    if (dialog.mode === 'overwrite-corrupt') {
      await saveConfig({ overwriteCorrupt: true });
      return;
    }
    setConfirmDialog(undefined);
    if (dialog.mode === 'discard') {
      try {
        await loadConfig(selectedId, true);
      } catch (error) {
        setNotice({ kind: 'error', text: getErrorMessage(error) });
      }
    } else if (dialog.mode === 'switch') {
      try {
        await loadConfig(dialog.nextId, true);
      } catch (error) {
        setNotice({ kind: 'error', text: getErrorMessage(error) });
      }
    } else if (dialog.mode === 'discard-recovery') {
      try {
        const result = await window.feDeployer.recovery.discard(dialog.sessionId);
        setNotice({ kind: result.ok ? 'success' : 'error', text: result.message });
        setRecoverySessions(await window.feDeployer.recovery.list());
      } catch (error) {
        setNotice({ kind: 'error', text: getErrorMessage(error) });
      }
    } else {
      await deleteConfig(dialog.configId, dialog.displayName);
    }
  };

  const createConfig = async (displayName: string): Promise<void> => {
    setBusy(true);
    try {
      const created = await window.feDeployer.config.create(displayName);
      await refreshSummaries();
      setConfig(created);
      setSelectedId(created.id);
      setCredentials({});
      setPendingFingerprint('');
      setTrustUnknownHost(false);
      setIsDirty(false);
      setNotice({ kind: 'success', text: '已新增配置文件，可继续填写并保存。' });
    } catch (error) {
      setNotice({ kind: 'error', text: getErrorMessage(error) });
    } finally {
      setBusy(false);
    }
  };

  const duplicateConfig = async (displayName: string): Promise<void> => {
    if (!config) return;
    setBusy(true);
    try {
      const copy = await window.feDeployer.config.duplicate(config.id, displayName);
      await refreshSummaries();
      setConfig(copy);
      setSelectedId(copy.id);
      setCredentials({});
      setPendingFingerprint('');
      setTrustUnknownHost(false);
      setIsDirty(false);
      setNotice({ kind: 'success', text: '已创建配置副本。' });
    } catch (error) {
      setNotice({ kind: 'error', text: getErrorMessage(error) });
    } finally {
      setBusy(false);
    }
  };

  const deleteConfig = async (id: string, displayName: string): Promise<void> => {
    setBusy(true);
    try {
      await window.feDeployer.config.delete(id);
      const remaining = await refreshSummaries();
      const next = remaining.find((item) => item.valid);
      if (next) {
        await loadConfig(next.id);
      } else {
        const created = await window.feDeployer.config.create();
        await refreshSummaries();
        await loadConfig(created.id);
      }
      setIsDirty(false);
      setNotice({ kind: 'success', text: `配置“${displayName}”已删除。` });
    } catch (error) {
      setNotice({ kind: 'error', text: getErrorMessage(error) });
    } finally {
      setBusy(false);
    }
  };

  const openCreateConfigDialog = (): void => {
    if (busy) return;
    setNameDialog({ mode: 'create', value: '新建前端项目' });
  };

  const openDuplicateConfigDialog = (): void => {
    if (busy || !config) return;
    setNameDialog({ mode: 'duplicate', value: `${config.displayName}（副本）` });
  };

  const requestDeleteConfig = (): void => {
    if (busy || !config) return;
    if (summaries.length <= 1) {
      setNotice({ kind: 'warning', text: '至少保留一个配置文件，当前配置不能删除。' });
      return;
    }
    setConfirmDialog({ mode: 'delete', configId: config.id, displayName: config.displayName });
  };

  const submitNameDialog = async (): Promise<void> => {
    const dialog = nameDialog;
    if (!dialog || busy) return;
    if (dialog.mode === 'duplicate' && !config) {
      setNameDialog(undefined);
      return;
    }
    const fallback = dialog.mode === 'create' ? '新建前端项目' : `${config?.displayName || '配置'}（副本）`;
    const displayName = dialog.value.trim() || fallback;
    setNameDialog(undefined);
    if (dialog.mode === 'create') {
      await createConfig(displayName);
    } else {
      await duplicateConfig(displayName);
    }
  };

  const importConfig = async (): Promise<void> => {
    const filePath = await window.feDeployer.dialog.chooseFile();
    if (!filePath) return;
    try {
      const imported = await window.feDeployer.config.importFile(filePath);
      await refreshSummaries();
      setConfig(imported);
      setSelectedId(imported.id);
      setCredentials({});
      setPendingFingerprint('');
      setTrustUnknownHost(false);
      setIsDirty(false);
      setNotice({ kind: 'success', text: '配置文件已导入。' });
    } catch (error) {
      setNotice({ kind: 'error', text: getErrorMessage(error) });
    }
  };

  /** 把当前配置（含未保存的临时修改）序列化为 JSON 复制到剪贴板；加密凭据不在界面对象中，天然不会泄露。 */
  const copyConfigJson = async (): Promise<void> => {
    if (!config) return;
    try {
      await navigator.clipboard.writeText(JSON.stringify(config, null, 2));
      setNotice({ kind: 'success', text: isDirty ? '已复制当前配置 JSON（包含未保存的临时修改）；加密凭据不会包含在内。' : '已复制当前配置 JSON；加密凭据不会包含在内。' });
    } catch (error) {
      setNotice({ kind: 'error', text: `复制 JSON 失败：${getErrorMessage(error)}` });
    }
  };

  const submitJsonImport = async (): Promise<void> => {
    const dialog = jsonImportDialog;
    if (!dialog || busy) return;
    const raw = dialog.value.trim();
    if (!raw) {
      setNotice({ kind: 'warning', text: '请先粘贴配置 JSON 内容。' });
      return;
    }
    setBusy(true);
    try {
      const imported = await window.feDeployer.config.importJson(raw);
      await refreshSummaries();
      setConfig(imported);
      setSelectedId(imported.id);
      setCredentials({});
      setPendingFingerprint('');
      setTrustUnknownHost(false);
      setIsDirty(false);
      setJsonImportDialog(undefined);
      setNotice({ kind: 'success', text: `配置“${imported.displayName}”已从 JSON 导入为新配置。` });
    } catch (error) {
      setNotice({ kind: 'error', text: `导入 JSON 失败：${getErrorMessage(error)}` });
    } finally {
      setBusy(false);
    }
  };

  const pasteClipboardJson = async (): Promise<void> => {
    try {
      const text = await navigator.clipboard.readText();
      if (!text.trim()) {
        setNotice({ kind: 'warning', text: '剪贴板中没有文本内容。' });
        return;
      }
      setJsonImportDialog((previous) => previous ? { value: text } : previous);
    } catch (error) {
      setNotice({ kind: 'error', text: `读取剪贴板失败：${getErrorMessage(error)}` });
    }
  };

  const testSsh = async (): Promise<void> => {
    if (!config) return;
    setBusy(true);
    try {
      // 按当前选中环境测试连接：附加环境把环境的 server 作为测试目标（凭据按环境解析）。
      const testConfig = activeEnvironment ? { ...config, server: effectiveServer || config.server } : config;
      const result = await window.feDeployer.ssh.test(testConfig, credentials, trustUnknownHost, activeEnvironmentId !== DEFAULT_ENVIRONMENT_ID ? activeEnvironmentId : undefined);
      const savedFingerprint = effectiveServer?.hostFingerprint || config.server.hostFingerprint;
      if (result.ok) {
        setPendingFingerprint(result.fingerprint && !savedFingerprint ? result.fingerprint : '');
        setNotice({ kind: 'success', text: `${result.message}${result.fingerprint ? `；指纹：${result.fingerprint}` : ''}` });
        if (result.fingerprint && !savedFingerprint) {
          setNotice({ kind: 'warning', text: `连接成功。建议点击“信任并保存此指纹”，避免中间人攻击：${result.fingerprint}` });
        }
      } else {
        setPendingFingerprint(result.fingerprint && !savedFingerprint ? result.fingerprint : '');
        setNotice({ kind: 'error', text: `${result.message}${result.fingerprint ? `（检测到指纹：${result.fingerprint}）` : ''}` });
      }
    } catch (error) {
      setNotice({ kind: 'error', text: getErrorMessage(error) });
    } finally {
      setBusy(false);
    }
  };

  /** 发布入口：任一目标环境开启 requireDeployConfirm 时先要求输入配置名称确认，每次发布都重新确认。 */
  const startDeploy = (): void => {
    if (!config) return;
    setDeployEnvPickerOpen(false);
    if (deployConfirmRequired) {
      setDeployConfirmDialog({ value: '' });
      return;
    }
    void runDeploy();
  };

  const confirmDeploy = (): void => {
    const dialog = deployConfirmDialog;
    if (!dialog || !config) return;
    if (dialog.value !== config.displayName) return;
    setDeployConfirmDialog(undefined);
    void runDeploy();
  };

  const runDeploy = async (overrides?: { stopConflictingDevServers?: boolean; forceIgnoreDevServer?: boolean }): Promise<void> => {
    if (!config) return;
    const multiEnvironment = deployTargetIds.length > 1;
    setBusy(true);
    setDeploying(true);
    setLogs([]);
    setProgress(undefined);
    setNotice({ kind: 'info', text: multiEnvironment
      ? `多环境发布任务已开始：将按顺序发布 ${deployTargetLabel}；某环境失败不影响后续环境，结束后统一汇总。`
      : '发布任务已开始。界面临时修改会用于本次任务，但不会自动写入配置文件。' });
    try {
      // 发送前按“workspace 或目标分支留空”收敛：引用类型中途被切换时，隐藏的勾选不会把 skipBuild 带出去。
      // 环境覆盖分支时以环境的生效 source 为准。
      const source = effectiveSource || config.source;
      const usesCurrentWorkspace = source.refType === 'workspace' || !source.defaultRef.trim();
      // environmentId 始终表示“本次输入凭据归属的环境”（即当前编辑环境）；
      // 多环境时其余环境使用各自已保存凭据。说明来源选定后，所有勾选环境用同一份（可改后的）说明。
      const useSyncedNotes = notesSourceId !== '';
      const syncedNotesValue = syncedNotes.trim();
      const outcome = await window.feDeployer.deploy.start({
        config,
        credentials,
        trustUnknownHost,
        releaseNotes: multiEnvironment
          ? undefined
          : useSyncedNotes ? syncedNotesValue || undefined : releaseNotesFor(deployTargetIds[0]!) || undefined,
        environmentId: activeEnvironmentId !== DEFAULT_ENVIRONMENT_ID ? activeEnvironmentId : undefined,
        environmentIds: multiEnvironment ? deployTargetIds : undefined,
        releaseNotesByEnvironment: multiEnvironment
          ? useSyncedNotes
            ? Object.fromEntries(deployTargetIds.map((id) => [id, syncedNotesValue]).filter(([, notes]) => Boolean(notes)))
            : Object.fromEntries(deployTargetIds.map((id) => [id, releaseNotesFor(id)]).filter(([, notes]) => Boolean(notes)))
          : undefined,
        skipBuild: skipBuild && usesCurrentWorkspace ? true : undefined,
        ...overrides,
      });
      // 工作台冲突门禁：项目目录存在运行中的托管服务时弹窗等待用户选择处理方式。
      if (outcome.status === 'conflict') {
        setDeployConflicts(outcome.conflicts);
        return;
      }
      const result = outcome;
      setLastDeploy({ ...result, configId: config.id });
      setNotice({
        kind: result.status === 'success' ? 'success' : result.status === 'cancelled' ? 'warning' : 'error',
        text: result.message,
      });
      setCredentials({});
      const recoveries = await window.feDeployer.recovery.list();
      setRecoverySessions(recoveries);
    } catch (error) {
      setNotice({ kind: 'error', text: getErrorMessage(error) });
    } finally {
      setDeploying(false);
      setBusy(false);
    }
  };

  /** RN 发布成功后打开 APK 下载二维码：在打开时生成 dataURL，供展示与保存 PNG。 */
  const openApkQr = async (url: string): Promise<void> => {
    try {
      const dataUrl = await QRCode.toDataURL(url, { width: 512, margin: 2 });
      setApkQrDialog({ url, dataUrl });
    } catch (error) {
      setNotice({ kind: 'error', text: `生成二维码失败：${getErrorMessage(error)}` });
    }
  };

  /** 发布内容预览：读取远端 current 指针并列出当前线上 → 目标版本之间的提交（按当前环境）。 */
  const openPreview = async (): Promise<void> => {
    if (!config || busy || deploying) return;
    setPreviewDialog({ loading: true });
    setBusy(true);
    try {
      const preview = await window.feDeployer.deploy.preview(config, credentials, trustUnknownHost, activeEnvironmentId !== DEFAULT_ENVIRONMENT_ID ? activeEnvironmentId : undefined);
      setPreviewDialog({ loading: false, ...preview });
    } catch (error) {
      setPreviewDialog((previous) => previous ? { ...previous, loading: false, error: getErrorMessage(error) } : previous);
    } finally {
      setBusy(false);
    }
  };

  /** 一键回滚弹窗：列出远端保留的历史版本（按当前环境）。 */
  const openRollbackDialog = async (): Promise<void> => {
    if (!config || busy || deploying) return;
    setRollbackDialog({ loading: true });
    setBusy(true);
    try {
      const result = await window.feDeployer.deploy.remoteReleases(config, credentials, trustUnknownHost, activeEnvironmentId !== DEFAULT_ENVIRONMENT_ID ? activeEnvironmentId : undefined);
      setRollbackDialog({ loading: false, result });
    } catch (error) {
      setRollbackDialog((previous) => previous ? { ...previous, loading: false, error: getErrorMessage(error) } : previous);
    } finally {
      setBusy(false);
    }
  };

  /** 版本对比：读取选中版本 → 当前线上版本之间的本地提交列表（两版本都需要完整 40 位 SHA）。 */
  const compareReleaseVersions = async (releaseId: string, fromCommit: string, toCommit: string): Promise<void> => {
    if (!config) return;
    setRollbackDialog((previous) => previous ? { ...previous, versionDiff: { releaseId, loading: true } } : previous);
    try {
      const commits = await window.feDeployer.deploy.versionDiff(config, fromCommit, toCommit);
      setRollbackDialog((previous) => previous && previous.versionDiff?.releaseId === releaseId
        ? { ...previous, versionDiff: { releaseId, loading: false, commits } }
        : previous);
    } catch (error) {
      setRollbackDialog((previous) => previous && previous.versionDiff?.releaseId === releaseId
        ? { ...previous, versionDiff: { releaseId, loading: false, error: getErrorMessage(error) } }
        : previous);
    }
  };

  const confirmRollback = async (releaseId: string, kind: 'release' | 'package'): Promise<void> => {
    if (!config || busy || deploying) return;
    setRollbackDialog((previous) => previous ? { ...previous, rollingReleaseId: releaseId } : previous);
    setBusy(true);
    try {
      const environmentId = activeEnvironmentId !== DEFAULT_ENVIRONMENT_ID ? activeEnvironmentId : undefined;
      const outcome = await window.feDeployer.deploy.rollbackTo(config, credentials, trustUnknownHost, releaseId, kind, environmentId);
      setNotice({ kind: 'success', text: outcome.message });
      const result = await window.feDeployer.deploy.remoteReleases(config, credentials, trustUnknownHost, environmentId);
      setRollbackDialog({ loading: false, result });
    } catch (error) {
      setRollbackDialog((previous) => previous ? { ...previous, rollingReleaseId: undefined, error: getErrorMessage(error) } : previous);
    } finally {
      setBusy(false);
    }
  };

  /** 本地发布历史：只读用户数据目录里脱敏后的发布记录（最多 500 条 / 90 天）。 */
  const openHistoryDialog = async (): Promise<void> => {
    setHistoryDialog({ loading: true });
    try {
      const records = await window.feDeployer.history.list();
      setHistoryDialog({ loading: false, records });
    } catch (error) {
      setHistoryDialog((previous) => previous ? { ...previous, loading: false, error: getErrorMessage(error) } : previous);
    }
  };

  const saveAppSettings = async (settings: AppSettings): Promise<void> => {
    setAppSettings(await window.feDeployer.appSettings.save(settings));
    setNotice({ kind: 'success', text: '应用设置已保存' });
  };

  const setThemePreference = async (theme: ThemePreference): Promise<void> => {
    if (!appSettings) return;
    await saveAppSettings({ ...appSettings, theme });
  };

  const checkUpdate = async (): Promise<void> => {
    try {
      const status = await window.feDeployer.update.check();
      setUpdateStatus(status);
      if (status.error) setNotice({ kind: 'error', text: status.error });
    } catch (error) {
      setNotice({ kind: 'error', text: getErrorMessage(error) });
    }
  };

  const installUpdate = async (): Promise<void> => {
    try {
      const outcome = await window.feDeployer.update.install();
      setNotice({ kind: 'success', text: outcome.message });
    } catch (error) {
      setNotice({ kind: 'error', text: getErrorMessage(error) });
    }
  };

  const cancelDeploy = async (): Promise<void> => {
    if (!deploying) return;
    try {
      await window.feDeployer.deploy.cancel();
      setNotice({ kind: 'info', text: '已请求取消，正在停止当前步骤并恢复本地状态…' });
    } catch (error) {
      setNotice({ kind: 'error', text: getErrorMessage(error) });
    }
  };

  const restoreRecovery = async (session: RecoverySession): Promise<void> => {
    try {
      const result = await window.feDeployer.recovery.restore(session.sessionId);
      setNotice({ kind: result.ok ? 'success' : 'error', text: result.message });
      setRecoverySessions(await window.feDeployer.recovery.list());
    } catch (error) {
      setNotice({ kind: 'error', text: getErrorMessage(error) });
    }
  };

  /** 清除恢复任务：二次确认后删除恢复日志与会话备份，本地状态保持当前样子。 */
  const discardRecovery = (session: RecoverySession): void => {
    setConfirmDialog({
      mode: 'discard-recovery',
      sessionId: session.sessionId,
      branchLabel: session.state.originalBranch || session.state.originalCommit.slice(0, 8),
    });
  };

  const paletteCommands: CommandItem[] = useMemo(() => [
    { id: 'theme-dark', title: '主题：切换到深色', keywords: ['theme', 'dark', '主题', '深色'], run: () => { void setThemePreference('dark'); } },
    { id: 'theme-light', title: '主题：切换到浅色', keywords: ['theme', 'light', '主题', '浅色'], run: () => { void setThemePreference('light'); } },
    { id: 'theme-system', title: '主题：跟随系统', keywords: ['theme', 'system', '主题', '跟随系统'], run: () => { void setThemePreference('system'); } },
    { id: 'open-settings', title: '打开应用设置', keywords: ['settings', '设置', '更新'], run: () => setAppSettingsOpen(true) },
    { id: 'export-bundle', title: '导出脱敏包', keywords: ['export', 'bundle', '导出', '分享'], run: () => setBundleModal({ open: true, tab: 'export' }) },
    { id: 'import-bundle', title: '导入脱敏包', keywords: ['import', 'bundle', '导入'], run: () => setBundleModal({ open: true, tab: 'import' }) },
    { id: 'create-config', title: '新建发布配置', keywords: ['config', 'new', '新建', '配置'], run: () => openCreateConfigDialog() },
    { id: 'overview', title: view === 'overview' ? '返回工作台' : '打开发布总览', keywords: ['overview', '总览'], run: () => { if (view === 'overview') setView('workspace'); else void openOverview(); } },
    { id: 'task-queue', title: '打开任务面板', keywords: ['tasks', '任务面板'], run: () => { void openTaskQueue(); } },
  ], [view, appSettings]);
  const activeSummary = summaries.find((item) => item.id === selectedId);

  const renderSidebar = (): JSX.Element => (
    <aside className="workbench-sidebar" aria-label="工作台导航">
      <div className="workbench-brand">
        <span className="brand-mark" aria-hidden="true">
          <svg width="30" height="30" viewBox="0 0 40 40" fill="none">
            <rect x="1" y="1" width="38" height="38" rx="12" fill="url(#fd-brand-mark)" />
            <path d="M20 25.5v-11m0 0-5 5m5-5 5 5" stroke="#fff" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </span>
        <div>
          <div className="workbench-brand-title">FE Deployer</div>
          <div className="workbench-brand-sub">前端开发工作台</div>
        </div>
      </div>
      <div className="workbench-nav-group">工作空间</div>
      {visibleModules(appSettings?.enabledModules).map((module) => (
        <button key={module.id} type="button" className={`workbench-nav-item${(module.id === 'deploy' && (view === 'workspace' || view === 'overview')) || view === module.id ? ' active' : ''}`} disabled={!module.available} title={module.description} onClick={() => { setView((module.id === 'deploy' ? 'workspace' : module.id) as typeof view); }}>
          <Icon name={module.id === 'deploy' ? 'send' : module.id === 'projects' ? 'folder' : 'shield'} size={14} />
          <span>{module.title}</span>
          {!module.available && <span className="workbench-nav-soon">即将提供</span>}
        </button>
      ))}
      <div className="workbench-footer">FE Deployer{updateStatus?.currentVersion ? ` · v${updateStatus.currentVersion}` : ''}</div>
    </aside>
  );

  if (!config) {
    // 0 配置空态：引导新建 / 导入脱敏包（工作台允许 0 配置运行）。
    if (summaries.length === 0) {
      return (
        <div className="app-shell with-sidebar">
          {renderSidebar()}
          <div className="workbench-content">
            <main className="content-grid">
              <div className="workbench-empty" role="status">
                <h2>还没有发布配置</h2>
                <p>新建一个发布配置即可开始构建与发布；也可以从另一台机器导入脱敏导出包（凭据与本机路径会按「待补全」状态重新填写）。</p>
                <div className="workbench-empty-actions">
                  <button type="button" className="button primary" onClick={() => openCreateConfigDialog()}>新建配置</button>
                  <button type="button" className="button secondary" onClick={() => setBundleModal({ open: true, tab: 'import' })}>导入脱敏包</button>
                </div>
              </div>
            </main>
          </div>
          <CommandPalette open={paletteOpen} onClose={() => setPaletteOpen(false)} commands={paletteCommands} />
          <BundleModal open={bundleModal.open} initialTab={bundleModal.tab} projects={workbenchProjects} onClose={() => setBundleModal((current) => ({ ...current, open: false }))} onNotice={(kind, text) => setNotice({ kind, text })} onImported={() => { void window.feDeployer.projects.list().then((records) => setWorkbenchProjects(records)).catch(() => undefined); }} />
        </div>
      );
    }
    return <div className="loading"><span className="loading-spinner" aria-hidden="true" />正在读取发布配置…</div>;
  }
  const source = effectiveSource || config.source;
  const deployment = effectiveDeployment || config.deployment;
  const server = effectiveServer || config.server;
  const inplaceDeployment = config.deployment.strategy === 'inplace';
  // 跳过构建只在“工作区当前状态”（或目标分支留空）语义下开放，与“发布现有产物”的语义严格对齐；
  // 环境覆盖分支时按环境的生效引用判断。
  const usesCurrentWorkspace = source.refType === 'workspace' || !source.defaultRef.trim();
  const refOverrideActive = Boolean(activeEnvironment?.sourceOverrides);
  const refFieldsLocked = Boolean(activeEnvironment) && !refOverrideActive;
  const deployOverrideActive = Boolean(activeEnvironment?.deploymentOverrides);
  const excludeFilesText = (config.project.excludeFiles ?? []).join('\n');
  const skipBuildActive = skipBuild && usesCurrentWorkspace;
  const configWarnings = summaries.find((item) => item.id === selectedId)?.warnings ?? [];
  const dependencyInstallNever = config.source.dependencyInstallPolicy === 'never';
  const suggestedType = inspection.suggestedType;
  const suggestedTypeMismatch = Boolean(suggestedType) && suggestedType !== config.project.type;
  const suggestedModeMismatch = Boolean(
    suggestedType && !suggestedTypeMismatch && suggestedType === 'nextjs'
      && inspection.suggestedNextOutputMode
      && inspection.suggestedNextOutputMode !== resolveNextjsOutputMode(config.project),
  );
  const showSuggestion = suggestedTypeMismatch || suggestedModeMismatch;

  const auth = server.authentication;
  const saveCredentialsToggle = (
    <label className="field toggle-field">
      <span className="field-label">保存凭据<HintIcon tip="使用系统安全存储加密（Windows DPAPI / macOS Keychain / Linux Secret Service），勾选并点击“保存配置”后才加密写入；附加环境各自独立保存" /></span>
      <span className="toggle-row switch-only-row">
        <input type="checkbox" role="switch" aria-checked={auth.savePassword} aria-label="保存凭据" checked={auth.savePassword} onChange={(event) => updateActiveServer((current) => ({ ...current, authentication: { ...current.authentication, savePassword: event.target.checked } }))} />
        <span className="switch" />
      </span>
    </label>
  );
  const branchUpdateEnvironments = branchUpdate?.environments ?? [];
  const branchUpdateEnvironmentNames = branchUpdateEnvironments.length
    ? branchUpdateEnvironments.map((item) => item.name).join('、')
    : '默认环境';
  const branchUpdateConfirmEnvironmentNames = branchUpdateEnvironments
    .filter((item) => item.requiresDeployConfirm)
    .map((item) => item.name);
  const taskQueueRunningCount = taskQueueEntries.filter((entry) => entry.status === 'running').length;

  return (
    <div className="app-shell with-sidebar">
      {renderSidebar()}
      <div className="workbench-content">
      <header className="topbar">
        <div className="brand">
          <span className="brand-mark" aria-hidden="true">
            <svg width="40" height="40" viewBox="0 0 40 40" fill="none">
              <rect x="1" y="1" width="38" height="38" rx="12" fill="url(#fd-brand-mark)" />
              <path d="M20 25.5v-11m0 0-5 5m5-5 5 5" stroke="#fff" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" />
              <path d="M13.5 29.5h13" stroke="#fff" strokeOpacity=".55" strokeWidth="2.6" strokeLinecap="round" />
              <defs>
                <linearGradient id="fd-brand-mark" x1="4" y1="4" x2="36" y2="36" gradientUnits="userSpaceOnUse">
                  <stop stopColor="#818cf8" />
                  <stop offset="1" stopColor="#7c3aed" />
                </linearGradient>
              </defs>
            </svg>
          </span>
          <div>
            <div className="eyebrow">FE DEPLOYER</div>
            <h1>前端构建发布台</h1>
            <p>选择一个项目配置，临时调整参数，构建后通过 SSH 安全发布到服务器。</p>
          </div>
        </div>
        <div className="top-actions">
          <div className="config-controls">
            <button type="button" className="button secondary" title="切换主题（跟随系统 → 浅色 → 深色）" onClick={() => { const order: ThemePreference[] = ['system', 'light', 'dark']; const current = appSettings?.theme ?? 'system'; const next = order[(order.indexOf(current) + 1) % order.length]!; void setThemePreference(next); }}>
              主题：{appSettings?.theme === 'dark' ? '深色' : appSettings?.theme === 'light' ? '浅色' : '跟随系统'}
            </button>
            <button type="button" className="button secondary" title="打开命令面板（Ctrl+K）" onClick={() => setPaletteOpen(true)}>
              <Icon name="terminal" size={13} />命令面板<span className="kbd-hint">Ctrl K</span>
            </button>
            <button type="button" className="button secondary" onClick={() => { void openTaskQueue(); }}>
              任务面板{taskQueueRunningCount > 0 ? `（${taskQueueRunningCount}）` : ''}
            </button>
            <button type="button" className="button secondary" onClick={() => { if (view === 'overview') setView('workspace'); else void openOverview(); }}>
              {view === 'overview' ? '返回工作台' : '发布总览'}
            </button>
            <label className="config-picker">
              <span>当前配置{isDirty && <span className="unsaved-dot" title="有未保存的修改" />}</span>
              <select aria-label="选择发布配置" value={selectedId} onChange={(event) => {
                requestConfigSwitch(event.target.value);
              }}>
                {summaries.map((item) => <option key={item.id} value={item.id}>{item.displayName}</option>)}
              </select>
            </label>
            <div className="config-menu">
              <button className="button secondary config-menu-trigger" aria-haspopup="menu" aria-expanded={configMenuOpen} disabled={busy} onClick={() => setConfigMenuOpen((v) => !v)}>
                管理配置
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg>
              </button>
              {configMenuOpen && <div className="config-menu-dropdown" role="menu" aria-label="配置管理操作" onKeyDown={(event) => { if (event.key === 'Escape' && !busy) setConfigMenuOpen(false); }}>
                <button role="menuitem" className="config-menu-item" disabled={busy} onClick={() => { setConfigMenuOpen(false); openCreateConfigDialog(); }}>新增配置</button>
                <button role="menuitem" className="config-menu-item" disabled={busy || !config} onClick={() => { setConfigMenuOpen(false); openDuplicateConfigDialog(); }}>复制配置</button>
                <button role="menuitem" className="config-menu-item" disabled={busy || !config} title="把当前配置以 JSON 文本复制到剪贴板，便于粘贴分享" onClick={() => { setConfigMenuOpen(false); void copyConfigJson(); }}>复制 JSON 配置</button>
                <button role="menuitem" className="config-menu-item" disabled={busy} onClick={() => { setConfigMenuOpen(false); void importConfig(); }}>导入配置</button>
                <button role="menuitem" className="config-menu-item" disabled={busy} title="粘贴 JSON 文本导入为新配置" onClick={() => { setConfigMenuOpen(false); setJsonImportDialog({ value: '' }); }}>导入 JSON 配置</button>
                <button role="menuitem" className="config-menu-item" onClick={() => { setConfigMenuOpen(false); setAppSettingsOpen(true); }}>应用设置 / 检查更新</button>
                <button role="menuitem" className="config-menu-item danger" disabled={busy || summaries.length <= 1} title={summaries.length <= 1 ? '至少保留一个配置文件' : '删除当前配置文件'} onClick={() => { setConfigMenuOpen(false); requestDeleteConfig(); }}>删除配置</button>
              </div>}
            </div>
          </div>
        </div>
      </header>

      {activeSummary?.incompleteFields?.length ? <div className="notice warning" role="status">
        <Icon name="alert-circle" size={15} className="notice-icon" />
        <span className="notice-text">当前配置缺少必填字段（{activeSummary.incompleteFields.join('、')}），发布会被拦截；请补全后再发布。</span>
      </div> : null}
      {activeSummary?.pendingCredential && <div className="notice info" role="status">
        <Icon name="info" size={15} className="notice-icon" />
        <span className="notice-text">当前配置尚未保存 SSH 凭据；发布时需要输入密码或私钥。</span>
      </div>}

      {recoverySessions.length > 0 && <section className="recovery-banner">
        <span className="recovery-icon" aria-hidden="true"><Icon name="alert-circle" size={18} /></span>
        <div><strong>发现未完成的本地恢复任务</strong><span>上次发布可能在切换分支或构建期间中断，请先恢复本地状态。</span></div>
        <div className="recovery-list">{recoverySessions.map((session) => (
          <span key={session.sessionId} className="recovery-actions">
            <button className="button warning" onClick={() => void restoreRecovery(session)}>恢复 {session.state.originalBranch || session.state.originalCommit.slice(0, 8)}</button>
            <button className="button secondary" title="删除这条恢复日志和会话备份，本地状态保持当前样子不再恢复" onClick={() => discardRecovery(session)}>清除</button>
          </span>
        ))}</div>
      </section>}

      {configWarnings.map((warning) => <div className="notice warning" role="status" key={warning}>
        <Icon name="alert-circle" size={15} className="notice-icon" />
        <span className="notice-text">{warning}</span>
      </div>)}

      {notice && <div className={`notice ${notice.kind}`} role="status">
        <Icon name={NOTICE_ICON[notice.kind]} size={15} className="notice-icon" />
        <span className="notice-text">{notice.text}</span>
        <button type="button" className="notice-close" aria-label="关闭通知" onClick={() => setNotice(undefined)}>
          <Icon name="close" size={13} />
        </button>
      </div>}

      {updateStatus?.downloaded && dismissedUpdate !== (updateStatus.latestVersion || 'update') && <div className="notice info update-banner" role="status">
        <Icon name="info" size={15} className="notice-icon" />
        <span className="notice-text">发现新版本{updateStatus.latestVersion ? ` ${updateStatus.latestVersion}` : ''}，已下载完成。重启应用即可安装。</span>
        <button type="button" className="button primary" disabled={deploying} onClick={() => void installUpdate()}>立即更新并重启</button>
        <button type="button" className="button secondary" onClick={() => setDismissedUpdate(updateStatus.latestVersion || 'update')}>稍后</button>
      </div>}

      {view === 'overview' && <OverviewView
        overview={dashboardOverview}
        loading={dashboardLoading}
        refreshing={dashboardRefreshing}
        remoteStates={dashboardRemoteStates}
        onRefresh={() => void refreshDashboardRemote()}
        onOpenConfig={openConfigFromOverview}
        onBack={() => setView('workspace')}
      />}

      {/* 分支更新确认弹窗挂在 app-shell 顶层：总览视图下 content-grid 隐藏时弹窗仍要可见。 */}
      {branchUpdate && <div className="modal-backdrop" role="presentation"><section className="modal-card" role="dialog" aria-modal="true" aria-label="远端分支更新">
        <h2>发现远端分支更新</h2>
        <p>{branchUpdate.configName} · {branchUpdate.branch} · {branchUpdate.commits.length} 条新提交</p>
        <p className="monitor-update-targets">发布到：{branchUpdateEnvironmentNames}{branchUpdateConfirmEnvironmentNames.length > 0 ? `（${branchUpdateConfirmEnvironmentNames.join('、')}要求输入配置名称确认）` : ''}</p>
        {branchUpdate.lastError && <div className="notice error">{branchUpdate.lastError}</div>}
        <Field label="发布说明（默认为 Git 提交记录）"><textarea aria-label="自动发布说明" rows={6} value={branchUpdateNotes} onChange={(event) => setBranchUpdateNotes(event.target.value)} /></Field>
        {branchUpdate.requireDeployConfirm && <Field label={`输入配置名称“${branchUpdate.configName}”确认发布`}><input aria-label="分支监听发布确认" value={branchUpdateConfirmation} onChange={(event) => setBranchUpdateConfirmation(event.target.value)} /></Field>}
        <div className="action-row">
          <button className="button secondary" onClick={() => void resolveBranchUpdate('later')}>稍后</button>
          <button className="button secondary" onClick={() => void resolveBranchUpdate('disable')}>取消监听</button>
          <button className="button primary" disabled={branchUpdate.requireDeployConfirm && branchUpdateConfirmation !== branchUpdate.configName} onClick={() => void resolveBranchUpdate('publish')}>发布</button>
        </div>
      </section></div>}

      {taskQueueOpen && <div className="modal-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) setTaskQueueOpen(false); }} onKeyDown={(event) => { if (event.key === 'Escape') setTaskQueueOpen(false); trapModalTab(event); }}>
        <section className="modal-card" role="dialog" aria-modal="true" aria-label="任务面板">
          <div className="card-heading"><div><span className="eyebrow">TASKS</span><h2>任务面板</h2></div></div>
          <p className="modal-hint">手动发布与监听发布的运行状态和最近结果（保留最近 50 条）。</p>
          {taskQueueEntries.length === 0 ? <div className="task-queue-empty">还没有发布任务记录。开始一次发布或开启分支监听后，这里会显示运行状态与结果。</div> : (
            <ul className="task-queue-list">
              {taskQueueEntries.map((entry) => (
                <li key={entry.id} className={`task-queue-item task-item-${entry.status}`}>
                  <span className={`task-status task-status-${entry.status}`}>{TASK_STATUS_LABEL[entry.status]}</span>
                  <div className="task-info">
                    <div className="task-title">{entry.kind === 'monitor' ? '监听发布' : '手动发布'}{entry.configName ? ` · ${entry.configName}` : ''}</div>
                    <div className="task-meta">{formatTaskTime(entry.startedAt)} → {entry.finishedAt ? formatTaskTime(entry.finishedAt) : '进行中'} · {entry.environmentNames.join('、')}</div>
                    {entry.message && <div className="task-message">{entry.message}</div>}
                  </div>
                </li>
              ))}
            </ul>
          )}
          <div className="action-row"><button className="button secondary" onClick={() => setTaskQueueOpen(false)}>关闭</button></div>
        </section>
      </div>}

      {view === 'projects' && <ProjectsView onOpenConfig={(configId) => { setView('workspace'); void loadConfig(configId, true); }} onNotice={(kind, text) => setNotice({ kind, text })} />}
      {view === 'vault' && <VaultView onNotice={(kind, text) => setNotice({ kind, text })} />}
      <main className={view === 'workspace' ? 'content-grid' : 'content-grid view-hidden'}>
        <section className="card project-card">
          <SectionTitle number="01" title="项目与构建" subtitle="支持 Web 静态站点、Next.js standalone 与 React Native（APK）；默认切换当前项目分支后再构建。" icon="folder" />
          <Field label="项目目录" hint="可以是 React、Vue、Angular、Vite、Next.js、React Native 或静态项目">
            <div className="input-with-button"><input value={config.project.directory} placeholder="例如 D:\\work\\mes-web" onChange={(event) => updateConfig((previous) => ({ ...previous, project: { ...previous.project, directory: event.target.value } }))} onBlur={() => void inspectCurrentProject()} /><button className="button secondary" onClick={() => void chooseProjectDirectory()}>选择</button></div>
          </Field>
          <div className="inspection-row">
            <StatusPill ok={inspection.exists && inspection.isDirectory} text={inspection.exists && inspection.isDirectory ? '目录可用' : '等待选择目录'} />
            <StatusPill ok={inspection.isGitRepository} text={inspection.isGitRepository ? `Git：${inspection.currentBranch || '分离 HEAD'}` : '非 Git 项目'} />
            {inspection.dirty && <StatusPill ok={false} text="工作区有未提交变更" />}
            <button className="text-button" onClick={() => void inspectCurrentProject()}><Icon name="refresh" size={12} />重新检测</button>
          </div>
          {inspection.warnings.map((warning) => <div className="hint warning-text" key={warning}>{warning}</div>)}
          {showSuggestion && <div className="hint warning-text">
            {suggestedType !== config.project.type
              ? <>检测到该项目可能是「{PROJECT_TYPE_PRESETS[suggestedType as ProjectType].label}」</>
              : <>检测到 next.config 使用「{NEXTJS_OUTPUT_PRESETS[inspection.suggestedNextOutputMode as NextjsOutputMode].label}」</>}
            <button className="text-button" onClick={() => {
              if (suggestedType !== config.project.type) applyTypePreset(suggestedType as ProjectType);
              else applyOutputMode(inspection.suggestedNextOutputMode as NextjsOutputMode);
            }}>一键应用</button>
          </div>}

          <div className="two-columns">
            <Field label="项目类型" hint="切换类型会自动应用构建命令、产物目录和必需文件模板">
              <select value={config.project.type} onChange={(event) => applyTypePreset(event.target.value as ProjectType)}>
                <option value="web">Web 前端站点</option>
                <option value="nextjs">Next.js</option>
                <option value="reactNative">React Native（APK）</option>
              </select>
            </Field>
            <Field label="包管理器"><select value={config.project.packageManager} onChange={(event) => updateConfig((previous) => ({ ...previous, project: { ...previous.project, packageManager: event.target.value as PublicDeployConfig['project']['packageManager'] } }))}><option value="auto">自动检测</option><option value="npm">npm</option><option value="pnpm">pnpm</option><option value="yarn">Yarn</option><option value="bun">Bun</option></select></Field>
          </div>
          <div className={config.project.type === 'nextjs' ? 'three-columns' : 'two-columns'}>
            {config.project.type === 'nextjs' && <Field label="输出模式" hint="standalone 需要远端 Node 进程并配置重启命令；静态导出是纯静态站点，直接发布 out 目录">
              <select value={resolveNextjsOutputMode(config.project)} onChange={(event) => applyOutputMode(event.target.value as NextjsOutputMode)}>
                <option value="standalone">{NEXTJS_OUTPUT_PRESETS.standalone.label}</option>
                <option value="staticExport">{NEXTJS_OUTPUT_PRESETS.staticExport.label}</option>
              </select>
            </Field>}
            <Field label="产物目录" hint={getArtifactHint(config.project)}><input value={config.project.artifactDirectory} onChange={(event) => updateConfig((previous) => ({ ...previous, project: { ...previous.project, artifactDirectory: event.target.value } }))} /></Field>
            <Field label="依赖安装策略" hint="「从不安装」跳过安装命令直接构建，依赖缺失时构建会失败；「锁文件未变化时复用」通过依赖指纹跳过未变化的安装">
              <select value={config.source.dependencyInstallPolicy} onChange={(event) => updateConfig((previous) => ({ ...previous, source: { ...previous.source, dependencyInstallPolicy: event.target.value as PublicDeployConfig['source']['dependencyInstallPolicy'] } }))}>
                <option value="always">每次安装（最严格）</option>
                <option value="ifMissing">已有依赖即复用</option>
                <option value="ifLockChanged">锁文件未变化时复用</option>
                <option value="never">从不安装（直接使用现有依赖）</option>
              </select>
            </Field>
          </div>
          <div className="two-columns">
            <Field label="安装命令" hint={dependencyInstallNever ? '当前策略为「从不安装」，安装命令不会执行' : undefined}><CommandEditor command={config.project.install} disabled={dependencyInstallNever} onChange={(command) => updateConfig((previous) => ({ ...previous, project: { ...previous.project, install: command } }))} /></Field>
            <Field label="构建命令"><CommandEditor command={config.project.build} onChange={(command) => updateConfig((previous) => ({ ...previous, project: { ...previous.project, build: command } }))} /></Field>
          </div>
          <Field label="产物必需文件" hint={getRequiredFilesHint(config.project)}><input value={config.project.requiredFiles.join(', ')} onChange={(event) => updateConfig((previous) => ({ ...previous, project: { ...previous.project, requiredFiles: event.target.value.split(',').map((item) => item.trim()).filter(Boolean) } }))} /></Field>
          <Field label="发布排除文件（可选）" hint="相对产物目录，每行一个，支持 * 通配符，例如 settings.json。这些文件不进入发布包：inplace/merge 策略下远端旧文件自然保留；replace/atomic 策略下解压后会自动从上一版本复制回来。适合保留服务器上的环境配置（接口地址等），发布不覆盖">
            <textarea value={excludeFilesText} rows={2} placeholder={'settings.json\nconfig/*.local.json'} spellCheck={false} onChange={(event) => updateConfig((previous) => ({ ...previous, project: { ...previous.project, excludeFiles: event.target.value.split('\n').map((item) => item.trim()).filter(Boolean) } }))} />
          </Field>
        </section>

        <section className="card source-card">
          <SectionTitle number="02" title="分支与 Codeup" subtitle="默认选择“当前项目分支”；选择目标分支时会安全切换并在完成后恢复。" icon="git-branch" />
          <Field label="Git 远程名称" hint="Codeup、GitHub 等平台均通过本地 Git 仓库及其远程名称访问"><input value={config.source.remote} placeholder="origin" onChange={(event) => updateConfig((previous) => ({ ...previous, source: { ...previous.source, remote: event.target.value } }))} /></Field>
          <div className="toggle-group monitor-settings">
            <div className="toggle-group-title">远端更新监听</div>
            <Toggle label="监听远端更新并提示发布" hint={config.source.refType !== 'branch' || !config.source.defaultRef ? '请先选择一个明确的目标分支后再开启监听' : '应用运行期间按间隔检查该配置的目标分支'} checked={config.branchMonitor.enabled} disabled={config.source.refType !== 'branch' || !config.source.defaultRef} onChange={(enabled) => updateConfig((previous) => ({ ...previous, branchMonitor: { ...previous.branchMonitor, enabled } }))} />
            <div className="two-columns monitor-options">
              <div>{config.branchMonitor.enabled && <Field label="检查间隔（分钟）"><input type="number" min={1} max={1440} value={config.branchMonitor.intervalMinutes} onChange={(event) => updateConfig((previous) => ({ ...previous, branchMonitor: { ...previous.branchMonitor, intervalMinutes: Math.min(1440, Math.max(1, Number(event.target.value) || 1)) } }))} /></Field>}</div>
              <div><Toggle label="有更新时无需确认，自动构建并发布" hint={!config.branchMonitor.enabled ? '先开启远端更新监听后可启用自动发布' : monitorConfirmEnvironments.length > 0 ? `${monitorConfirmEnvironments.map((item) => item.name).join('、')}要求二次确认，自动发布不可用` : '自动模式按所选目标环境串行发布；仍使用当前构建、上传和健康检查规则'} checked={config.branchMonitor.autoDeploy} disabled={!config.branchMonitor.enabled || monitorConfirmEnvironments.length > 0} onChange={(autoDeploy) => updateConfig((previous) => ({ ...previous, branchMonitor: { ...previous.branchMonitor, autoDeploy } }))} /></div>
            </div>
            {config.branchMonitor.enabled && config.branchMonitor.autoDeploy && <div className="two-columns monitor-options">
              <Field label="自动发布窗口开始（可选）" hint="本机时间 HH:mm；留空表示不限窗口，发现更新即发布"><input type="time" aria-label="发布窗口开始时间" value={config.branchMonitor.publishWindow?.start || ''} onChange={(event) => updatePublishWindow('start', event.target.value)} /></Field>
              <Field label="自动发布窗口结束（可选）" hint="窗口外发现更新只提示不发布，到窗口起点自动发布；支持跨零点（如 22:00–08:00）"><input type="time" aria-label="发布窗口结束时间" value={config.branchMonitor.publishWindow?.end || ''} onChange={(event) => updatePublishWindow('end', event.target.value)} /></Field>
            </div>}
            {config.branchMonitor.enabled && <Field label="提交前缀过滤（可选，逗号分隔）" hint="新提交说明以任一前缀开头才触发发布，适合配合合并机器人的固定说明格式（如 [deploy]、release:）；留空表示所有提交都触发。已进入待发布状态后，后续新提交不再受此过滤限制"><input value={(config.branchMonitor.subjectPrefixes ?? []).join(', ')} placeholder="[deploy], release:" onChange={(event) => updateSubjectPrefixes(event.target.value)} /></Field>}
            {monitorEnvironmentOptions.length > 1 && <div className="monitor-environments">
              <div className="monitor-environments-title">监听发布目标环境（可多选，按配置顺序串行发布）</div>
              <div className="monitor-environments-list" role="group" aria-label="监听目标环境多选">
                {monitorEnvironmentOptions.map((item) => {
                  const checked = monitorSelectedEnvironmentIds.includes(item.id);
                  return <label key={item.id} className={`env-picker-item monitor-env-item${item.monitorable ? '' : ' disabled'}`} title={item.monitorable ? undefined : item.reason}>
                    <input type="checkbox" aria-label={`监听目标环境：${item.name}`} checked={checked} disabled={!item.monitorable && !checked} onChange={() => toggleMonitorEnvironment(item.id)} />
                    <span>发布到：{item.name}{item.requiresDeployConfirm ? '（需二次确认）' : ''}{!item.monitorable ? `（不可监听：${item.reason}）` : ''}</span>
                  </label>;
                })}
              </div>
            </div>}
            {activeEnvironment && <div className="mode-note"><span className="dot green" />监听配置的共享目标分支；发布目标环境在上方监听设置中勾选。</div>}
            <div className="monitor-history">
              <div className="monitor-history-heading"><strong>最近检查</strong><button type="button" className="button secondary" title={!config.branchMonitor.enabled ? '请先开启远端更新监听' : config.source.refType !== 'branch' || !config.source.defaultRef ? '请先选择明确的目标分支' : undefined} disabled={!config.branchMonitor.enabled || monitorChecking || config.source.refType !== 'branch' || !config.source.defaultRef} onClick={() => void checkMonitorNow()}>{monitorChecking ? '检查中…' : '检查一次'}</button></div>
              {monitorHistory.length === 0
                ? <div className="monitor-history-empty">暂无检查记录</div>
                : <div className="monitor-history-list" aria-label="最近 50 次监听检查">
                  {monitorHistory.map((record, index) => <div className="monitor-history-item" key={`${record.checkedAt}-${index}`}>
                    <time dateTime={record.checkedAt}>{new Date(record.checkedAt).toLocaleString()}</time>
                    <span className={`monitor-history-outcome ${record.outcome}`}>{MONITOR_OUTCOME_LABEL[record.outcome]}</span>
                    <span className="monitor-history-branch" title={record.branch || '未设置分支'}>{record.branch || '未设置分支'}</span>
                    <span className="monitor-history-message" title={[record.remoteCommit && `远端 ${record.remoteCommit}`, record.checkpointCommit && `检查点 ${record.checkpointCommit}`, record.message].filter(Boolean).join(' · ')}>
                      {[record.message, record.commitCount !== undefined ? `${record.commitCount} 条新提交` : undefined].filter(Boolean).join(' · ')}
                      {record.remoteCommit && <small>远端 {record.remoteCommit.slice(0, 7)}{record.checkpointCommit ? ` · 检查点 ${record.checkpointCommit.slice(0, 7)}` : ''}</small>}
                    </span>
                    {record.commits && record.commits.length > 0 && <div className="monitor-history-commits" aria-label="新提交明细">
                      {record.commits.map((commit, commitIndex) => <div className="monitor-history-commit" key={`${commit.sha}-${commitIndex}`} title={`${commit.sha} ${commit.subject}`}>
                        <code>{commit.sha.slice(0, 7)}</code>
                        <span>{commit.subject}</span>
                      </div>)}
                      {record.commitCount !== undefined && record.commitCount > record.commits.length && <div className="monitor-history-commit-more">等共 {record.commitCount} 条</div>}
                    </div>}
                  </div>)}
                </div>}
            </div>
          </div>
          {activeEnvironment && <Toggle label="覆盖目标分支/引用（当前环境）" hint="开启后此环境使用独立的分支/标签/引用；关闭则沿用上方共享配置。典型用法：共享配置发 main，测试环境覆盖为 develop。" checked={refOverrideActive} onChange={toggleSourceOverride} />}
          <div className="two-columns">
            <Field label="打包引用类型" hint={refFieldsLocked ? '当前环境沿用共享配置的引用类型；开启上方覆盖开关后可独立设置' : undefined}><select value={source.refType} disabled={refFieldsLocked} onChange={(event) => { const refType = event.target.value as PublicDeployConfig['source']['refType']; if (refOverrideActive) updateSourceOverrides((overrides) => ({ ...overrides, refType })); else updateConfig((previous) => ({ ...previous, source: { ...previous.source, refType } })); }}><option value="branch">分支</option><option value="tag">标签</option><option value="commit">提交</option><option value="workspace">工作区当前状态</option></select></Field>
            <Field label="目标分支 / 标签 / 提交" hint={refFieldsLocked ? `当前环境沿用共享配置：${source.defaultRef || '（留空 = 当前分支）'}` : undefined}><div className="input-with-button">{source.refType === 'workspace' ? <input value="当前工作区" disabled /> : source.refType === 'branch' ? <BranchPicker value={source.defaultRef} refs={branchRefs} currentBranch={inspection.currentBranch} disabled={refFieldsLocked} onChange={(value) => { if (refOverrideActive) updateSourceOverrides((overrides) => ({ ...overrides, defaultRef: value })); else updateConfig((previous) => ({ ...previous, source: { ...previous.source, defaultRef: value } })); }} onRefresh={() => void refreshBranches()} /> : <input value={source.defaultRef} placeholder="请输入标签或提交号" disabled={refFieldsLocked} onChange={(event) => { const defaultRef = event.target.value; if (refOverrideActive) updateSourceOverrides((overrides) => ({ ...overrides, defaultRef })); else updateConfig((previous) => ({ ...previous, source: { ...previous.source, defaultRef } })); }} />} {source.refType !== 'branch' && source.refType !== 'workspace' && <button className="button secondary" onClick={() => void refreshBranches()}>读取分支</button>}</div></Field>
          </div>
          <div className="option-grid">
            <div className="toggle-group">
              <div className="toggle-group-title">分支切换</div>
              <Toggle label="切换前获取远端更新" checked={config.source.fetchBeforeBuild} onChange={(checked) => updateConfig((previous) => ({ ...previous, source: { ...previous.source, fetchBeforeBuild: checked } }))} />
              <Toggle label="只允许 fast-forward 更新" checked={config.source.updateStrategy === 'fastForwardOnly'} onChange={(checked) => updateConfig((previous) => ({ ...previous, source: { ...previous.source, updateStrategy: checked ? 'fastForwardOnly' : 'none' } }))} />
              <Toggle label="工作区有修改时仍允许切换" checked={config.source.dirtyWorkspacePolicy === 'allow'} onChange={(checked) => updateConfig((previous) => ({ ...previous, source: { ...previous.source, dirtyWorkspacePolicy: checked ? 'allow' : 'block' } }))} />
              <Toggle label="发布后恢复原分支" checked={config.source.restoreOriginalBranch} onChange={(checked) => updateConfig((previous) => ({ ...previous, source: { ...previous.source, restoreOriginalBranch: checked } }))} />
            </div>
            <div className="toggle-group">
              <div className="toggle-group-title">构建缓存</div>
              <Toggle label="构建前暂存旧产物" checked={config.source.artifactPolicy === 'preserve'} onChange={(checked) => updateConfig((previous) => ({ ...previous, source: { ...previous.source, artifactPolicy: checked ? 'preserve' : 'clean' } }))} />
              <Toggle label="构建后恢复原 node_modules" checked={config.source.restoreDependencies} onChange={(checked) => updateConfig((previous) => ({ ...previous, source: { ...previous.source, restoreDependencies: checked } }))} />
            </div>
          </div>
          <div className="mode-note"><span className="dot green" />关闭旧产物暂存可明显提速，但构建失败时不会保留旧的本地生成目录；生产环境建议配合隔离构建目录使用。</div>
        </section>

        <section className="card server-card">
          <SectionTitle number="03" title="SSH 服务器" subtitle="单配置多环境：每个环境独立保存服务器信息与凭据；密码仅在本次任务内使用，勾选记住并保存后才加密写入。" icon="server" />
          <div className="two-columns">
            <Field label="发布环境" hint="测试/正式等环境共用一份构建与分支配置；切换环境后下方表单编辑所选环境，凭据也按环境独立保存">
              <div className="input-with-button">
                <select aria-label="发布环境" value={activeEnvironmentId} onChange={(event) => switchEnvironment(event.target.value)}>
                  <option value={DEFAULT_ENVIRONMENT_ID}>默认环境</option>
                  {environments.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
                </select>
                <button className="button secondary" disabled={busy} title="复制当前环境的服务器配置，新增一个环境" onClick={addEnvironment}>添加环境</button>
              </div>
            </Field>
            {activeEnvironment && <Field label="环境名称" hint="显示在发布按钮旁的环境选择器和发布确认弹窗中；保存时校验不重复"><input value={activeEnvironment.name} onChange={(event) => renameEnvironment(event.target.value)} /></Field>}
          </div>
          {activeEnvironment && <div className="mode-note"><span className="dot green" /><span className="mode-note-text">正在编辑环境「{activeEnvironment.name}」，<button className="text-button" onClick={removeEnvironment}>删除此环境</button>（保存配置后生效；默认环境不可删除）</span></div>}
          <div className="two-columns">
            <Field label="主机 / IP"><input value={server.host} placeholder="192.168.1.20" onChange={(event) => updateActiveServer((current) => ({ ...current, host: event.target.value }))} /></Field>
            <Field label="端口"><input type="number" min="1" max="65535" value={server.port} onChange={(event) => updateActiveServer((current) => ({ ...current, port: Number(event.target.value) }))} /></Field>
          </div>
          <div className="two-columns">
            <Field label="用户名"><input value={server.username} placeholder="deploy" onChange={(event) => updateActiveServer((current) => ({ ...current, username: event.target.value }))} /></Field>
            <Field label="认证方式"><select value={auth.type} onChange={(event) => { const type = event.target.value === 'password' ? 'password' : 'privateKey'; setCredentials({}); updateActiveServer((current) => ({ ...current, authentication: { type, savePassword: false, hasSavedCredential: false } })); }}><option value="password">密码</option><option value="privateKey">私钥</option></select></Field>
          </div>
          {auth.type === 'password' ? <div className="field-with-toggle">
            <Field label="SSH 密码" hint={auth.hasSavedCredential ? '已保存加密密码；留空表示沿用已保存密码' : '留空则只使用当前任务输入'}><div className="input-with-button"><input type={showPassword ? 'text' : 'password'} value={credentials.password || ''} autoComplete="off" onChange={(event) => setCredentials((previous) => ({ ...previous, password: event.target.value }))} /><button type="button" className="button secondary" aria-label={showPassword ? '隐藏密码' : '显示密码'} onClick={() => setShowPassword((v) => !v)}><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg></button></div></Field>
            {saveCredentialsToggle}
          </div> : <><Field label="私钥内容" hint={auth.hasSavedCredential ? '已保存加密私钥；留空表示沿用已保存私钥' : '可粘贴 OpenSSH 私钥'}><textarea value={credentials.privateKey || ''} rows={4} onChange={(event) => setCredentials((previous) => ({ ...previous, privateKey: event.target.value }))} /></Field><div className="field-with-toggle">
            <Field label="私钥口令（可选）"><div className="input-with-button"><input type={showPassword ? 'text' : 'password'} value={credentials.passphrase || ''} autoComplete="off" onChange={(event) => setCredentials((previous) => ({ ...previous, passphrase: event.target.value }))} /><button type="button" className="button secondary" aria-label={showPassword ? '隐藏密码' : '显示密码'} onClick={() => setShowPassword((v) => !v)}><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg></button></div></Field>
            {saveCredentialsToggle}
          </div></>}
          <Field label="远程发布目录" hint="必须是绝对路径；不同环境的目录必须不同，否则发布会互相覆盖"><input value={server.remotePath} placeholder="/home/mes-sass/mes.bc" onChange={(event) => updateActiveServer((current) => ({ ...current, remotePath: event.target.value }))} /></Field>
          {config.project.type === 'reactNative' && <Field label="APK 下载地址（可选）" hint="APK 对外可访问的完整 URL；发布成功后用于生成下载二维码，取决于服务器 Web 服务配置，需显式填写"><input value={server.downloadUrl || ''} placeholder="http://192.168.1.20:8080/apk/app-release.apk" onChange={(event) => updateActiveServer((current) => ({ ...current, downloadUrl: event.target.value.trim() || undefined }))} /></Field>}
          <Field label="服务器主机指纹" hint="首次测试连接后确认并保存，防止连接到伪装服务器"><div className="input-with-button"><input className="fingerprint-input" value={server.hostFingerprint || ''} placeholder="SHA256:..." onChange={(event) => updateActiveServer((current) => ({ ...current, hostFingerprint: event.target.value || undefined }))} /><button className="button secondary" onClick={() => { if (server.hostFingerprint) { void navigator.clipboard.writeText(server.hostFingerprint); } else { void testSsh(); } }}>{server.hostFingerprint ? <><Icon name="copy" size={13} />复制</> : <><Icon name="shield" size={13} />测试连接</>}</button></div></Field>
          {pendingFingerprint && <div className="fingerprint-confirm"><span>检测到指纹：{pendingFingerprint}</span><button className="button secondary" onClick={() => { updateActiveServer((current) => ({ ...current, hostFingerprint: pendingFingerprint })); setTrustUnknownHost(false); setPendingFingerprint(''); }}>信任并保存此指纹</button></div>}
          <label className="checkbox-row"><input type="checkbox" checked={trustUnknownHost} onChange={(event) => setTrustUnknownHost(event.target.checked)} /><span>本次允许未保存的主机指纹（仅建议首次测试，确认后请保存指纹）</span></label>
        </section>

        <section className="card deploy-card">
          <SectionTitle number="04" title="发布策略与健康检查" subtitle={inplaceDeployment ? '上传包到发布目录内，校验后叠加解压；同名文件会覆盖，旧文件和历史包会保留，健康检查失败无法精确自动回滚。' : '上传 tar.gz，远端校验后以临时目录切换，健康检查失败自动回滚。'} icon="send" />
          {activeEnvironment && <Toggle label="覆盖部署选项（当前环境）" hint="开启后此环境可独立设置保留版本数、健康检查、重启命令与发布确认；关闭则沿用共享配置。" checked={deployOverrideActive} onChange={toggleDeploymentOverride} />}
          <div className="two-columns">
            <Field label="替换策略" hint={activeEnvironment ? '替换策略为共享配置，各环境共用，不单独覆盖' : undefined}><select value={config.deployment.strategy} disabled={Boolean(activeEnvironment)} onChange={(event) => { const strategy = event.target.value as PublicDeployConfig['deployment']['strategy']; updateConfig((previous) => ({ ...previous, deployment: { ...previous.deployment, strategy, keepReleases: strategy === 'inplace' ? Math.max(2, previous.deployment.keepReleases) : previous.deployment.keepReleases } })); }}><option value="replace">安全替换（推荐）</option><option value="atomic">原子切换</option><option value="merge">合并到现有目录</option><option value="inplace">原地解压（叠加解压、保留压缩包）</option></select></Field>
            <Field label={inplaceDeployment ? '保留压缩包个数（含本次）' : '保留历史版本数'}><input type="number" min={inplaceDeployment ? 2 : 0} value={inplaceDeployment ? Math.max(2, deployment.keepReleases) : deployment.keepReleases} onChange={(event) => { const keepReleases = deployment.strategy === 'inplace' ? Math.max(2, Number(event.target.value)) : Number(event.target.value); if (deployOverrideActive) updateDeploymentOverrides((overrides) => ({ ...overrides, keepReleases })); else updateConfig((previous) => ({ ...previous, deployment: { ...previous.deployment, keepReleases } })); }} /></Field>
          </div>
          {config.project.type === 'nextjs' && resolveNextjsOutputMode(config.project) === 'standalone' && <Field label="远程服务重启命令" hint="发布目录切换后通过 SSH 执行，用于重启 Node 服务；例如：cd /srv/app && pm2 restart app。健康检查失败回滚后会再次执行以恢复旧版本">
            <input value={deployment.remoteRestartCommand || ''} placeholder="pm2 restart powercare" onChange={(event) => { const remoteRestartCommand = event.target.value || undefined; if (deployOverrideActive) updateDeploymentOverrides((overrides) => ({ ...overrides, remoteRestartCommand })); else updateConfig((previous) => ({ ...previous, deployment: { ...previous.deployment, remoteRestartCommand } })); }} />
          </Field>}
          <Toggle label="启用发布后健康检查" checked={deployment.healthCheck.enabled} onChange={(checked) => { if (deployOverrideActive) updateDeploymentOverrides((overrides) => ({ ...overrides, healthCheck: { ...(overrides.healthCheck ?? config.deployment.healthCheck), enabled: checked } })); else updateConfig((previous) => ({ ...previous, deployment: { ...previous.deployment, healthCheck: { ...previous.deployment.healthCheck, enabled: checked } } })); }} />
          {deployment.healthCheck.enabled && <>
            <div className="two-columns">
              <Field label="检查 URL"><input value={deployment.healthCheck.url || ''} placeholder="https://example.com/health" onChange={(event) => updateHealthCheck({ url: event.target.value })} /></Field>
              <Field label="预期 HTTP 状态"><input type="number" value={deployment.healthCheck.expectedStatus} onChange={(event) => updateHealthCheck({ expectedStatus: Number(event.target.value) })} /></Field>
            </div>
            <div className="two-columns">
              <Field label="响应关键字（可选，逗号分隔）" hint="响应体必须包含全部关键字（区分大小写）才视为健康"><input value={(deployment.healthCheck.keywords ?? []).join(', ')} placeholder="ok,version" onChange={(event) => { const keywords = event.target.value.split(/[,，]/u).map((item) => item.trim()).filter(Boolean); updateHealthCheck({ keywords: keywords.length ? keywords : undefined }); }} /></Field>
              <Field label="响应正则（可选）" hint="响应体必须匹配该正则；保存与发布时会校验正则可编译"><input value={deployment.healthCheck.pattern || ''} placeholder={'"status"\\s*:\\s*"ok"'} onChange={(event) => updateHealthCheck({ pattern: event.target.value || undefined })} /></Field>
            </div>
            <Field label="额外检查 URL（可选，每行一个）" hint="多个 URL 全部通过才算健康；与上方检查 URL 合并去重后逐个串行校验，任一失败即发布失败"><textarea rows={3} aria-label="额外检查 URL" value={(deployment.healthCheck.urls ?? []).join('\n')} placeholder={'https://example.com/api/health\nhttps://api.example.com/ping'} onChange={(event) => { const urls = event.target.value.split('\n').map((item) => item.trim()).filter(Boolean); updateHealthCheck({ urls: urls.length ? urls : undefined }); }} /></Field>
          </>}
          <Toggle label="发布前需输入配置名称确认" hint="开启后每次点击发布都要完整输入配置名称才会执行；建议正式环境开启，防止误发。可按环境独立覆盖。" checked={Boolean(deployment.requireDeployConfirm)} onChange={(checked) => { const requireDeployConfirm = checked || undefined; if (deployOverrideActive) updateDeploymentOverrides((overrides) => ({ ...overrides, requireDeployConfirm })); else updateConfig((previous) => ({ ...previous, deployment: { ...previous.deployment, requireDeployConfirm } })); }} />
          <Field label="发布说明（可选）" hint="本次更新内容，例如：更新：1. xxx 2. xxx。会随版本固化，回滚列表里可看到每个版本当时填的说明；按配置和环境自动记忆上次内容">
            {deployEnvironmentOptions.length > 1 && <div className="notes-source-row">
              <label className="notes-source-label">说明来源</label>
              <select aria-label="说明来源" value={notesSourceId} onChange={(event) => chooseNotesSource(event.target.value)}>
                <option value="">各环境各自说明</option>
                {deployEnvironmentOptions.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
              </select>
              {notesSourceId && <span className="notes-source-hint">与「{deployEnvironmentOptions.find((item) => item.id === notesSourceId)?.name || notesSourceId}」一致：可修改，发布时应用于所有勾选环境，不写入各环境已保存说明</span>}
            </div>}
            <textarea aria-label="发布说明内容" value={notesSourceId ? syncedNotes : releaseNotes} rows={3} placeholder={'更新：1. 修复xx页面样式\n     2. 新增xx导出功能'} onChange={(event) => { const value = event.target.value; const persist = (environmentId: string): void => { try { localStorage.setItem(environmentNotesKey(config.id, environmentId), value); } catch { /* 忽略存储失败 */ } }; if (notesSourceId) { setSyncedNotes(value); if (notesSourceId === activeEnvironmentId) { setReleaseNotes(value); persist(activeEnvironmentId); } return; } setReleaseNotes(value); persist(activeEnvironmentId); }} />
          </Field>
          <div className="action-row"><button className="button secondary" disabled={busy || !isDirty} onClick={discardChanges}>放弃临时修改</button><button className={`button secondary${isDirty ? ' warning-pulse' : ''}`} disabled={busy} onClick={() => void saveConfig()}>保存配置</button></div>
          {isDirty && <div className="unsaved">● 当前有未保存的临时修改</div>}
        </section>
      </main>

      {view === 'workspace' && <section className="bottom-grid">
        <div className="card progress-card"><div className="card-heading"><div><span className="eyebrow">LIVE</span><h2>执行进度</h2></div>{lastDeploy?.status === 'success' && lastDeploy.configId === config.id && config.project.type === 'reactNative' && server.downloadUrl && <button className="button secondary" onClick={() => void openApkQr(server.downloadUrl!)}><Icon name="qr-code" size={13} />APK 下载二维码</button>}{lastDeploy?.status === 'partialSuccess' && lastDeploy.strategy === 'inplace' && lastDeploy.configId === config.id && <button className="button secondary" title="本次发布健康检查失败且原地解压无法自动回滚；打开回滚弹窗恢复保留的发布包" onClick={() => void openRollbackDialog()}><Icon name="refresh" size={13} />回滚到保留的发布包</button>}{progress && <span className="phase-label">{phaseLabel(progress.phase)}{progress.percent !== undefined ? ` · ${progress.percent}%` : ''}</span>}</div><div className="progress-track" role="progressbar" aria-label="发布进度" aria-valuemin={0} aria-valuemax={100} aria-valuenow={progress?.percent ?? 0}><div className={`progress-value${progress?.phase === 'completed' ? ' is-done' : ''}`} style={{ width: `${progress?.percent || 0}%` }} /></div><div className="log-window" ref={logWindowRef} role="log" aria-label="任务日志" onScroll={(event) => { const element = event.currentTarget; logStickBottomRef.current = element.scrollHeight - element.scrollTop - element.clientHeight < 32; }}>{logs.length ? logs.map((line, index) => {
          const info = parseLogLine(line);
          return <div className={`log-line${info.className}`} key={`${index}-${line}`}>{info.tag && <span className="log-tag">{info.tag}</span>}{info.message}</div>;
        }) : <div className="log-empty"><Icon name="terminal" size={20} /><span>任务日志会显示在这里</span></div>}</div></div>
        <div className="card checklist-card"><div className="card-heading"><div><span className="eyebrow">SAFE FLOW</span><h2>发布检查点</h2></div></div><ChecklistItem ok={Boolean(config.project.directory)} text="项目目录已配置" /><ChecklistItem ok={Boolean(config.project.artifactDirectory)} text="产物目录已配置" /><ChecklistItem ok={inspection.isGitRepository || source.defaultRef === '' || source.refType === 'workspace'} text="分支模式可执行" /><ChecklistItem ok={Boolean(server.host && server.username && server.remotePath)} text={`SSH 目标已配置${activeEnvironment ? `（${activeEnvironment.name}）` : ''}`} /><ChecklistItem ok={Boolean(server.hostFingerprint) || trustUnknownHost} text="主机指纹已确认" /></div>
      </section>}

      {view === 'workspace' && <div className="sticky-execution-bar">
        <div className="stage-stepper">
          {[{ label: '构建' }, { label: '上传' }, { label: '部署' }, { label: '检查' }].map((stage, index) => {
            const stageNum = index + 1;
            const status = getStageStatus(stageNum, progress?.phase);
            return (
              <div key={stage.label} className="stage-step">
                <div className="stage-node">
                  <div className={`stage-dot ${status}`} aria-current={status === 'active' ? 'step' : undefined}>
                    {status === 'completed' ? <Icon name="check" size={13} /> : status === 'failed' ? <Icon name="close" size={12} /> : status === 'pending' ? stageNum : null}
                  </div>
                  <div className={`stage-label ${status}`}>{stage.label}</div>
                </div>
                {index < 3 && <div className={`stage-connector ${status === 'completed' ? 'completed' : ''}`} />}
              </div>
            );
          })}
        </div>
        <div className="execution-actions">
          {deploying && <button className="button danger" onClick={() => void cancelDeploy()}>取消任务</button>}
          {deployEnvironmentOptions.length > 1 && <div className="env-picker">
            <button type="button" className="button secondary env-picker-trigger" aria-haspopup="listbox" aria-expanded={deployEnvPickerOpen} disabled={busy || deploying} title="选择本次发布的目标环境（可多选，按顺序串行发布）" onClick={() => setDeployEnvPickerOpen((v) => !v)}>
              <Icon name="git-branch" size={13} />
              <span className="env-picker-label">{deployTargetLabel}</span>
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M6 9l6 6 6-6" /></svg>
            </button>
            {deployEnvPickerOpen && <div className="env-picker-dropdown" role="listbox" aria-label="发布环境多选" onKeyDown={(event) => { if (event.key === 'Escape') setDeployEnvPickerOpen(false); }}>
              {deployEnvironmentOptions.map((item) => (
                <label key={item.id} className="env-picker-item">
                  <input type="checkbox" checked={deployTargetIds.includes(item.id)} disabled={busy || deploying} onChange={() => toggleDeployEnvironment(item.id)} />
                  <span>{item.name}</span>
                </label>
              ))}
            </div>}
          </div>}
          <button className="button secondary" disabled={busy || deploying} title="把远端发布目录切换回保留的历史版本（数据以远端实际保留内容为准）" onClick={() => void openRollbackDialog()}><Icon name="refresh" size={13} />回滚到历史版本</button>
          <button className="button secondary" disabled={busy || deploying} title="查看当前线上版本到目标版本之间的提交列表" onClick={() => void openPreview()}><Icon name="git-branch" size={13} />预览发布内容</button>
          <button className="button secondary" disabled={busy || deploying} title="查看本机的发布记录（状态、耗时与过程日志，只读）" onClick={() => void openHistoryDialog()}><Icon name="terminal" size={13} />发布历史</button>
          {usesCurrentWorkspace && <label className={`skip-build-toggle${skipBuild ? ' checked' : ''}`} title="不安装依赖、不执行构建命令，直接把项目里现有的构建产物打包上传发布；仅本次生效，不会写入配置文件。需要先把本地代码构建好。">
            <input type="checkbox" checked={skipBuild} disabled={busy || deploying} onChange={(event) => setSkipBuild(event.target.checked)} />
            <span>跳过构建</span>
          </label>}
          <button className="button primary" disabled={busy} onClick={() => startDeploy()}><Icon name="send" size={14} />{deploying ? '任务执行中…' : skipBuildActive ? '跳过构建并发布' : '开始构建并发布'}</button>
        </div>
      </div>}

      {appSettingsOpen && appSettings && updateStatus && <AppSettingsModal
        settings={appSettings}
        status={updateStatus}
        onSave={(settings) => saveAppSettings(settings)}
        onCheck={() => void checkUpdate()}
        onInstall={() => void installUpdate()}
        onClose={() => setAppSettingsOpen(false)}
      />}

      {historyDialog && <HistoryModal state={historyDialog} onClose={() => setHistoryDialog(undefined)} onRefresh={() => void openHistoryDialog()} />}

      {deployConfirmDialog && config && <div className="modal-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget && !busy && !deploying) setDeployConfirmDialog(undefined); }} onKeyDown={(event) => { if (event.key === 'Escape' && !busy && !deploying) setDeployConfirmDialog(undefined); trapModalTab(event); }}>
        <div className="modal-card" role="dialog" aria-modal="true" aria-labelledby="deploy-confirm-dialog-title">
          <div className="card-heading">
            <div><span className="eyebrow">CONFIRM</span><h2 id="deploy-confirm-dialog-title">确认发布</h2></div>
          </div>
          <p className="modal-message">以下目标环境已开启发布确认（{deployConfirmEnvironmentNames.join('、')}）。请核对目标信息，并完整输入配置名称后才能执行发布。</p>
          <ul className="deploy-confirm-list">
            <li><span>配置</span><strong>{config.displayName}</strong></li>
            <li><span>环境</span><strong>{deployTargetIds.map((id) => deployEnvironmentOptions.find((item) => item.id === id)?.name || id).join('、')}{deployTargetIds.length > 1 && '（按顺序依次发布；失败继续后续环境，说明与凭据按各环境已保存内容使用）'}</strong></li>
            <li><span>需确认环境</span><strong>{deployConfirmEnvironmentNames.join('、')}</strong></li>
            <li><span>发布目标</span><strong>{source.refType === 'workspace' ? '当前工作区' : source.defaultRef || '当前分支'}</strong></li>
            {deployConfirmTargets.map((item) => (
              <li key={item.id}><span>{item.name} 服务器</span><strong>{item.server.host}:{item.server.port} · {item.server.remotePath || '（未填写远程目录）'}</strong></li>
            ))}
          </ul>
          <form onSubmit={(event) => { event.preventDefault(); confirmDeploy(); }}>
            <div className="field modal-field">
              <span className="field-label">输入「{config.displayName}」以确认</span>
              <input autoFocus value={deployConfirmDialog.value} autoComplete="off" placeholder={config.displayName} onChange={(event) => setDeployConfirmDialog((previous) => previous ? { value: event.target.value } : previous)} onKeyDown={(event) => { if (event.key === 'Escape' && !busy && !deploying) setDeployConfirmDialog(undefined); }} />
            </div>
            <div className="action-row modal-actions">
              <button type="button" className="button secondary" disabled={busy || deploying} onClick={() => setDeployConfirmDialog(undefined)}>取消</button>
              <button type="submit" className="button primary" disabled={busy || deploying || deployConfirmDialog.value !== config.displayName}>确认发布</button>
            </div>
          </form>
        </div>
      </div>}

      {previewDialog && config && <div className="modal-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget && !previewDialog.loading) setPreviewDialog(undefined); }} onKeyDown={(event) => { if (event.key === 'Escape' && !previewDialog.loading) setPreviewDialog(undefined); trapModalTab(event); }}>
        <div className="modal-card modal-wide" role="dialog" aria-modal="true" aria-labelledby="deploy-preview-dialog-title">
          <div className="card-heading">
            <div><span className="eyebrow">REVIEW</span><h2 id="deploy-preview-dialog-title">预览发布内容</h2></div>
          </div>
          {previewDialog.loading && <div className="loading preview-loading"><span className="loading-spinner" aria-hidden="true" /><span>正在读取远端当前版本并对比提交…</span></div>}
          {!previewDialog.loading && previewDialog.error && <p className="modal-message preview-error">{previewDialog.error}</p>}
          {!previewDialog.loading && !previewDialog.error && <>
            <p className="modal-message">
              {previewDialog.current?.commit
                ? <>当前线上版本 <strong className="commit-hash">{previewDialog.current.commit.slice(0, 8)}</strong>{previewDialog.current.branch && <>（{previewDialog.current.branch}）</>}，目标版本 <strong className="commit-hash">{previewDialog.target?.commit.slice(0, 8)}</strong>（{previewDialog.target?.name}）：以下提交将被发布。</>
                : <>无法获取当前线上版本（完成一次成功发布后可用）。目标版本 <strong className="commit-hash">{previewDialog.target?.commit.slice(0, 8)}</strong>（{previewDialog.target?.name}）。</>}
            </p>
            {previewDialog.dirty && config.source.includeUncommittedChanges && <p className="modal-message preview-warning">当前工作区有未提交修改，且配置允许带入发布；下方列表不含这部分内容。</p>}
            {previewDialog.commits && previewDialog.commits.length > 0 && <div className="preview-commit-list">
              {previewDialog.commits.map((commit) => <div className="preview-commit" key={commit.fullHash}>
                <span className="commit-hash">{commit.shortHash}</span>
                <span className="commit-subject">{commit.subject}</span>
                <span className="commit-meta">{commit.author} · {commit.date.slice(0, 10)}</span>
              </div>)}
            </div>}
            {previewDialog.commits && previewDialog.commits.length === 0 && previewDialog.current?.commit && <p className="modal-message">目标版本与当前线上一致，没有新增提交。</p>}
            <div className="action-row modal-actions">
              <button type="button" className="button primary" onClick={() => setPreviewDialog(undefined)}>知道了</button>
            </div>
          </>}
        </div>
      </div>}

      {rollbackDialog && config && <div className="modal-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget && !rollbackDialog.loading && !rollbackDialog.rollingReleaseId) setRollbackDialog(undefined); }} onKeyDown={(event) => { if (event.key === 'Escape' && !rollbackDialog.loading && !rollbackDialog.rollingReleaseId) setRollbackDialog(undefined); trapModalTab(event); }}>
        <div className="modal-card modal-wide" role="dialog" aria-modal="true" aria-labelledby="rollback-dialog-title">
          <div className="card-heading">
            <div><span className="eyebrow">ROLLBACK</span><h2 id="rollback-dialog-title">回滚到历史版本</h2></div>
          </div>
          {rollbackDialog.loading && <div className="loading preview-loading"><span className="loading-spinner" aria-hidden="true" /><span>正在读取远端保留的历史版本…</span></div>}
          {!rollbackDialog.loading && rollbackDialog.error && <p className="modal-message preview-error">{rollbackDialog.error}</p>}
          {!rollbackDialog.loading && !rollbackDialog.error && rollbackDialog.result && <>
            {rollbackDialog.result.mode === 'versioned' && <p className="modal-message">远端保留的历史版本如下（按时间倒序）。切换会原子替换发布目录的符号链接，当前线上版本会继续保留，可再次回滚。</p>}
            {rollbackDialog.result.mode === 'inplace' && <p className="modal-message">远端为原地解压部署，保留的历史包如下。回滚会把选中的历史包叠加解压回发布目录（同名文件覆盖、旧文件保留，与该策略的发布语义一致）；此过程没有目录快照，若中断可能出现新旧混合状态，请回滚后核对页面。</p>}
            {rollbackDialog.result.mode === 'none' && <p className="modal-message">远端没有保留可回滚的内容（既没有版本目录，也没有历史包）。首次成功发布后这里会显示历史版本。</p>}
            {(rollbackDialog.result.mode === 'versioned' || rollbackDialog.result.mode === 'inplace') && rollbackDialog.result.releases.length > 0 && <div className="rollback-release-list">
              {(() => {
                const currentVersionCommit = rollbackDialog.result?.current?.commit?.trim().toLowerCase()
                  || rollbackDialog.result?.releases.find((release) => release.active)?.commit?.trim().toLowerCase() || '';
                return rollbackDialog.result.releases.map((release) => <div className="rollback-release" key={release.releaseId}>
                <div className="rollback-release-body">
                  <div className="rollback-release-main">
                    <span className="commit-hash">{displayReleaseId(release)}</span>
                    {release.active && <span className="rollback-badge">当前版本</span>}
                    {release.commit && <span className="commit-meta">commit {release.commit.slice(0, 8)}</span>}
                    {release.branch && <span className="commit-meta">{release.branch}</span>}
                    {release.sha256 && <span className="commit-meta" title={release.sha256}>SHA-256 {release.sha256.slice(0, 8)}</span>}
                    {release.mtime && <span className="commit-meta">{new Date(release.mtime * 1000).toLocaleString()}</span>}
                  </div>
                  {release.releaseNotes
                    ? <div className="rollback-notes">{release.releaseNotes}</div>
                    : <div className="rollback-notes empty">无发布说明（该版本发布时未填写或发布自旧版本程序）</div>}
                </div>
                <div className="rollback-release-actions">
                  {release.active
                    ? null
                    : rollbackDialog.pendingReleaseId === release.releaseId
                      ? <>
                        <button type="button" className="button danger" disabled={Boolean(rollbackDialog.rollingReleaseId)} onClick={() => void confirmRollback(release.releaseId, release.kind)}>{rollbackDialog.rollingReleaseId === release.releaseId ? '回滚中…' : '确认回滚'}</button>
                        <button type="button" className="button secondary" disabled={Boolean(rollbackDialog.rollingReleaseId)} onClick={() => setRollbackDialog((previous) => previous ? { ...previous, pendingReleaseId: undefined } : previous)}>取消</button>
                      </>
                      : <>
                        {release.commit && currentVersionCommit && release.commit.toLowerCase() !== currentVersionCommit && <button type="button" className="button secondary" disabled={Boolean(rollbackDialog.rollingReleaseId)} title="查看该版本与当前线上版本之间的提交列表（需要本地仓库仍保留这些提交）" onClick={() => void compareReleaseVersions(release.releaseId, release.commit!.toLowerCase(), currentVersionCommit)}>对比提交</button>}
                        <button type="button" className="button secondary" disabled={Boolean(rollbackDialog.rollingReleaseId)} onClick={() => setRollbackDialog((previous) => previous ? { ...previous, pendingReleaseId: release.releaseId } : previous)}>切换到此版本</button>
                      </>}
                </div>
              </div>);
              })()}
            </div>}
            {rollbackDialog.versionDiff && <div className="rollback-diff">
              <div className="rollback-diff-title">提交对比：{rollbackDialog.versionDiff.releaseId} → 当前版本</div>
              {rollbackDialog.versionDiff.loading && <div className="loading preview-loading"><span className="loading-spinner" aria-hidden="true" /><span>正在读取提交列表…</span></div>}
              {rollbackDialog.versionDiff.error && <p className="modal-message preview-error">{rollbackDialog.versionDiff.error}</p>}
              {rollbackDialog.versionDiff.commits && (rollbackDialog.versionDiff.commits.length
                ? <ul className="rollback-diff-list">{rollbackDialog.versionDiff.commits.map((commit) => <li key={commit.fullHash}><span className="commit-hash">{commit.shortHash}</span><span className="rollback-diff-subject">{commit.subject}</span><span className="commit-meta">{commit.author}</span></li>)}</ul>
                : <p className="modal-message">两个版本之间没有提交差异（同一提交重复发布）。</p>)}
            </div>}
            {(rollbackDialog.result.mode === 'versioned' || rollbackDialog.result.mode === 'inplace') && rollbackDialog.result.releases.length === 0 && <p className="modal-message">远端还没有保留任何版本，发布成功后这里会显示历史版本。</p>}
            <div className="action-row modal-actions">
              <button type="button" className="button secondary" disabled={Boolean(rollbackDialog.rollingReleaseId)} onClick={() => void openRollbackDialog()}>刷新</button>
              <button type="button" className="button primary" disabled={Boolean(rollbackDialog.rollingReleaseId)} onClick={() => setRollbackDialog(undefined)}>关闭</button>
            </div>
          </>}
        </div>
      </div>}

      {apkQrDialog && <div className="modal-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) setApkQrDialog(undefined); }} onKeyDown={(event) => { if (event.key === 'Escape') setApkQrDialog(undefined); trapModalTab(event); }}>
        <div className="modal-card modal-wide" role="dialog" aria-modal="true" aria-labelledby="apk-qr-dialog-title">
          <div className="card-heading">
            <div><span className="eyebrow">DISTRIBUTE</span><h2 id="apk-qr-dialog-title">APK 下载二维码</h2></div>
          </div>
          <div className="qr-image-wrap"><img src={apkQrDialog.dataUrl} alt="APK 下载二维码" width={220} height={220} /></div>
          <p className="modal-message qr-url">{apkQrDialog.url}</p>
          <div className="action-row modal-actions">
            <button type="button" className="button secondary" onClick={() => void navigator.clipboard.writeText(apkQrDialog.url)}><Icon name="copy" size={13} />复制链接</button>
            <a className="button secondary" href={apkQrDialog.dataUrl} download="apk-download-qr.png">保存 PNG</a>
            <button type="button" className="button primary" onClick={() => setApkQrDialog(undefined)}>关闭</button>
          </div>
        </div>
      </div>}

      {nameDialog && <div className="modal-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget && !busy) setNameDialog(undefined); }} onKeyDown={(event) => { if (event.key === 'Escape' && !busy) setNameDialog(undefined); trapModalTab(event); }}>
        <div className="modal-card" role="dialog" aria-modal="true" aria-labelledby="name-dialog-title">
          <div className="card-heading">
            <div><span className="eyebrow">CONFIG</span><h2 id="name-dialog-title">{nameDialog.mode === 'create' ? '新增配置文件' : '复制配置文件'}</h2></div>
          </div>
          <form onSubmit={(event) => { event.preventDefault(); void submitNameDialog(); }}>
            <label className="field modal-field">
              <span className="field-label">配置名称<HintIcon tip="名称会用于配置文件和顶部选择器，留空将使用默认名称。" /></span>
              <input autoFocus value={nameDialog.value} placeholder="例如 MES 测试环境" onChange={(event) => setNameDialog((previous) => previous ? { ...previous, value: event.target.value } : previous)} onKeyDown={(event) => { if (event.key === 'Escape' && !busy) setNameDialog(undefined); }} />
            </label>
            <div className="action-row modal-actions">
              <button type="button" className="button secondary" disabled={busy} onClick={() => setNameDialog(undefined)}>取消</button>
              <button type="submit" className="button primary" disabled={busy}>{busy ? '处理中…' : '确认'}</button>
            </div>
          </form>
        </div>
      </div>}

      {jsonImportDialog && <div className="modal-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget && !busy) setJsonImportDialog(undefined); }} onKeyDown={(event) => { if (event.key === 'Escape' && !busy) setJsonImportDialog(undefined); trapModalTab(event); }}>
        <div className="modal-card modal-wide" role="dialog" aria-modal="true" aria-labelledby="json-import-dialog-title">
          <div className="card-heading">
            <div><span className="eyebrow">IMPORT JSON</span><h2 id="json-import-dialog-title">导入 JSON 配置</h2></div>
          </div>
          <p className="modal-message">粘贴一份配置 JSON（可使用「复制 JSON 配置」获得），导入后会保存为一个新配置文件，不会覆盖现有配置。</p>
          <form onSubmit={(event) => { event.preventDefault(); void submitJsonImport(); }}>
            <div className="field modal-field">
              <span className="field-label">配置 JSON 内容</span>
              <textarea autoFocus value={jsonImportDialog.value} rows={12} className="json-textarea" spellCheck={false} placeholder='在此粘贴配置 JSON，例如 { "id": "mes-web", "displayName": "MES 测试环境", ... }' onChange={(event) => setJsonImportDialog((previous) => previous ? { value: event.target.value } : previous)} onKeyDown={(event) => { if (event.key === 'Escape' && !busy) setJsonImportDialog(undefined); }} />
            </div>
            <div className="action-row modal-actions">
              <button type="button" className="button secondary" disabled={busy} onClick={() => void pasteClipboardJson()}>从剪贴板粘贴</button>
              <span style={{ flex: 1 }} />
              <button type="button" className="button secondary" disabled={busy} onClick={() => setJsonImportDialog(undefined)}>取消</button>
              <button type="submit" className="button primary" disabled={busy || !jsonImportDialog.value.trim()}>{busy ? '导入中…' : '导入'}</button>
            </div>
          </form>
        </div>
      </div>}

      {confirmDialog && <div className="modal-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget && !busy) setConfirmDialog(undefined); }} onKeyDown={(event) => { if (event.key === 'Escape' && !busy) setConfirmDialog(undefined); trapModalTab(event); }}>
        <div className="modal-card" role="dialog" aria-modal="true" aria-labelledby="confirm-dialog-title">
          <div className="card-heading">
            <div><span className="eyebrow">{confirmDialog.mode === 'delete' ? 'DELETE CONFIG' : confirmDialog.mode === 'discard-recovery' ? 'DISCARD RECOVERY' : confirmDialog.mode === 'overwrite-corrupt' ? 'OVERWRITE CONFIG' : 'UNSAVED CHANGES'}</span><h2 id="confirm-dialog-title">{confirmDialog.mode === 'discard' ? '放弃临时修改？' : confirmDialog.mode === 'switch' ? '切换配置文件？' : confirmDialog.mode === 'discard-recovery' ? '清除恢复任务？' : confirmDialog.mode === 'overwrite-corrupt' ? '覆盖损坏的配置？' : '删除配置文件？'}</h2></div>
          </div>
          <p className="modal-message">{confirmDialog.mode === 'discard' ? '当前界面的修改尚未保存，确认重新读取配置文件吗？' : confirmDialog.mode === 'switch' ? '切换后会放弃当前界面的临时修改，确认继续吗？' : confirmDialog.mode === 'discard-recovery' ? `将删除“${confirmDialog.branchLabel}”的恢复日志和会话备份文件，本地分支与产物保持当前样子、不再自动恢复，确认清除吗？` : confirmDialog.mode === 'overwrite-corrupt' ? '已保存的配置文件无法解析。确认覆盖会用当前界面内容写入，并先把原文件备份为 .corrupt-<时间戳>.bak，原文件不会被静默覆盖。' : `配置“${confirmDialog.displayName}”及其本地配置文件将被删除，且无法通过本工具恢复，确认继续吗？`}</p>
          <div className="action-row modal-actions">
            <button type="button" className="button secondary" disabled={busy} autoFocus onClick={() => setConfirmDialog(undefined)}>取消</button>
            <button type="button" className={confirmDialog.mode === 'delete' || confirmDialog.mode === 'discard-recovery' || confirmDialog.mode === 'overwrite-corrupt' ? 'button danger' : 'button primary'} disabled={busy} onClick={() => void submitConfirmDialog()}>{confirmDialog.mode === 'delete' ? '删除' : confirmDialog.mode === 'discard-recovery' ? '清除' : confirmDialog.mode === 'overwrite-corrupt' ? '确认覆盖' : '确认'}</button>
          </div>
        </div>
      </div>}

      {deployConflicts && <DeployConflictModal
        conflicts={deployConflicts}
        onCancel={() => setDeployConflicts(undefined)}
        onStopThenPublish={() => { setDeployConflicts(undefined); void runDeploy({ stopConflictingDevServers: true }); }}
        onForceIgnore={() => { setDeployConflicts(undefined); void runDeploy({ forceIgnoreDevServer: true }); }}
      />}
      <CommandPalette open={paletteOpen} onClose={() => setPaletteOpen(false)} commands={paletteCommands} />
      <BundleModal open={bundleModal.open} initialTab={bundleModal.tab} projects={workbenchProjects} onClose={() => setBundleModal((current) => ({ ...current, open: false }))} onNotice={(kind, text) => setNotice({ kind, text })} onImported={() => { void window.feDeployer.projects.list().then((records) => setWorkbenchProjects(records)).catch(() => undefined); }} />
      </div>
    </div>
  );
}

function SectionTitle({ number, title, subtitle, icon }: { number: string; title: string; subtitle: string; icon?: IconName }): JSX.Element {
  return <div className="section-title"><span className="section-number">{number}</span><div><h2>{title}</h2><p>{subtitle}</p></div>{icon && <span className="section-icon" aria-hidden="true"><Icon name={icon} size={15} /></span>}</div>;
}

function Field({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }): JSX.Element {
  return <label className="field"><span className="field-label">{label}{hint && <HintIcon tip={hint} />}</span>{children}</label>;
}

/** label 右侧的感叹号图标，悬停或键盘聚焦时以气泡显示字段说明。 */
function HintIcon({ tip }: { tip: string }): JSX.Element {
  return <span
    className="field-hint-icon"
    data-tip={tip}
    role="img"
    aria-label={`提示：${tip}`}
    tabIndex={0}
    onClick={(event) => {
      // 图标常位于 <label> 内部，阻止点击冒泡触发所在行的输入框/开关。
      event.preventDefault();
      event.stopPropagation();
    }}
  ><Icon name="alert-circle" size={13} /></span>;
}

function CommandEditor({ command, onChange, disabled }: { command: { program: string; args: string[] }; onChange: (value: { program: string; args: string[] }) => void; disabled?: boolean }): JSX.Element {
  return <div className="command-editor"><input value={command.program} disabled={disabled} onChange={(event) => onChange({ ...command, program: event.target.value })} title="可执行程序，例如 npm" /><input value={command.args.join(' ')} disabled={disabled} placeholder="参数，例如 run build" onChange={(event) => onChange({ ...command, args: splitArgs(event.target.value) })} title="程序参数" /></div>;
}

function Toggle({ label, hint, checked, disabled = false, onChange }: { label: string; hint?: string; checked: boolean; disabled?: boolean; onChange: (value: boolean) => void }): JSX.Element {
  return <label className={`toggle-row${disabled ? ' disabled' : ''}`}><input type="checkbox" role="switch" aria-checked={checked} checked={checked} disabled={disabled} onChange={(event) => onChange(event.target.checked)} /><span className="switch" /><span>{label}</span>{hint && <HintIcon tip={hint} />}</label>;
}

function StatusPill({ ok, text }: { ok: boolean; text: string }): JSX.Element {
  return <span className={`status-pill ${ok ? 'ok' : 'not-ok'}`}><span />{text}</span>;
}

function ChecklistItem({ ok, text }: { ok: boolean; text: string }): JSX.Element {
  return <div className={`check-item${ok ? ' is-ok' : ''}`}><span className={ok ? 'check ok' : 'check'} aria-hidden="true">{ok ? <Icon name="check" size={11} /> : <Icon name="alert" size={11} />}</span>{text}</div>;
}

/** 回滚列表的版本显示名：原地包剥离 fe-deployer 前缀和时间戳，长 id 截短。 */
function displayReleaseId(release: { releaseId: string; kind: 'release' | 'package' }): string {
  const id = release.kind === 'package'
    ? release.releaseId.replace(/^fe-deployer-/u, '').replace(/-\d{13}$/u, '')
    : release.releaseId;
  return id.length > 19 ? `${id.slice(0, 16)}…` : id;
}

function phaseLabel(phase: DeployProgress['phase']): string {  const labels: Partial<Record<DeployProgress['phase'], string>> = { validating: '参数校验', 'recording-state': '记录本地状态', fetching: '获取远端更新', 'switching-branch': '切换分支', 'backing-up-artifact': '暂存旧产物', installing: '安装依赖', building: '构建项目', packaging: '打包产物', 'restoring-local': '恢复本地', connecting: '连接 SSH', uploading: '上传产物', deploying: '切换远程目录', 'health-checking': '健康检查', 'rolling-back': '远程回滚', completed: '已完成', failed: '失败', cancelled: '已取消' };
  return labels[phase] || phase;
}

type IconName = 'folder' | 'git-branch' | 'server' | 'send' | 'shield' | 'check' | 'close' | 'check-circle' | 'alert-circle' | 'alert' | 'info' | 'terminal' | 'copy' | 'refresh' | 'chevron-down' | 'download' | 'qr-code';

const ICONS: Record<IconName, JSX.Element> = {
  folder: <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />,
  'git-branch': <><line x1="6" y1="3" x2="6" y2="15" /><circle cx="18" cy="6" r="3" /><circle cx="6" cy="18" r="3" /><path d="M18 9a9 9 0 0 1-9 9" /></>,
  server: <><rect x="2" y="3" width="20" height="7" rx="2" /><rect x="2" y="14" width="20" height="7" rx="2" /><line x1="6" y1="6.5" x2="6.01" y2="6.5" /><line x1="6" y1="17.5" x2="6.01" y2="17.5" /></>,
  send: <><path d="M22 2 11 13" /><path d="M22 2 15 22l-4-9-9-4z" /></>,
  shield: <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />,
  check: <path d="M20 6 9 17l-5-5" />,
  close: <path d="M18 6 6 18M6 6l12 12" />,
  'check-circle': <><circle cx="12" cy="12" r="9" /><path d="m8.5 12 2.5 2.5 5-5" /></>,
  'alert-circle': <><circle cx="12" cy="12" r="9" /><path d="M12 8v4" /><path d="M12 16h.01" /></>,
  info: <><circle cx="12" cy="12" r="9" /><path d="M12 16v-4" /><path d="M12 8h.01" /></>,
  terminal: <><path d="m4 17 6-5-6-5" /><path d="M12 19h8" /></>,
  copy: <><rect x="9" y="9" width="12" height="12" rx="2" /><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" /></>,
  refresh: <><path d="M21 12a9 9 0 1 1-2.64-6.36" /><path d="M21 3v6h-6" /></>,
  'chevron-down': <path d="m6 9 6 6 6-6" />,
  alert: <><path d="M12 8v5" /><path d="M12 16.5h.01" /></>,
  download: <><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" /><path d="m7 10 5 5 5-5" /><path d="M12 15V3" /></>,
  'qr-code': <><rect x="3" y="3" width="7" height="7" rx="1" /><rect x="14" y="3" width="7" height="7" rx="1" /><rect x="3" y="14" width="7" height="7" rx="1" /><path d="M14 14h3v3h-3z" /><path d="M21 14v.01" /><path d="M14 21v.01" /><path d="M17 17h4" /><path d="M21 21h-3" /></>,
};

function Icon({ name, size = 16, className }: { name: IconName; size?: number; className?: string }): JSX.Element {
  return <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{ICONS[name]}</svg>;
}

const NOTICE_ICON: Record<Notice['kind'], IconName> = { success: 'check-circle', error: 'alert-circle', warning: 'alert-circle', info: 'info' };

const LOG_PHASE_CLASS: Partial<Record<DeployProgress['phase'], string>> = {
  validating: 'log-build', 'recording-state': 'log-build', fetching: 'log-build', 'switching-branch': 'log-build',
  'backing-up-artifact': 'log-build', installing: 'log-build', building: 'log-build', packaging: 'log-build', 'restoring-local': 'log-build',
  connecting: 'log-upload', uploading: 'log-upload',
  deploying: 'log-deploy',
  'health-checking': 'log-check',
  'rolling-back': 'log-error', failed: 'log-error',
  cancelled: 'log-warn',
  completed: 'log-done',
};

function parseLogLine(line: string): { tag: string; message: string; className: string } {
  const match = /^\[([a-z-]+)\]\s?(.*)$/i.exec(line);
  if (!match) return { tag: '', message: line, className: '' };
  const tag = match[1] ?? '';
  const message = match[2] ?? '';
  const group = (LOG_PHASE_CLASS as Record<string, string | undefined>)[tag];
  return { tag, message, className: group ? ` ${group}` : '' };
}

const FOCUSABLE_SELECTOR = 'button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [href]';

function trapModalTab(event: React.KeyboardEvent<HTMLDivElement>): void {
  if (event.key !== 'Tab') return;
  const container = event.currentTarget;
  const focusable = Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
  if (!focusable.length) return;
  const first = focusable[0] as HTMLElement;
  const last = focusable[focusable.length - 1] as HTMLElement;
  const active = document.activeElement;
  if (event.shiftKey && (active === first || !(active instanceof Node) || !container.contains(active))) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && active === last) {
    event.preventDefault();
    first.focus();
  }
}

async function inspectProject(directory: string, setInspection: (value: ProjectInspection) => void, setNotice: (value: Notice) => void): Promise<void> {
  try {
    setInspection(await window.feDeployer.project.inspect(directory));
  } catch (error) {
    setNotice({ kind: 'error', text: getErrorMessage(error) });
  }
}

function splitArgs(value: string): string[] {
  const matches = value.match(/(?:[^\s"]+|"[^"]*")+/gu) || [];
  return matches.map((item) => item.replace(/^"|"$/g, ''));
}

/** 发布说明的 localStorage 记忆 key：按配置 + 环境隔离（默认环境不带环境后缀）。 */
function environmentNotesKey(configId: string, environmentId: string): string {
  return environmentId === DEFAULT_ENVIRONMENT_ID
    ? `fe-deployer.notes.${configId}`
    : `fe-deployer.notes.${configId}.${environmentId}`;
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
