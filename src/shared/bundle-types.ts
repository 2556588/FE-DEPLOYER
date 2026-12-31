import type { BranchMonitorConfig, DeploymentStrategy, SourceConfig } from './config-types';

export const BUNDLE_KIND = 'fe-deployer-workbench-bundle';
export const BUNDLE_VERSION = 1;

export interface BundleExportOptions {
  /** 'all' 整库；'projects' 仅选中项目及其关联配置/项目级 Vault 条目。 */
  scope: 'all' | 'projects';
  projectIds?: string[];
  /** 团队内网分享：保留非敏感服务器信息（host/port/username/remotePath/健康检查与下载地址/远端重启命令）；默认 false 全部剥离。 */
  includeServerInfo?: boolean;
}

export interface BundleImportOptions {
  /** 同 id 冲突：跳过 或 另建副本（重映射引用，绝不覆盖现有数据）。 */
  conflictStrategy: 'skip' | 'duplicate';
}

export interface SanitizedCommandSpec {
  program: string;
  args: string[];
  /** 相对工作目录（相对项目根，非个人绝对路径）。 */
  cwd?: string;
  /** 仅键名；值由接收方补填。 */
  envKeys: string[];
}

export interface SanitizedServerInfo {
  host: string;
  port: number;
  username: string;
  remotePath: string;
  authType: 'password' | 'privateKey';
  savePassword: boolean;
  passphraseRef?: string;
  downloadUrl?: string;
}

export interface SanitizedHealthCheck {
  enabled: boolean;
  timeoutMs: number;
  expectedStatus: number;
  keywords?: string[];
  pattern?: string;
  /** 仅 includeServerInfo=true 保留。 */
  url?: string;
  urls?: string[];
}

export interface SanitizedDeployment {
  strategy: DeploymentStrategy;
  archiveFormat: 'tar.gz';
  keepReleases: number;
  maxArtifactBytes: number;
  requireDeployConfirm?: boolean;
  healthCheck: SanitizedHealthCheck;
  /** 仅 includeServerInfo=true 保留。 */
  remoteRestartCommand?: string;
}

export interface SanitizedProjectConfig {
  type?: string;
  nextOutputMode?: string;
  packageManager: string;
  installDependencies: boolean;
  install: SanitizedCommandSpec;
  build: SanitizedCommandSpec;
  artifactDirectory: string;
  requiredFiles: string[];
  excludeFiles?: string[];
  nodeVersion?: string;
}

export interface SanitizedSourceOverrides {
  refType?: string;
  defaultRef?: string;
  allowedRefs?: string[];
}

export interface SanitizedEnvironment {
  id: string;
  name: string;
  server?: SanitizedServerInfo;
  sourceOverrides?: SanitizedSourceOverrides;
  deploymentOverrides?: {
    healthCheck?: SanitizedHealthCheck;
    remoteRestartCommand?: string;
    requireDeployConfirm?: boolean;
    keepReleases?: number;
  };
}

export interface SanitizedDeployConfig {
  id: string;
  schemaVersion: number;
  displayName: string;
  description?: string;
  source: SourceConfig;
  project: SanitizedProjectConfig;
  /** 仅 includeServerInfo=true 时存在；缺省时导入方以空服务器信息补全（待补全状态）。 */
  server?: SanitizedServerInfo;
  deployment: SanitizedDeployment;
  branchMonitor: BranchMonitorConfig;
  environments?: SanitizedEnvironment[];
}

export interface SanitizedProjectRecord {
  id: string;
  name: string;
  tags: string[];
  pinned: boolean;
  preferredEditor: string;
  notes?: string;
  createdAt: string;
  updatedAt: string;
  devCommands: Array<{
    id: string;
    label: string;
    program: string;
    args: string[];
    envKeys: string[];
    expectedPort?: number;
    openUrl?: string;
    source: 'script' | 'custom';
    isDefault?: boolean;
  }>;
  deployConfigIds: string[];
}

export type SanitizedVaultEntry =
  | { kind: 'link'; id: string; scope: 'global' | 'project'; projectId?: string; group?: string; title: string; notes?: string; pinned?: boolean; tags?: string[]; updatedAt: string; url: string; envLabel?: string }
  | { kind: 'credential'; id: string; scope: 'global' | 'project'; projectId?: string; group?: string; title: string; notes?: string; pinned?: boolean; tags?: string[]; updatedAt: string; username?: string; url?: string; envLabel?: string }
  | { kind: 'command'; id: string; scope: 'global' | 'project'; projectId?: string; group?: string; title: string; notes?: string; pinned?: boolean; tags?: string[]; updatedAt: string; program: string; args: string[]; cwdScope: 'project' | 'custom' }
  | { kind: 'snippet'; id: string; scope: 'global' | 'project'; projectId?: string; group?: string; title: string; notes?: string; pinned?: boolean; tags?: string[]; updatedAt: string; language?: string; content: string };

export interface BundlePayload {
  kind: typeof BUNDLE_KIND;
  version: typeof BUNDLE_VERSION;
  exportedAt: string;
  projects: SanitizedProjectRecord[];
  deployConfigs: SanitizedDeployConfig[];
  vaultEntries: SanitizedVaultEntry[];
}

export interface BundleExportSummary {
  projects: number;
  deployConfigs: number;
  vaultEntries: number;
  /** 明确提示已剥离的字段类别（供导出确认界面展示）。 */
  strippedCategories: string[];
}

export interface BundleImportPreview {
  totals: { projects: number; deployConfigs: number; vaultEntries: number };
  conflicts: { projects: number; deployConfigs: number; vaultEntries: number };
}

export interface BundleImportResult {
  imported: { projects: number; deployConfigs: number; vaultEntries: number };
  skipped: { projects: number; deployConfigs: number; vaultEntries: number };
}
