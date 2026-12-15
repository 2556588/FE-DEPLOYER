import type {
  ConfigSummary,
  DeployPreview,
  GitRef,
  GitStatus,
  ProjectInspection,
  PublicDeployConfig,
  RecoverySession,
  RemoteReleasesResult,
  RuntimeCredentials,
  DeploymentHistoryRecord,
} from './config-types';
import type {
  AppSettings,
  AppSettingsInput,
  UpdateStatus,
} from './update-types';

export interface SaveConfigRequest {
  config: PublicDeployConfig;
  credentials?: RuntimeCredentials;
}

export interface DeployRequest {
  config: PublicDeployConfig;
  credentials?: RuntimeCredentials;
  trustUnknownHost?: boolean;
  /** 用户手填的更新说明，随本次发布固化到远端 manifest 与本地历史。 */
  releaseNotes?: string;
  /** 本次发布使用的环境 id（单配置多环境）；缺省或 'default' 表示默认环境。 */
  environmentId?: string;
  /**
   * 一次性跳过构建：不切分支、不装依赖、不执行构建命令，
   * 直接校验并打包项目里现有的构建产物发布；仅在本次任务生效，不写入配置。
   */
  skipBuild?: boolean;
}

export interface FeDeployerApi {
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
    start(request: DeployRequest): Promise<import('./config-types').DeploymentResult>;
    cancel(): Promise<void>;
    onProgress(listener: (progress: import('./config-types').DeployProgress) => void): () => void;
    /** 发布内容预览：只读远端 current 指针并做本地 git log 对比。 */
    preview(config: PublicDeployConfig, credentials?: RuntimeCredentials, trustUnknownHost?: boolean, environmentId?: string): Promise<DeployPreview>;
    /** 列出远端保留的历史版本（一键回滚数据源，只读）。 */
    remoteReleases(config: PublicDeployConfig, credentials?: RuntimeCredentials, trustUnknownHost?: boolean, environmentId?: string): Promise<RemoteReleasesResult>;
    /** 一键回滚：版本目录原子切换（kind=release）或原地历史包叠加解压（kind=package）。 */
    rollbackTo(config: PublicDeployConfig, credentials: RuntimeCredentials | undefined, trustUnknownHost: boolean | undefined, releaseId: string, kind: 'release' | 'package', environmentId?: string): Promise<{ ok: boolean; message: string }>;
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
}
