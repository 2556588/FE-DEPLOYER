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
