import { existsSync } from 'node:fs';
import path from 'node:path';
import { UserFacingError, errorMessage } from '../../shared/errors';
import type { AppSettings, UpdateStatus } from '../../shared/update-types';
import type { AppSettingsService } from './app-settings';

/** Electron autoUpdater 的最小接口，便于主进程注入与单元测试。 */
export interface AutoUpdaterLike {
  setFeedURL(options: { url: string }): void;
  checkForUpdates(): void;
  quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean): void;
  on(event: string, listener: (...args: unknown[]) => void): void;
}

export interface UpdateServiceOptions {
  settings: Pick<AppSettingsService, 'get'>;
  autoUpdater: AutoUpdaterLike;
  platform?: string;
  isPackaged?: boolean;
  execPath?: string;
  currentVersion?: string;
  /** 发布任务进行中时拒绝重启安装，避免打断构建/上传。 */
  isDeployActive?: () => boolean;
}

/** Squirrel 安装版在应用目录的上一级放有 Update.exe；便携/开发运行没有。 */
export function isSquirrelInstall(execPath: string): boolean {
  const appDirectory = path.dirname(execPath);
  return [appDirectory, path.dirname(appDirectory)]
    .some((directory) => existsSync(path.join(directory, 'Update.exe')));
}

export class UpdateService {
  private status: UpdateStatus;
  private readonly listeners = new Set<(status: UpdateStatus) => void>();
  private started = false;
  private isDeployActive: () => boolean;

  constructor(private readonly options: UpdateServiceOptions) {
    const platform = options.platform ?? process.platform;
    const isPackaged = options.isPackaged ?? false;
    const execPath = options.execPath ?? process.execPath;
    const supported = platform === 'win32' && isPackaged && isSquirrelInstall(execPath);
    const reason = platform !== 'win32'
      ? '应用自动更新目前仅支持 Windows 安装版'
      : !isPackaged
        ? '开发模式下不检查应用更新'
        : !isSquirrelInstall(execPath)
          ? '当前不是 Squirrel 安装版（未找到 Update.exe），请通过安装包安装后使用自动更新'
          : undefined;
    this.status = {
      supported,
      reason,
      currentVersion: options.currentVersion ?? '0.0.0',
      checking: false,
      available: false,
      downloaded: false,
    };
    this.isDeployActive = options.isDeployActive ?? (() => false);
  }

  /** 订阅状态变化；返回取消订阅函数。 */
  subscribe(listener: (status: UpdateStatus) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** 注册 autoUpdater 事件监听，只调用一次。 */
  start(): void {
    if (this.started) return;
    this.started = true;
    const updater = this.options.autoUpdater;
    updater.on('checking-for-update', () => this.patch({ checking: true, error: undefined }));
    updater.on('update-available', () => this.patch({ available: true, checking: false }));
    updater.on('update-not-available', () => this.patch({
      available: false,
      downloaded: false,
      checking: false,
      lastCheckedAt: new Date().toISOString(),
      error: undefined,
    }));
    updater.on('error', (error: unknown) => this.patch({
      checking: false,
      error: errorMessage(error),
    }));
    updater.on('update-downloaded', (_event: unknown, _notes: unknown, releaseName: unknown) => {
      this.patch({
        available: true,
        downloaded: true,
        checking: false,
        latestVersion: parseVersion(releaseName),
        lastCheckedAt: new Date().toISOString(),
        error: undefined,
      });
    });
  }

  setDeployActiveGetter(getter: () => boolean): void {
    this.isDeployActive = getter;
  }

  getStatus(): UpdateStatus {
    return { ...this.status };
  }

  /** 设置保存后刷新 feed 展示（不发起网络请求）。 */
  async refreshSettings(): Promise<AppSettings> {
    const settings = await this.options.settings.get();
    this.patch({ feedUrl: settings.updateFeedUrl });
    return settings;
  }

  async check(): Promise<UpdateStatus> {
    if (!this.status.supported) {
      throw new UserFacingError('update-unsupported', this.status.reason || '当前环境不支持应用自动更新');
    }
    const settings = await this.options.settings.get();
    const feedUrl = settings.updateFeedUrl?.trim();
    this.patch({ feedUrl: settings.updateFeedUrl, error: undefined });
    if (!feedUrl) {
      throw new UserFacingError('update-no-feed', '请先在「应用设置」中填写更新源地址（GitHub Releases 地址可一键填入）');
    }
    this.patch({ checking: true });
    try {
      this.options.autoUpdater.setFeedURL({ url: feedUrl });
      this.options.autoUpdater.checkForUpdates();
    } catch (error) {
      this.patch({ checking: false, error: errorMessage(error) });
    }
    return this.getStatus();
  }

  /** 启动后延迟静默检查；关闭自动检查、无 feed 或不支持时直接跳过。 */
  scheduleAutoCheck(delayMs = 30_000): void {
    void this.options.settings.get().then((settings) => {
      if (!settings.autoCheckUpdates || !settings.updateFeedUrl || !this.status.supported) return;
      const timer = setTimeout(() => {
        void this.check().catch(() => undefined);
      }, delayMs);
      timer.unref?.();
    }).catch(() => undefined);
  }

  install(): { ok: boolean; message: string } {
    if (!this.status.supported) {
      throw new UserFacingError('update-unsupported', this.status.reason || '当前环境不支持应用自动更新');
    }
    if (!this.status.downloaded) {
      throw new UserFacingError('update-not-downloaded', '新版本尚未下载完成，请稍后再试');
    }
    if (this.isDeployActive()) {
      throw new UserFacingError('update-deploy-active', '发布任务进行中，完成后再更新；重启会中断当前发布');
    }
    this.options.autoUpdater.quitAndInstall();
    return { ok: true, message: '正在准备重启并安装新版本…' };
  }

  private patch(partial: Partial<UpdateStatus>): void {
    this.status = { ...this.status, ...partial };
    for (const listener of this.listeners) listener(this.getStatus());
  }
}

function parseVersion(releaseName: unknown): string | undefined {
  if (typeof releaseName !== 'string') return undefined;
  return /(\d+\.\d+\.\d+(?:\.\d+)?)/u.exec(releaseName)?.[1];
}
