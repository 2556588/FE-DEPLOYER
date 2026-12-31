/** 外部启动器 / 终端标识（shared 与 main 层共用；渲染层仅通过 IPC 见到字符串值）。 */
export type LauncherId = 'vscode' | 'cursor' | 'webstorm' | 'windowsTerminal' | 'powershell' | 'explorer';

/** 工作台界面主题偏好。 */
export type ThemePreference = 'system' | 'light' | 'dark';

/** 工作台模块描述：模块注册表与命令面板共用的最小公共形状。 */
export interface WorkbenchModuleDescriptor {
  /** 模块稳定标识（同时用作 enabledModules 开关键名）。 */
  id: string;
  /** 侧边栏 / 命令面板展示标题。 */
  title: string;
  /** 可选一句话说明。 */
  description?: string;
  /** 侧边栏排序权重（小者靠前）。 */
  order: number;
}

/** 本机 TCP 监听端口（netstat -ano -p TCP 解析结果）。 */
export interface ListeningPortInfo {
  /** 本地监听地址（原样保留 netstat 输出，如 `0.0.0.0`、`[::]`）。 */
  address: string;
  port: number;
  /** 监听进程 PID；解析失败时不会出现在结果里。 */
  pid: number;
}

/** 外部启动器探测结果（平台适配层返回，渲染层经 IPC 使用）。 */
export interface LauncherInfo {
  id: LauncherId;
  available: boolean;
  /** 探测到的可执行文件路径；不可用时缺省。 */
  path?: string;
}
