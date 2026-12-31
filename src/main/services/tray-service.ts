/**
 * 系统托盘常驻：关闭窗口最小化到托盘后，分支监听、系统通知与任务栏角标继续工作。
 * 托盘图标以 data URL 内嵌，避免主进程打包后找不到外部图标资源。
 * 告警图标 = 原图标右下角叠加红点，有待发布更新时通过 setAlert 切换。
 */
export const TRAY_ICON_DATA_URL = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAB40lEQVR42sXX3UrrQBAH8LnoWxUKQRBEEEEQQRBBEEGQBUEEs7v/IEKhfZeThzhv4VXA2+aj+eRwOHMIak2jNbtV04EfdAsz/4HedIhWlDetHG9aCW9a4YvqGQ6ZljephDepAm9S8TerZ4rVweNy4I1L3xuX/MPqjMH7BR5K33souSf+UjjuS4H7knv29nMARQAU3LPgOVwWDmTBG+IQ7gqBu4I3RBBuc+A2Z1uvtU5vAwg3OXCTs4122fY3gPR1Dn2ds4122fY3gLTIoEXGpj4qm/4WkL7KoK8yNrWqbGY0gPRlBn2ZsYnPynRGC0hfpNAXKXdZCmu9m99bAunzFPo85S5LQY13+7MlkD5Loc9S7rII+eC9tJzBrAaQOp1Dnc65y2uZvg2B1Mkc6mTOthaBa/Q2gNRxAnWcsK3FAmv0NoDUUQJ1lLCtxQJr9DaA1GECdZjwhoDUQQx1EPOGgOR+DLkfc5enx7/8p+JPpdE//u1XbDLvBUjuxULuxdzFeIFfFZvMeyFI7kaO3I14Q54PFrkTBXIn4p4Fi3/FcjsScjvini1fSXIr9OVWyD3x311GrhMOXCf0XSfkH1ZnDFbeiO4oFO4oDNxRyN+snimMr2R3OHPc4Uy4wxm+qJ6x8jz/D5HhxvoPiI2gAAAAAElFTkSuQmCC';

export const TRAY_ALERT_ICON_DATA_URL = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAACgElEQVR42sXX0WraUBgH8HMhfYHebM/iULOOrtIpQkEKhVIQSkEogUKVNSfnC6Wg04t1L9BtfQGhvSh9CDe6y41uwnYlTYwxJoyxb0SnS9LGnFRnP/ihJznn/L+YXBhCAkqp24JSt0WlbsOUnD0EwltKzRaVmt1SajbOmLOnGBxcsWJKxWooFQv/MycjdruBI6uhHFk4Jw1POBxaIhxaOGf/bgdAvwXQxzlrDcNpXwDaxwciEDjoi3DQxwciEiibAGUToxrVfda6AIF9E2DfxCj8FXW9CxC2ZwLbMzEKf0Vd7wKEiT1gYg953VVR1vsAYbs9YLs95BVUUfZwAcKKPWDFHvKYVLx7+ABhOwawHQPDeMJ8Y/fxiICwbQPYtoFhPEGusf97REBYwQBWMDDMOOSOsac5jr1cgMhbXZC3uhhmVLxjTkDkzS7Im12Mahx4j7UuQOQNHeQNHaMaNxAy79X6N3yT/zT4vOM8EHldB3ldx6jGDQScP81d4ofnZWwLWTSTycGnM3aOu+YBkfM6yHkdZ+n8xdtBaBDn/N+5QOS1DshrHZyV08zlxPARZ56TTWiuAzTXwTDfP//CnzZOZGi/8UfhJVcDzWdlZ18gNNsRabaDYbgauG6jvpLlaqCdymI187VK6Kom0FUNZ+E4fcUVPnKcvioO/hfStNaiaQ2nVV25HlwZ7y/waGHh8bCBZU2kyxrOQlMo8T0DQgk97wZ0SW3QJRWn9f7pBVcDq4uLWU8DkqDGJEFtSIKK0zpLnUwMP0udlALfEaWEKkoJtSUlVJzGu8QFNpMlbCczw3uezAzGt648sJH4jSDFb0QpfgPTqMS/VF8/+VgcP3C++gNQIbAwPs97AwAAAABJRU5ErkJggg==';

const TRAY_TOOLTIP = 'FE Deployer — 前端构建发布台';

export interface TrayMenuTemplate {
  label: string;
  click(): void;
}

export interface TrayActions {
  showMainWindow(): void;
  quit(): void;
  /** 托盘菜单「停止全部托管服务」；未提供时不显示该菜单项。 */
  stopAllDevServers?: () => void;
}

/** 托盘状态摘要：tooltip 与菜单动态展示运行中的托管服务与待发布更新数。 */
export interface TrayStatus {
  runningServers: number;
  pendingUpdates: number;
}

export interface TrayLike<Icon, Menu> {
  setImage(image: Icon): void;
  setToolTip(tip: string): void;
  setContextMenu(menu: Menu): void;
  on(event: string, listener: () => void): void;
  destroy(): void;
}

export interface TrayServiceOptions<Icon, Menu> {
  createIcon(): Icon;
  createAlertIcon(): Icon;
  createTray(icon: Icon): TrayLike<Icon, Menu>;
  createMenu(template: TrayMenuTemplate[]): Menu;
  actions: TrayActions;
}

/**
 * 托盘生命周期与菜单动作的独立封装：
 * - 左键/双击托盘恢复并聚焦主窗口；
 * - 右键菜单提供「打开主窗口」与「退出」；
 * - setAlert 切换红点角标（有待发布更新时提醒）；
 * - 所有 Electron 调用失败只吞掉错误，不影响发布任务。
 */
export class TrayService<Icon = unknown, Menu = unknown> {
  private tray: TrayLike<Icon, Menu> | undefined;
  private normalIcon: Icon | undefined;
  private alertIcon: Icon | undefined;
  private alertEnabled = false;
  private status: TrayStatus | undefined;

  constructor(private readonly options: TrayServiceOptions<Icon, Menu>) {}

  /** 创建托盘；平台不支持或创建失败时返回 false，调用方按无托盘继续运行。 */
  create(): boolean {
    if (this.tray) return true;
    try {
      const icon = this.options.createIcon();
      const alertIcon = this.options.createAlertIcon();
      const tray = this.options.createTray(icon);
      tray.setToolTip(this.tooltipText());
      tray.setContextMenu(this.options.createMenu(this.buildMenu()));
      tray.on('click', () => this.options.actions.showMainWindow());
      tray.on('double-click', () => this.options.actions.showMainWindow());
      this.tray = tray;
      this.normalIcon = icon;
      this.alertIcon = alertIcon;
      this.alertEnabled = false;
      return true;
    } catch {
      this.tray = undefined;
      this.normalIcon = undefined;
      this.alertIcon = undefined;
      this.alertEnabled = false;
      return false;
    }
  }

  /** 刷新状态摘要（tooltip 与菜单）；未创建托盘时仅记录，create 后生效。 */
  updateStatus(status: TrayStatus): void {
    this.status = { ...status };
    const tray = this.tray;
    if (!tray) return;
    try {
      tray.setToolTip(this.tooltipText());
    } catch {
      /* tooltip 刷新失败不影响发布 */
    }
    try {
      tray.setContextMenu(this.options.createMenu(this.buildMenu()));
    } catch {
      /* 菜单刷新失败不影响发布 */
    }
  }

  private tooltipText(): string {
    const status = this.status;
    if (!status || (status.runningServers <= 0 && status.pendingUpdates <= 0)) return TRAY_TOOLTIP;
    const parts: string[] = [];
    if (status.runningServers > 0) parts.push(`托管服务 ${status.runningServers} 个运行中`);
    if (status.pendingUpdates > 0) parts.push(`待发布更新 ${status.pendingUpdates} 条`);
    return `${TRAY_TOOLTIP}\n${parts.join(' · ')}`;
  }

  private buildMenu(): TrayMenuTemplate[] {
    const template: TrayMenuTemplate[] = [
      { label: '打开主窗口', click: () => this.options.actions.showMainWindow() },
    ];
    const runningServers = this.status?.runningServers ?? 0;
    if (runningServers > 0 && this.options.actions.stopAllDevServers) {
      template.push({ label: `停止全部托管服务（${runningServers}）`, click: () => this.options.actions.stopAllDevServers?.() });
    }
    template.push({ label: '退出', click: () => this.options.actions.quit() });
    return template;
  }

  /** 切换红点角标；未创建托盘或状态未变化时是空操作，切换失败只吞掉错误。 */
  setAlert(enabled: boolean): void {
    if (!this.tray || this.alertEnabled === enabled) return;
    const image = enabled ? this.alertIcon : this.normalIcon;
    if (!image) return;
    try {
      this.tray.setImage(image);
      this.alertEnabled = enabled;
    } catch {
      /* 图标切换失败不影响监听与发布 */
    }
  }

  destroy(): void {
    const tray = this.tray;
    this.tray = undefined;
    this.normalIcon = undefined;
    this.alertIcon = undefined;
    this.alertEnabled = false;
    if (!tray) return;
    try {
      tray.destroy();
    } catch {
      /* 退出清理失败无需处理 */
    }
  }
}
