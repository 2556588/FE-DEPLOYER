export type RefType = 'branch' | 'tag' | 'commit' | 'workspace';

export type CheckoutMode =
  | 'switchCurrent'
  | 'temporaryWorktree'
  | 'currentWorkspace';

export type PackageManager = 'auto' | 'npm' | 'pnpm' | 'yarn' | 'bun';

/**
 * web：普通前端站点（Vite/CRA/Umi 等，产物为静态目录）。
 * nextjs：Next.js 项目，按 nextOutputMode 支持 standalone（Node 服务）或 staticExport（纯静态 out 目录）。
 * reactNative：React Native 项目，通过 Gradle 打出 APK 后上传服务器供下载安装。
 */
export type ProjectType = 'web' | 'nextjs' | 'reactNative';

/**
 * Next.js 的两种发布形态：
 * - standalone：构建后组装 .next/standalone 发布目录，远端以 Node 进程运行 server.js。
 * - staticExport：next.config 设置 output: 'export'，构建产出纯静态 out 目录，按静态站点发布。
 */
export type NextjsOutputMode = 'standalone' | 'staticExport';

export type ArtifactPolicy = 'preserve' | 'clean';

export type DependencyInstallPolicy = 'always' | 'ifMissing' | 'ifLockChanged' | 'never';

export type DeploymentStrategy = 'replace' | 'atomic' | 'merge' | 'inplace';

export interface CommandSpec {
  program: string;
  args: string[];
  /** 相对于项目目录的执行工作目录，例如 React Native 的 android。 */
  cwd?: string;
  env?: Record<string, string>;
}

export interface SourceConfig {
  remote: string;
  refType: RefType;
  defaultRef: string;
  checkoutMode: CheckoutMode;
  fetchBeforeBuild: boolean;
  updateStrategy: 'fastForwardOnly' | 'none';
  dirtyWorkspacePolicy: 'block' | 'allow';
  autoStash: boolean;
  restoreOriginalBranch: boolean;
  restoreDependencies: boolean;
  artifactPolicy: ArtifactPolicy;
  dependencyInstallPolicy: DependencyInstallPolicy;
  allowTemporaryChange: boolean;
  includeUncommittedChanges: boolean;
  submodules: boolean;
  allowedRefs?: string[];
}

export interface ProjectConfig {
  /** 项目类型；缺省按 web 处理（schema 解析时默认填充 web）。 */
  type?: ProjectType;
  /** 仅 type=nextjs 时有效；缺省按 standalone 处理。 */
  nextOutputMode?: NextjsOutputMode;
  directory: string;
  packageManager: PackageManager;
  installDependencies: boolean;
  install: CommandSpec;
  build: CommandSpec;
  artifactDirectory: string;
  requiredFiles: string[];
  /**
   * 发布时从打包内容中排除的文件（相对产物目录根，支持 * 通配符），
   * 例如 settings.json：环境相关运行时配置保留在服务器上，每次发布不覆盖。
   * replace/atomic 策略会在远端解压后自动从上一版本复制这些文件到新目录。
   */
  excludeFiles?: string[];
  nodeVersion?: string;
}

export interface PasswordAuthentication {
  type: 'password';
  savePassword: boolean;
  encryptedPassword?: string;
}

export interface KeyAuthentication {
  type: 'privateKey';
  savePassword: boolean;
  encryptedPrivateKey?: string;
  passphraseRef?: string;
}

export type ServerAuthentication = PasswordAuthentication | KeyAuthentication;

export interface ServerConfig {
  host: string;
  port: number;
  username: string;
  authentication: ServerAuthentication;
  remotePath: string;
  hostFingerprint?: string;
  /** 产物下载地址（可选）；reactNative 类型发布成功后用于生成下载二维码。取决于服务器 Web 服务配置，需显式填写。 */
  downloadUrl?: string;
}

export interface HealthCheckConfig {
  enabled: boolean;
  url?: string;
  timeoutMs: number;
  expectedStatus: number;
  /** 响应体必须包含的全部关键字（区分大小写的子串匹配）。 */
  keywords?: string[];
  /** 响应体必须匹配的正则表达式（保存/发布时校验可编译）。 */
  pattern?: string;
  /** 额外检查的 URL（与 url 合并去重；全部通过才算健康）。 */
  urls?: string[];
}

export interface DeploymentConfig {
  strategy: DeploymentStrategy;
  archiveFormat: 'tar.gz';
  keepReleases: number;
  healthCheck: HealthCheckConfig;
  maxArtifactBytes: number;
  /** 发布目录切换完成后通过 SSH 执行的命令（例如 pm2/systemd 重启），用于 Next.js 等需要 Node 进程的项目。 */
  remoteRestartCommand?: string;
  /** 开启后每次发布都要求在界面完整输入配置名称确认；建议生产环境开启。 */
  requireDeployConfirm?: boolean;
}

export interface BranchMonitorConfig {
  enabled: boolean;
  intervalMinutes: number;
  autoDeploy: boolean;
  /** 发现更新后要发布的目标环境 id 列表（含 'default'）；缺省/为空时回退为 ['default']。 */
  environmentIds?: string[];
  /** 自动发布窗口（本机时间 HH:mm，支持跨零点）；autoDeploy 在窗口外命中更新时延迟到窗口起点发布。 */
  publishWindow?: { start: string; end: string };
  /** 触发门槛（可选）：新提交说明以这些前缀之一开头才进入待发布流程；缺省时所有新提交都触发。 */
  subjectPrefixes?: string[];
}

export interface BranchMonitorTargetEnvironment {
  id: string;
  name: string;
  /** 该环境是否要求二次确认（输入配置名称）。 */
  requiresDeployConfirm: boolean;
}

export interface BranchMonitorStatus {
  configId: string;
  configName: string;
  branch: string;
  pendingCommit: string;
  commits: Array<{ sha: string; subject: string }>;
  requireDeployConfirm: boolean;
  /** 本次更新将发布到的目标环境（配置顺序：默认环境在前）。 */
  environments?: BranchMonitorTargetEnvironment[];
  phase: 'idle' | 'checking' | 'updateAvailable' | 'deploying' | 'error';
  lastError?: string;
}

export interface BranchMonitorCheckRecord {
  checkedAt: string;
  configId: string;
  branch: string;
  remoteCommit?: string;
  checkpointCommit?: string;
  outcome: 'baseline' | 'unchanged' | 'updateAvailable' | 'publishSuccess' | 'publishFailed' | 'checkFailed' | 'skippedBusy' | 'invalidTarget' | 'windowDeferred';
  commitCount?: number;
  /** 当次检查发现的新提交（最多保存 20 条；旧记录可能没有该字段）。 */
  commits?: Array<{ sha: string; subject: string }>;
  message?: string;
}

/**
 * 单配置多环境：一个环境 = 独立的 server 副本 + 可选的 source/deployment 覆盖项。
 * 未填的覆盖字段沿用配置顶层的共享配置；凭据（加密密码/私钥）随各环境的 authentication 独立保存。
 */
export interface DeployEnvironment {
  /** 稳定标识（发布历史、凭据挂靠）；配置文件内唯一。 */
  id: string;
  /** 展示名，例如：测试 / 正式；配置文件内唯一。 */
  name: string;
  server: ServerConfig;
  /** 覆盖共享 source：目标分支/引用类型/引用白名单。 */
  sourceOverrides?: Partial<Pick<SourceConfig, 'refType' | 'defaultRef' | 'allowedRefs'>>;
  /** 覆盖共享 deployment：健康检查、重启命令、发布确认、历史版本保留数。 */
  deploymentOverrides?: Partial<Pick<DeploymentConfig, 'healthCheck' | 'remoteRestartCommand' | 'requireDeployConfirm' | 'keepReleases'>>;
}

export interface StoredDeployConfig {
  $schema?: string;
  schemaVersion: number;
  id: string;
  displayName: string;
  description?: string;
  source: SourceConfig;
  project: ProjectConfig;
  server: ServerConfig;
  deployment: DeploymentConfig;
  branchMonitor: BranchMonitorConfig;
  /** 附加环境列表；顶层 server/deployment 充当「默认环境」。 */
  environments?: DeployEnvironment[];
  extensions?: Record<string, unknown>;
}

export interface PublicDeployEnvironment extends Omit<DeployEnvironment, 'server'> {
  server: Omit<ServerConfig, 'authentication'> & {
    authentication: PublicServerAuthentication;
  };
}

export interface PublicServerAuthentication {
  type: ServerAuthentication['type'];
  savePassword: boolean;
  hasSavedCredential: boolean;
}

export interface PublicDeployConfig extends Omit<StoredDeployConfig, 'server' | 'environments'> {
  server: Omit<ServerConfig, 'authentication'> & {
    authentication: PublicServerAuthentication;
  };
  environments?: PublicDeployEnvironment[];
}

export interface RuntimeCredentials {
  password?: string;
  privateKey?: string;
  passphrase?: string;
}

export interface RuntimeDeployConfig {
  config: StoredDeployConfig;
  credentials?: RuntimeCredentials;
}

export interface ConfigSummary {
  id: string;
  displayName: string;
  filePath: string;
  projectDirectory: string;
  defaultRef: string;
  host: string;
  remotePath: string;
  valid: boolean;
  validationErrors: string[];
  warnings: string[];
  /** 缺失的必填字段（project.directory / server.host / server.username / server.remotePath）；触发发布前拦截。 */
  incompleteFields?: string[];
  /** 顶层服务器尚未保存 SSH 凭据（密码或私钥密文任一缺失）。 */
  pendingCredential?: boolean;
}

export interface ProjectInspection {
  exists: boolean;
  isDirectory: boolean;
  packageJsonExists: boolean;
  isGitRepository: boolean;
  packageManager?: Exclude<PackageManager, 'auto'>;
  suggestedType?: ProjectType;
  suggestedNextOutputMode?: NextjsOutputMode;
  availableBuildScripts: string[];
  detectedArtifactDirectories: string[];
  currentBranch?: string;
  currentCommit?: string;
  gitRemote?: string;
  dirty: boolean;
  warnings: string[];
}

export interface GitStatus {
  currentBranch?: string;
  currentCommit: string;
  detached: boolean;
  dirty: boolean;
  modifiedFiles: string[];
  untrackedFiles: string[];
  stagedFiles: string[];
  operation?: 'merge' | 'rebase' | 'cherry-pick';
}

export interface GitRef {
  type: 'localBranch' | 'remoteBranch' | 'tag';
  name: string;
  displayName: string;
  commit: string;
  subject?: string;
  authorDate?: string;
  upstream?: string;
}

export interface GitSessionState {
  projectDirectory: string;
  sessionDirectory?: string;
  originalBranch?: string;
  originalCommit: string;
  originalDetached: boolean;
  targetRef: string;
  targetCommit?: string;
  artifactDirectory?: string;
  artifactBackupDirectory?: string;
  dependenciesBackupDirectory?: string;
  phase: string;
}

export type DeployPhase =
  | 'validating'
  | 'recording-state'
  | 'fetching'
  | 'switching-branch'
  | 'backing-up-artifact'
  | 'installing'
  | 'building'
  | 'packaging'
  | 'restoring-local'
  | 'connecting'
  | 'uploading'
  | 'deploying'
  | 'health-checking'
  | 'rolling-back'
  | 'completed'
  | 'failed'
  | 'cancelled';

export interface DeployProgress {
  sessionId: string;
  phase: DeployPhase;
  message: string;
  percent?: number;
  details?: Record<string, unknown>;
}

export interface DeploymentMetrics {
  phaseMs: Partial<Record<DeployPhase, number>>;
  artifactBytes?: number;
  dependencyCacheHit?: boolean;
  remoteReleaseReused?: boolean;
}

export interface ArtifactInfo {
  archivePath: string;
  metadataPath?: string;
  archiveName: string;
  sha256: string;
  sizeBytes: number;
  outputDirectory: string;
  releaseId: string;
  branch?: string;
  commit?: string;
}

export interface DeploymentResult {
  sessionId: string;
  releaseId: string;
  status: 'success' | 'failed' | 'rolledBack' | 'partialSuccess' | 'cancelled' | 'uncertain';
  message: string;
  /** 用户在发布前手填的更新说明，随版本固化到远端 manifest 与本地历史。 */
  releaseNotes?: string;
  /** 本次发布使用的配置；用于本地发布历史按配置回查。 */
  configId?: string;
  configName?: string;
  /** 本次发布使用的环境（单配置多环境）；默认环境为空。 */
  environmentId?: string;
  environmentName?: string;
  /** 本次发布实际使用的远端策略（用于 inplace 失败后提示手工回滚保留包）。 */
  strategy?: DeploymentStrategy;
  artifact?: ArtifactInfo;
  branch?: string;
  commit?: string;
  metrics?: DeploymentMetrics;
}

export interface DeploymentHistoryRecord {
  sessionId: string;
  releaseId: string;
  status: DeploymentResult['status'];
  message: string;
  /** 用户手填的更新说明。 */
  releaseNotes?: string;
  /** 发布使用的配置；旧记录（本版本之前）没有这两个字段。 */
  configId?: string;
  configName?: string;
  /** 发布环境（单配置多环境）；缺省表示默认环境。 */
  environmentId?: string;
  environmentName?: string;
  branch?: string;
  commit?: string;
  artifact?: {
    archiveName: string;
    sha256: string;
    sizeBytes: number;
    releaseId: string;
  };
  recordedAt: string;
  events?: string[];
  metrics?: DeploymentResult['metrics'];
}

export interface RecoverySession {
  sessionId: string;
  filePath: string;
  state: GitSessionState;
  createdAt: string;
  updatedAt: string;
  status: 'active' | 'completed' | 'failed' | 'recovered';
  error?: string;
}

/** 单条待发布提交信息（来自 git log 当前线上 commit → 目标 commit）。 */
export interface DeployCommit {
  fullHash: string;
  shortHash: string;
  author: string;
  date: string;
  subject: string;
}

/** 当前线上版本指针内容（远端控制目录 manifests/current.json）。 */
export interface RemoteCurrentDeployment {
  releaseId: string;
  commit?: string;
  branch?: string;
  deployedAt?: string;
  releaseNotes?: string;
}

/** 发布内容预览结果：当前线上版本 + 目标版本之间的提交列表。 */
export interface DeployPreview {
  current?: RemoteCurrentDeployment;
  target: { name: string; commit: string };
  commits: DeployCommit[];
  dirty: boolean;
}

/** 远端保留的一个历史版本：versioned 为版本目录，package 为原地解压保留的历史包。 */
export interface RemoteReleaseInfo {
  releaseId: string;
  /** release=符号链接切换的版本目录；package=原地解压策略保留的历史包（回滚为叠加解压）。 */
  kind: 'release' | 'package';
  /** 是否为当前激活版本（版本目录为 target 符号链接指向；原地包为 current 指针记录）。 */
  active: boolean;
  /** 目录/文件修改时间（epoch 秒），用于排序与展示。 */
  mtime?: number;
  /** 发布包 SHA-256。 */
  sha256?: string;
  commit?: string;
  branch?: string;
  /** 用户手填的更新说明（远端 manifest 或本地历史回填）。 */
  releaseNotes?: string;
}

/** 远端历史版本列表（一键回滚弹窗数据源）。 */
export interface RemoteReleasesResult {
  /** versioned=版本目录+符号链接；inplace=保留历史包+叠加解压；none=远端没有可回滚内容。 */
  mode: 'versioned' | 'inplace' | 'none';
  /** 兼容字段：mode !== 'none'。 */
  versioned: boolean;
  activeReleaseId?: string;
  current?: RemoteCurrentDeployment;
  releases: RemoteReleaseInfo[];
}
