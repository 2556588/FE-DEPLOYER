import { TrayService, TRAY_ALERT_ICON_DATA_URL, TRAY_ICON_DATA_URL } from '../src/main/services/tray-service';
import type { TrayMenuTemplate } from '../src/main/services/tray-service';

interface FakeTray {
  tooltips: string[];
  menus: TrayMenuTemplate[][];
  clicks: string[];
  clickListeners: Array<() => void>;
  images: Array<{ id: string }>;
  destroyed: boolean;
  setImage(image: { id: string }): void;
  setToolTip(tip: string): void;
  setContextMenu(menu: TrayMenuTemplate[]): void;
  on(event: string, listener: () => void): void;
  destroy(): void;
}

function createFakeTray(): FakeTray {
  const fake: FakeTray = {
    tooltips: [],
    menus: [],
    clicks: [],
    clickListeners: [],
    images: [],
    destroyed: false,
    setImage(image) { fake.images.push(image); },
    setToolTip(tip) { fake.tooltips.push(tip); },
    setContextMenu(menu) { fake.menus.push(menu); },
    on(event, listener) { fake.clicks.push(event); fake.clickListeners.push(listener); },
    destroy() { fake.destroyed = true; },
  };
  return fake;
}

function buildOptions(
  fake: FakeTray,
  overrides: {
    createTray?: () => FakeTray;
    actions?: { showMainWindow?: () => void; quit?: () => void; stopAllDevServers?: () => void };
  } = {},
) {
  return {
    createIcon: () => ({ id: 'icon' }),
    createAlertIcon: () => ({ id: 'alert-icon' }),
    createTray: overrides.createTray ?? ((): FakeTray => fake),
    createMenu: (template: TrayMenuTemplate[]) => template,
    actions: {
      showMainWindow: overrides.actions?.showMainWindow ?? vi.fn(),
      quit: overrides.actions?.quit ?? vi.fn(),
      stopAllDevServers: overrides.actions?.stopAllDevServers,
    },
  };
}

describe('TrayService', () => {
  it('uses non-empty embedded PNG data URLs for both tray icons', () => {
    for (const dataUrl of [TRAY_ICON_DATA_URL, TRAY_ALERT_ICON_DATA_URL]) {
      expect(dataUrl.startsWith('data:image/png;base64,')).toBe(true);
      expect(dataUrl.length).toBeGreaterThan(200);
    }
    // 告警图标是在原图标基础上叠加红点生成的独立 PNG，两者不同。
    expect(TRAY_ALERT_ICON_DATA_URL).not.toEqual(TRAY_ICON_DATA_URL);
  });

  it('creates the tray with tooltip, context menu and click handlers', () => {
    const fake = createFakeTray();
    const showMainWindow = vi.fn();
    const quit = vi.fn();
    const service = new TrayService(buildOptions(fake, { actions: { showMainWindow, quit } }));

    expect(service.create()).toBe(true);
    expect(fake.tooltips).toEqual(['FE Deployer — 前端构建发布台']);
    expect(fake.menus).toHaveLength(1);
    const menu = fake.menus[0]!;
    expect(menu.map((item) => item.label)).toEqual(['打开主窗口', '退出']);
    menu[0]!.click();
    menu[1]!.click();
    expect(showMainWindow).toHaveBeenCalledTimes(1);
    expect(quit).toHaveBeenCalledTimes(1);
    expect(fake.clicks).toEqual(['click', 'double-click']);
    // 左键/双击托盘只恢复窗口，不触发退出。
    for (const listener of fake.clickListeners) listener();
    expect(showMainWindow).toHaveBeenCalledTimes(3);
    expect(quit).toHaveBeenCalledTimes(1);

    // 重复 create 复用既有托盘，不重复创建。
    expect(service.create()).toBe(true);
    expect(fake.menus).toHaveLength(1);
  });

  it('returns false and keeps running when tray creation fails', () => {
    const service = new TrayService(buildOptions(createFakeTray(), {
      createTray: () => { throw new Error('no tray'); },
    }));
    expect(service.create()).toBe(false);
    expect(() => service.destroy()).not.toThrow();
  });

  it('destroys the tray safely and tolerates a throwing destroy', () => {
    const fake = createFakeTray();
    const service = new TrayService(buildOptions(fake));
    service.create();
    service.destroy();
    expect(fake.destroyed).toBe(true);
    // 重复 destroy / destroy 前未创建都是安全空操作。
    expect(() => service.destroy()).not.toThrow();
  });

  it('swallows errors thrown by the tray destroy implementation', () => {
    const service = new TrayService({
      createIcon: () => ({ id: 'icon' }),
      createAlertIcon: () => ({ id: 'alert-icon' }),
      createTray: () => ({
        ...createFakeTray(),
        destroy() { throw new Error('destroy failed'); },
      }),
      createMenu: (template) => template,
      actions: { showMainWindow: () => undefined, quit: () => undefined },
    });
    expect(service.create()).toBe(true);
    expect(() => service.destroy()).not.toThrow();
  });

  it('toggles the alert icon exactly once per state change', () => {
    const fake = createFakeTray();
    const service = new TrayService(buildOptions(fake));
    // 未创建托盘前是空操作。
    service.setAlert(true);
    expect(fake.images).toHaveLength(0);

    service.create();
    service.setAlert(true);
    expect(fake.images).toEqual([{ id: 'alert-icon' }]);
    // 状态未变化时不再切换。
    service.setAlert(true);
    expect(fake.images).toHaveLength(1);
    service.setAlert(false);
    expect(fake.images).toEqual([{ id: 'alert-icon' }, { id: 'icon' }]);
    service.setAlert(false);
    expect(fake.images).toHaveLength(2);
  });

  it('swallows errors thrown by setImage', () => {
    const service = new TrayService({
      createIcon: () => ({ id: 'icon' }),
      createAlertIcon: () => ({ id: 'alert-icon' }),
      createTray: () => ({
        ...createFakeTray(),
        setImage() { throw new Error('setImage failed'); },
      }),
      createMenu: (template) => template,
      actions: { showMainWindow: () => undefined, quit: () => undefined },
    });
    expect(service.create()).toBe(true);
    expect(() => service.setAlert(true)).not.toThrow();
    expect(() => service.setAlert(false)).not.toThrow();
  });

  it('refreshes tooltip and menu with running server and pending update counts', () => {
    const fake = createFakeTray();
    const stopAll = vi.fn();
    const service = new TrayService(buildOptions(fake, { actions: { stopAllDevServers: stopAll } }));
    service.create();
    expect(fake.menus.at(-1)!.map((item) => item.label)).toEqual(['打开主窗口', '退出']);

    service.updateStatus({ runningServers: 2, pendingUpdates: 1 });
    expect(fake.tooltips.at(-1)).toContain('托管服务 2 个运行中');
    expect(fake.tooltips.at(-1)).toContain('待发布更新 1 条');
    const menu = fake.menus.at(-1)!;
    expect(menu.map((item) => item.label)).toEqual(['打开主窗口', '停止全部托管服务（2）', '退出']);
    menu[1]!.click();
    expect(stopAll).toHaveBeenCalledTimes(1);

    // 归零后菜单恢复基础两项、tooltip 回到默认文案。
    service.updateStatus({ runningServers: 0, pendingUpdates: 0 });
    expect(fake.menus.at(-1)!.map((item) => item.label)).toEqual(['打开主窗口', '退出']);
    expect(fake.tooltips.at(-1)).toBe('FE Deployer — 前端构建发布台');
  });

  it('records status before create and applies it once the tray exists', () => {
    const fake = createFakeTray();
    const service = new TrayService(buildOptions(fake, { actions: { stopAllDevServers: vi.fn() } }));
    expect(() => service.updateStatus({ runningServers: 1, pendingUpdates: 0 })).not.toThrow();
    expect(fake.tooltips).toHaveLength(0);
    service.create();
    expect(fake.tooltips[0]).toContain('托管服务 1 个运行中');
    expect(fake.menus[0]!.map((item) => item.label)).toContain('停止全部托管服务（1）');
  });

  it('keeps the base menu when the stop-all action is not provided', () => {
    const fake = createFakeTray();
    const service = new TrayService(buildOptions(fake));
    service.create();
    service.updateStatus({ runningServers: 3, pendingUpdates: 2 });
    expect(fake.menus.at(-1)!.map((item) => item.label)).toEqual(['打开主窗口', '退出']);
    expect(fake.tooltips.at(-1)).toContain('托管服务 3 个运行中');
  });
});
