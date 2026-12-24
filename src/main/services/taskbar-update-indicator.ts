/**
 * Windows 任务栏 overlay 图标：红色圆形底 + 白色感叹号，提示存在待确认的远端更新。
 * 以 data URL 内嵌，避免主进程打包后找不到外部图标资源。
 */
export const UPDATE_OVERLAY_ICON_DATA_URL = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAP0lEQVR42mNgoAX4jwMQrfm9iwtWTNAQXBrRMdE2wwBBl+ByNi4DMAwZxgbgw9R1AcXRSJWERJWkTJXMRCoAAIDHxgzdhRgfAAAAAElFTkSuQmCC';

const OVERLAY_DESCRIPTION = '发现远端分支更新，等待发布确认';

export interface TaskbarWindowLike<Icon> {
  isFocused(): boolean;
  setOverlayIcon(overlay: Icon | null, description: string): void;
  flashFrame(flag: boolean): void;
}

export interface TaskbarUpdateIndicatorOptions<Icon> {
  getWindows: () => TaskbarWindowLike<Icon>[];
  createOverlayIcon: () => Icon;
  platform?: string;
}

/**
 * 任务栏更新提示：
 * - 发现待确认更新时在 Windows 任务栏图标叠加红色角标；
 * - 窗口不在前台时闪烁任务栏图标，直到窗口重新获得焦点；
 * - 重新聚焦只停止闪烁，红色角标保留到待发布更新被处理或被选择「稍后」。
 */
export class TaskbarUpdateIndicator<Icon = unknown> {
  private readonly platform: string;
  private overlayCreated = false;
  private overlayIcon: Icon | undefined;

  constructor(private readonly options: TaskbarUpdateIndicatorOptions<Icon>) {
    this.platform = options.platform ?? process.platform;
  }

  show(options: { flash?: boolean } = {}): void {
    const windows = this.getWindows();
    if (this.platform === 'win32') {
      const overlay = this.getOverlayIcon();
      if (overlay !== undefined) {
        for (const window of windows) {
          this.callSafely(() => window.setOverlayIcon(overlay, OVERLAY_DESCRIPTION));
        }
      }
    }
    if (options.flash) {
      for (const window of windows) {
        if (!window.isFocused()) this.callSafely(() => window.flashFrame(true));
      }
    }
  }

  /** 窗口重新获得焦点：停止闪烁，但保留红色角标。 */
  handleWindowFocus(): void {
    this.stopFlashing();
  }

  stopFlashing(): void {
    for (const window of this.getWindows()) this.callSafely(() => window.flashFrame(false));
  }

  /** 没有待处理的可见更新：移除红色角标并停止闪烁。 */
  clear(): void {
    for (const window of this.getWindows()) {
      if (this.platform === 'win32') this.callSafely(() => window.setOverlayIcon(null, ''));
      this.callSafely(() => window.flashFrame(false));
    }
  }

  private getOverlayIcon(): Icon | undefined {
    if (this.overlayCreated) return this.overlayIcon;
    this.overlayCreated = true;
    try {
      this.overlayIcon = this.options.createOverlayIcon();
    } catch {
      this.overlayIcon = undefined;
    }
    return this.overlayIcon;
  }

  private getWindows(): TaskbarWindowLike<Icon>[] {
    try {
      return this.options.getWindows();
    } catch {
      return [];
    }
  }

  private callSafely(action: () => void): void {
    try {
      action();
    } catch {
      /* 任务栏提示失败不应影响监听检查或业务状态 */
    }
  }
}
