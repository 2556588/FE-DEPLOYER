import type {
  ConfigSummary,
  DeployPreview,
  GitRef,
  GitStatus,
  ProjectInspection,
  PublicDeployConfig,
  RecoverySession,
  RuntimeCredentials,
  DeploymentHistoryRecord,
} from './config-types';

export interface SaveConfigRequest {
  config: PublicDeployConfig;
  credentials?: RuntimeCredentials;
}

export interface DeployRequest {
  config: PublicDeployConfig;
  credentials?: RuntimeCredentials;
  trustUnknownHost?: boolean;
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
    test(config: PublicDeployConfig, credentials?: RuntimeCredentials, trustUnknownHost?: boolean): Promise<{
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
    preview(config: PublicDeployConfig, credentials?: RuntimeCredentials, trustUnknownHost?: boolean): Promise<DeployPreview>;
  };
  recovery: {
    list(): Promise<RecoverySession[]>;
    restore(sessionId: string): Promise<{ ok: boolean; message: string }>;
  };
  history: {
    list(): Promise<DeploymentHistoryRecord[]>;
  };
}
