import type {
  ConfigSummary,
  DeployPreview,
  DeployCommit,
  GitRef,
  GitStatus,
  ProjectInspection,
  PublicDeployConfig,
  RecoverySession,
  RemoteReleasesResult,
  RuntimeCredentials,
  DeploymentHistoryRecord,
  BranchMonitorStatus,
  BranchMonitorCheckRecord,
} from './config-types';
import type { DashboardOverview, DashboardRemoteRefreshResult } from './dashboard-types';
import type { TaskQueueEntry } from './task-queue-types';
import type { DevServerInstance, StartDevServerRequest } from './dev-server-types';
import type { ListeningPortInfo, LauncherId, LauncherInfo } from './module-types';
import type { PublicProjectRecord, ProjectRecordInput, DevCommandEnvUpdates, ProjectSaveOptions, ProjectSuggestion, ScanCandidate } from './project-types';
import type { PublicVaultEntry, VaultEntryInput, VaultSaveOptions } from './vault-types';
import type { BundleExportOptions, BundleExportSummary, BundleImportOptions, BundleImportPreview, BundleImportResult, BundlePayload } from './bundle-types';
import type {
  AppSettings,
  AppSettingsInput,
  UpdateStatus,
} from './update-types';

export interface SaveConfigRequest {
  config: PublicDeployConfig;
  credentials?: RuntimeCredentials;
  /** 本次输入凭据归属的环境 id（当前编辑环境）；缺省或 'default' 表示默认环境（顶层 server）。 */
  environmentId?: string;
  /** 已存配置文件损坏时，用户明确确认覆盖后由主进程先备份 .corrupt-*.bak 再写入。 */
  overwriteCorrupt?: boolean;
}

export interface DeployRequest {
  config: PublicDeployConfig;
  credentials?: RuntimeCredentials;
  trustUnknownHost?: boolean;
  /** 用户手填的更新说明，随本次发布固化到远端 manifest 与本地历史。 */
  releaseNotes?: string;
  /**
   * 本次输入凭据归属的环境 id（单配置多环境）；缺省或 'default' 表示默认环境。
   * 多环境发布（environmentIds 传多个）时仅该环境使用本次输入的凭据，其余环境用各自已保存凭据。
   */
  environmentId?: string;
  /** 多环境发布：按顺序依次发布的环境 id 列表（可含 'default'）；缺省时按 environmentId 单环境发布。 */
  environmentIds?: string[];
  /** 多环境发布：各环境各自的发布说明（缺省的环境不带说明）。 */
  releaseNotesByEnvironment?: Record<string, string>;
  /**
   * 一次性跳过构建：不切分支、不装依赖、不执行构建命令，
   * 直接校验并打包项目里现有的构建产物发布；仅在本次任务生效，不写入配置。
   */
  skipBuild?: boolean;
  /** 工作台冲突门禁：同目录托管 Dev Server 运行中时，忽略冲突强制继续。 */
  forceIgnoreDevServer?: boolean;
  /** 工作台冲突门禁：先停止冲突的托管服务再发布。 */
  stopConflictingDevServers?: boolean;
}

/** deploy:start 的返回：多环境发布时额外携带逐环境结果。 */
export type DeployStartResult = import('./config-types').DeploymentResult & {
  /** 多环境发布（environmentIds 传入多个环境）时的逐环境发布结果；单环境发布无此字段。 */
  environmentResults?: import('./config-types').DeploymentResult[];
};

/** deploy:start 的冲突响应：项目目录存在运行中的托管 Dev Server，等待用户选择处理方式。 */
export interface DeployConflictResponse {
  status: 'conflict';
  conflicts: DevServerInstance[];
}

export type DeployStartOutcome = DeployStartResult | DeployConflictResponse;

export interface FeDeployerApi {
  branchMonitor: {
    getStatus(): Promise<BranchMonitorStatus[]>;
    getHistory(configId: string): Promise<BranchMonitorCheckRecord[]>;
    checkNow(configId: string): Promise<BranchMonitorCheckRecord | undefined>;
    resolve(configId: string, action: 'publish' | 'later' | 'disable', releaseNotes?: string, confirmation?: string): Promise<void>;
    onUpdate(listener: (status: BranchMonitorStatus) => void): () => void;
    onCheck(listener: (record: BranchMonitorCheckRecord) => void): () => void;
    /** 点击监听相关系统通知后，主进程要求界面定位到对应配置的更新弹窗。 */
    onNavigate(listener: (target: { configId: string; pendingCommit: string }) => void): () => void;
  };
  config: {
    list(): Promise<ConfigSummary[]>;
    load(id: string): Promise<PublicDeployConfig>;
    create(displayName?: string): Promise<PublicDeployConfig>;
    duplicate(id: string, displayName?: string): Promise<PublicDeployConfig>;
    delete(id: string): Promise<void>;
    importFile(filePath: string, requestedId?: string): Promise<PublicDeployConfig>;
    /** 将粘贴的 JSON 文本导入为新配置文件；校验失败会抛出用户可读的错误。 */
    importJson(raw: string, requestedId?: string): Promise<PublicDeployConfig>;
    save(request: SaveConfigRequest): Promise<PublicDeployConfig>;
  };
  dialog: {
    chooseDirectory(defaultPath?: string): Promise<string | undefined>;
    chooseFile(): Promise<string | undefined>;
  };
  project: {
    inspect(directory: string): Promise<ProjectInspection>;
  };
  git: {
    status(directory: string): Promise<GitStatus>;
    refs(directory: string, remote?: string): Promise<GitRef[]>;
  };
  ssh: {
    test(config: PublicDeployConfig, credentials?: RuntimeCredentials, trustUnknownHost?: boolean, environmentId?: string): Promise<{
      ok: boolean;
      fingerprint?: string;
      message: string;
      capabilities: string[];
    }>;
  };
  deploy: {
    start(request: DeployRequest): Promise<DeployStartOutcome>;
    cancel(): Promise<void>;
    onProgress(listener: (progress: import('./config-types').DeployProgress) => void): () => void;
    /** 发布内容预览：只读远端 current 指针并做本地 git log 对比。 */
    preview(config: PublicDeployConfig, credentials?: RuntimeCredentials, trustUnknownHost?: boolean, environmentId?: string): Promise<DeployPreview>;
    /** 列出远端保留的历史版本（一键回滚数据源，只读）。 */
    remoteReleases(config: PublicDeployConfig, credentials?: RuntimeCredentials, trustUnknownHost?: boolean, environmentId?: string): Promise<RemoteReleasesResult>;
    /** 一键回滚：版本目录原子切换（kind=release）或原地历史包叠加解压（kind=package）。 */
    rollbackTo(config: PublicDeployConfig, credentials: RuntimeCredentials | undefined, trustUnknownHost: boolean | undefined, releaseId: string, kind: 'release' | 'package', environmentId?: string): Promise<{ ok: boolean; message: string }>;
    /** 版本对比：两个保留版本（完整 40 位 SHA）之间的本地提交列表，纯只读 git log。 */
    versionDiff(config: PublicDeployConfig, fromCommit: string, toCommit: string): Promise<DeployCommit[]>;
  };
  recovery: {
    list(): Promise<RecoverySession[]>;
    restore(sessionId: string): Promise<{ ok: boolean; message: string }>;
    /** 清除一条恢复任务：删除恢复日志与会话备份目录，本地状态保持当前样子。 */
    discard(sessionId: string): Promise<{ ok: boolean; message: string }>;
  };
  history: {
    list(): Promise<DeploymentHistoryRecord[]>;
  };
  dashboard: {
    /** 多配置总览：本地聚合（配置 + 最近发布历史 + 监听状态），不发起网络请求。 */
    overview(): Promise<DashboardOverview>;
    /** 串行刷新各环境线上版本（只读 SSH）；逐环境经 onRemoteProgress 回报。 */
    refreshRemote(): Promise<DashboardRemoteRefreshResult[]>;
    onRemoteProgress(listener: (result: DashboardRemoteRefreshResult) => void): () => void;
  };
  taskQueue: {
    /** 全局任务面板：手动/监听发布的运行与最近结果（内存态，最新优先）。 */
    list(): Promise<TaskQueueEntry[]>;
    onUpdated(listener: (entries: TaskQueueEntry[]) => void): () => void;
  };
  appSettings: {
    get(): Promise<AppSettings>;
    save(settings: AppSettingsInput): Promise<AppSettings>;
  };
  update: {
    getStatus(): Promise<UpdateStatus>;
    check(): Promise<UpdateStatus>;
    install(): Promise<{ ok: boolean; message: string }>;
    onStatus(listener: (status: UpdateStatus) => void): () => void;
  };
  projects: {
    list(): Promise<PublicProjectRecord[]>;
    get(id: string): Promise<PublicProjectRecord>;
    save(input: ProjectRecordInput, envUpdates?: DevCommandEnvUpdates, options?: ProjectSaveOptions): Promise<PublicProjectRecord>;
    delete(id: string): Promise<void>;
    findByDirectory(directory: string): Promise<PublicProjectRecord | undefined>;
    /** 显式解密某预设的环境变量（用户点击复制/临时显示时调用）。 */
    revealEnv(projectId: string, presetId: string): Promise<Record<string, string>>;
    discoverScripts(directory: string): Promise<string[]>;
    /** 一键从现有发布配置生成纳管建议（按目录归并）。 */
    suggestFromDeployConfigs(): Promise<ProjectSuggestion[]>;
    /** 按设置的扫描根目录发现候选项目。 */
    scanRoots(): Promise<ScanCandidate[]>;
  };
  devServer: {
    list(): Promise<DevServerInstance[]>;
    /** 启动托管服务；presetId+projectId 时由主进程解密注入环境变量。 */
    start(request: Omit<StartDevServerRequest, 'env'>): Promise<DevServerInstance>;
    stop(id: string): Promise<void>;
    restart(id: string): Promise<DevServerInstance>;
    logs(id: string): Promise<string[]>;
  };
  ports: {
    list(): Promise<ListeningPortInfo[]>;
    kill(pid: number): Promise<{ ok: boolean; message?: string }>;
  };
  vault: {
    list(): Promise<PublicVaultEntry[]>;
    save(entry: VaultEntryInput, options?: VaultSaveOptions): Promise<PublicVaultEntry>;
    delete(id: string): Promise<void>;
    /** 显式解密凭据（用户点击临时显示时调用）。 */
    revealSecret(id: string): Promise<{ secret?: string; fields?: Record<string, string> }>;
    /** 复制密文到剪贴板并按设置启动自动清空守卫。 */
    copySecret(id: string): Promise<{ ok: boolean; clearedAfterSeconds?: number; message?: string }>;
    /** 结构化命令经确认预览后在可见外部终端执行（confirmed 必须为 true）。 */
    runCommand(request: { entryId: string; projectId?: string; confirmed: true }): Promise<{ ok: boolean; cwd?: string; message?: string }>;
  };
  bundle: {
    previewExport(options: BundleExportOptions): Promise<{ payload: BundlePayload; summary: BundleExportSummary }>;
    export(options: BundleExportOptions, target: { directory: string }): Promise<{ filePath: string; summary: BundleExportSummary }>;
    previewImport(filePath: string): Promise<BundleImportPreview>;
    import(filePath: string, options: BundleImportOptions): Promise<BundleImportResult>;
  };
  workbench: {
    launchers(): Promise<LauncherInfo[]>;
    openInLauncher(launcherId: LauncherId, targetPath: string, customPath?: string): Promise<void>;
    /** 经 http/https 白名单校验后用系统默认浏览器打开。 */
    openExternalUrl(url: string): Promise<void>;
    hotkeyStatus(): Promise<{ accelerator?: string; registered: boolean }>;
    /** 全局快捷键/面板入口触发时主进程要求打开 Ctrl+K 命令面板。 */
    onOpenPalette(listener: () => void): () => void;
  };
}
