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
