export type RefType = 'branch' | 'tag' | 'commit' | 'workspace';

export type CheckoutMode =
  | 'switchCurrent'
  | 'temporaryWorktree'
  | 'currentWorkspace';

export type PackageManager = 'auto' | 'npm' | 'pnpm' | 'yarn' | 'bun';

export type ArtifactPolicy = 'preserve' | 'clean';

export type DependencyInstallPolicy = 'always' | 'ifMissing' | 'ifLockChanged';

export type DeploymentStrategy = 'replace' | 'atomic' | 'merge' | 'inplace';

export interface CommandSpec {
  program: string;
  args: string[];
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
  directory: string;
  packageManager: PackageManager;
  installDependencies: boolean;
  install: CommandSpec;
  build: CommandSpec;
  artifactDirectory: string;
  requiredFiles: string[];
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
}

export interface HealthCheckConfig {
  enabled: boolean;
  url?: string;
  timeoutMs: number;
  expectedStatus: number;
}

export interface DeploymentConfig {
  strategy: DeploymentStrategy;
  archiveFormat: 'tar.gz';
  keepReleases: number;
  healthCheck: HealthCheckConfig;
  maxArtifactBytes: number;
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
  extensions?: Record<string, unknown>;
}

export interface PublicServerAuthentication {
  type: ServerAuthentication['type'];
  savePassword: boolean;
  hasSavedCredential: boolean;
}

export interface PublicDeployConfig extends Omit<StoredDeployConfig, 'server'> {
  server: Omit<ServerConfig, 'authentication'> & {
    authentication: PublicServerAuthentication;
  };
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
}

export interface ProjectInspection {
  exists: boolean;
  isDirectory: boolean;
  packageJsonExists: boolean;
  isGitRepository: boolean;
  packageManager?: Exclude<PackageManager, 'auto'>;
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
