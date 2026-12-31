import type { LauncherId } from '../../shared/module-types';

export type { LauncherId };

export interface ListeningPortInfo {
  /** 本地监听地址（原样保留 netstat 输出，如 `0.0.0.0`、`[::]`）。 */
  address: string;
  port: number;
  /** 监听进程 PID；解析失败时不会出现在结果里。 */
  pid: number;
}

export interface LauncherInfo {
  id: LauncherId;
  available: boolean;
  /** 探测到的可执行文件路径；不可用时缺省。 */
  path?: string;
}

export interface TerminalCommandSpec {
  program: string;
  args: string[];
}

/**
 * 平台适配层：收敛所有平台相关操作（端口探测、进程树终止、外部启动器、
 * 可见外部终端、外链打开），便于未来新增 darwin-adapter 时零改动上层业务。
 */
export interface PlatformAdapter {
  listListeningPorts(): Promise<ListeningPortInfo[]>;
  killProcessTree(pid: number): Promise<{ ok: boolean; message?: string }>;
  detectLaunchers(): Promise<LauncherInfo[]>;
  openInLauncher(launcherId: LauncherId, targetPath: string, customPath?: string): Promise<void>;
  /** 仅由用户显式确认后调用：启动可见外部终端执行命令，绝不后台隐藏执行。 */
  openCommandInTerminal(cwd: string, spec: TerminalCommandSpec, preferredTerminal?: 'windowsTerminal' | 'powershell'): Promise<void>;
  openExternalUrl(url: string): Promise<void>;
}
