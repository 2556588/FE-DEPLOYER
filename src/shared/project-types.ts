import type { ConfigSummary } from './config-types';

export type { ConfigSummary };

/** projects.json 当前 schema 版本；读取高于此版本的文件按只读拒绝，绝不静默覆盖。 */
export const PROJECTS_SCHEMA_VERSION = 1;

export type ProjectPreferredEditor = 'auto' | 'vscode' | 'cursor' | 'webstorm' | 'custom';

export interface StoredDevCommandPreset {
  id: string;
  label: string;
  program: string;
  args: string[];
  /** 环境变量密文（键名明文、值为 base64(safeStorage) 密文）；公共视图只回传键名列表。 */
  encryptedEnv?: Record<string, string>;
  expectedPort?: number;
  /** 服务启动后期望打开的 URL（如本地页面入口）。 */
  openUrl?: string;
  source: 'script' | 'custom';
  isDefault?: boolean;
}

export interface PublicDevCommandPreset {
  id: string;
  label: string;
  program: string;
  args: string[];
  /** 仅环境变量键名；值永不离开主进程。 */
  envKeys: string[];
  expectedPort?: number;
  openUrl?: string;
  source: 'script' | 'custom';
  isDefault?: boolean;
}

export interface StoredProjectRecord {
  schemaVersion: number;
  id: string;
  name: string;
  /** 本机绝对路径；`''` 表示（导入后）待绑定目录。 */
  directory: string;
  tags: string[];
  pinned: boolean;
  preferredEditor: ProjectPreferredEditor;
  devCommands: StoredDevCommandPreset[];
  /** 关联的发布配置 id（configs/*.fe-deploy.json）。 */
  deployConfigIds: string[];
  notes?: string;
  createdAt: string;
  updatedAt: string;
}

export interface PublicProjectRecord extends Omit<StoredProjectRecord, 'schemaVersion' | 'devCommands'> {
  devCommands: PublicDevCommandPreset[];
  /** directory 为空（待绑定）时为 true。 */
  pendingDirectory: boolean;
}

export interface DevCommandPresetInput {
  /** 缺省时由注册中心生成。 */
  id?: string;
  label: string;
  program: string;
  args?: string[];
  /** 仅键名；为新建预设预留待填写环境变量（值以空字符串密文占位）。 */
  envKeys?: string[];
  expectedPort?: number;
  openUrl?: string;
  source: 'script' | 'custom';
  isDefault?: boolean;
}

export interface ProjectRecordInput {
  /** 缺省时创建新记录；提供时按更新合并。 */
  id?: string;
  name?: string;
  directory?: string;
  tags?: string[];
  pinned?: boolean;
  preferredEditor?: ProjectPreferredEditor;
  devCommands?: DevCommandPresetInput[];
  deployConfigIds?: string[];
  notes?: string;
}

/** save() 的第二参数：按 presetId 注入明文环境变量（主进程内即刻加密，永不落明文）。 */
export type DevCommandEnvUpdates = Record<string, Record<string, string>>;

export interface ProjectSaveOptions {
  /** 仅有损坏/高版本 projects.json 时，显式确认覆盖（先备份 .corrupt-<时间戳>.bak）。 */
  overwriteCorrupt?: boolean;
}

export interface ScanCandidate {
  directory: string;
  name: string;
  hasPackageJson: boolean;
  hasGit: boolean;
  scripts: string[];
}

export interface ProjectSuggestion {
  directory: string;
  name: string;
  /** 合并自多条发布配置的关联 id（按规范化目录归并）。 */
  deployConfigIds: string[];
  /** 该目录 package.json 已发现的 scripts。 */
  devScripts: string[];
  /** 是否已被现有 ProjectRecord 纳管。 */
  alreadyManaged: boolean;
}

/** suggestFromDeployConfigs 的入参：现有发布配置摘要（projectDirectory 非空才有意义）。 */
export type DeployConfigSummaryInput = Pick<ConfigSummary, 'id' | 'projectDirectory' | 'valid'>;
