/** 托管 Dev Server 的数据契约（shared 层；实现见 main/services/dev-server-manager.ts）。 */
export type DevServerStatus = 'starting' | 'running' | 'stopping' | 'stopped' | 'failed';

export interface StartDevServerRequest {
  /** 运行目录（绝对路径）。 */
  directory: string;
  program: string;
  args?: string[];
  /** 明文环境变量；仅在主进程内使用（如 revealEnv 解密后注入），渲染层不可传入。 */
  env?: Record<string, string>;
  label?: string;
  projectId?: string;
  presetId?: string;
}

export interface DevServerInstance {
  id: string;
  projectId?: string;
  presetId?: string;
  label: string;
  directory: string;
  program: string;
  args: string[];
  status: DevServerStatus;
  pid?: number;
  /** 从输出中自动识别的监听地址与端口。 */
  detectedUrl?: string;
  detectedPort?: number;
  startedAt: string;
  stoppedAt?: string;
  exitCode?: number | null;
  error?: string;
}

export interface DevServerLogEvent {
  instanceId: string;
  lines: string[];
}
