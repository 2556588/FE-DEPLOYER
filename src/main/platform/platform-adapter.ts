import type { LauncherId, LauncherInfo, ListeningPortInfo } from '../../shared/module-types';

export type { LauncherId, LauncherInfo, ListeningPortInfo };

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
