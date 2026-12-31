import type { LauncherId, ThemePreference } from './module-types';

export type { LauncherId, ThemePreference };

/** 应用自身设置（与每个项目的发布配置 config-registry 分开存储）。 */
export interface AppSettings {
  /** Squirrel RELEASES feed 地址；留空表示关闭自动更新。 */
  updateFeedUrl?: string;
  /** 启动后是否自动检查更新（延迟 30 秒，静默执行）。 */
  autoCheckUpdates: boolean;
  /** 关闭窗口时最小化到系统托盘而不退出应用（默认开启，退出请用托盘右键菜单）。 */
  closeToTray: boolean;
  /** 开机自启动；仅 Windows 安装版（Squirrel 安装目录）实际生效。 */
  launchAtLogin: boolean;
  /** 界面主题：跟随系统 / 浅色 / 深色（默认跟随系统）。 */
  theme: ThemePreference;
  /** 可选系统级全局快捷键（唤起主窗口并打开命令面板）；缺省表示未启用。 */
  globalHotkey?: string;
  /** 复制敏感值后自动清空剪贴板的秒数（默认 30）；0 表示关闭。 */
  clipboardClearSeconds: number;
  /** 项目中心自动发现的扫描根目录（默认空）。 */
  scanRoots: string[];
  /** 打开命令片段时优先使用的外部终端（默认 Windows Terminal，缺失时回退 PowerShell）。 */
  preferredTerminal: 'windowsTerminal' | 'powershell';
  /** 外部启动器自定义可执行路径（覆盖自动探测结果）。 */
  customLauncherPaths: Partial<Record<LauncherId, string>>;
  /** 工作台模块开关；缺省键视为开启。 */
  enabledModules: Record<string, boolean>;
}

export type AppSettingsInput = AppSettings;

/** 本项目公开的 GitHub Releases：/latest/download 会重定向到最新 release 的同名附件。 */
export const GITHUB_RELEASES_FEED_URL = 'https://github.com/2556588/FE-DEPLOYER/releases/latest/download';

export interface UpdateStatus {
  /** 当前运行环境是否支持 Squirrel 自动更新（打包后的 Windows 安装版）。 */
  supported: boolean;
  /** 不支持时的原因（dev 模式 / 非 Windows / 非 Squirrel 安装）。 */
  reason?: string;
  currentVersion: string;
  latestVersion?: string;
  feedUrl?: string;
  checking: boolean;
  available: boolean;
  /** 新版本已下载完成，可调用 install 重启安装。 */
  downloaded: boolean;
  lastCheckedAt?: string;
  error?: string;
}
