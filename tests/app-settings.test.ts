import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AppSettingsService, DEFAULT_APP_SETTINGS } from '../src/main/services/app-settings';
import { UserFacingError } from '../src/shared/errors';

describe('AppSettingsService', () => {
  it('returns defaults for a missing or corrupted settings file', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fe-deployer-app-settings-'));
    try {
      const service = new AppSettingsService(path.join(root, 'app-settings.json'));
      expect(await service.get()).toEqual(DEFAULT_APP_SETTINGS);
      await fs.writeFile(path.join(root, 'app-settings.json'), '{ broken json', 'utf8');
      expect(await service.get()).toEqual(DEFAULT_APP_SETTINGS);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('saves and reloads the feed url and auto-check flag atomically', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fe-deployer-app-settings-'));
    try {
      const file = path.join(root, 'nested', 'app-settings.json');
      const service = new AppSettingsService(file);
      const saved = await service.save({ ...DEFAULT_APP_SETTINGS, updateFeedUrl: ' https://example.com/releases/latest/download ', autoCheckUpdates: false, closeToTray: false, launchAtLogin: true });
      expect(saved).toEqual({
        updateFeedUrl: 'https://example.com/releases/latest/download',
        autoCheckUpdates: false,
        closeToTray: false,
        launchAtLogin: true,
        theme: 'system',
        globalHotkey: undefined,
        clipboardClearSeconds: 30,
        scanRoots: [],
        preferredTerminal: 'windowsTerminal',
        customLauncherPaths: {},
        enabledModules: {},
      });
      expect(await service.get()).toEqual(saved);
      const entries = await fs.readdir(path.dirname(file));
      expect(entries.filter((item) => item.endsWith('.tmp'))).toHaveLength(0);

      // 空字符串清空 feed（关闭更新）；布尔开关缺省/非法时回退默认（托盘驻留默认开，自启默认关）。
      expect(await service.save({ ...DEFAULT_APP_SETTINGS, updateFeedUrl: '', autoCheckUpdates: undefined as unknown as boolean, closeToTray: undefined as unknown as boolean, launchAtLogin: undefined as unknown as boolean }))
        .toEqual({ ...DEFAULT_APP_SETTINGS, updateFeedUrl: undefined, autoCheckUpdates: true, closeToTray: true, launchAtLogin: false });
      expect(await service.save({ ...DEFAULT_APP_SETTINGS, updateFeedUrl: '', autoCheckUpdates: true, closeToTray: undefined as unknown as boolean, launchAtLogin: 'yes' as unknown as boolean }))
        .toEqual({ ...DEFAULT_APP_SETTINGS, updateFeedUrl: undefined, autoCheckUpdates: true, closeToTray: true, launchAtLogin: false });
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('rejects non-http feed urls', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fe-deployer-app-settings-'));
    try {
      const service = new AppSettingsService(path.join(root, 'app-settings.json'));
      await expect(service.save({ ...DEFAULT_APP_SETTINGS, updateFeedUrl: 'file:///C:/releases' }))
        .rejects.toMatchObject({ code: 'update-feed-invalid' });
      await expect(service.save({ ...DEFAULT_APP_SETTINGS, updateFeedUrl: 'not-a-url' }))
        .rejects.toBeInstanceOf(UserFacingError);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('fills workbench defaults for legacy 4-field settings files', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fe-deployer-app-settings-'));
    try {
      const file = path.join(root, 'app-settings.json');
      await fs.writeFile(file, JSON.stringify({ updateFeedUrl: 'https://example.com/latest/download', autoCheckUpdates: false, closeToTray: true, launchAtLogin: false }), 'utf8');
      const service = new AppSettingsService(file);
      expect(await service.get()).toEqual({
        updateFeedUrl: 'https://example.com/latest/download',
        autoCheckUpdates: false,
        closeToTray: true,
        launchAtLogin: false,
        theme: 'system',
        globalHotkey: undefined,
        clipboardClearSeconds: 30,
        scanRoots: [],
        preferredTerminal: 'windowsTerminal',
        customLauncherPaths: {},
        enabledModules: {},
      });
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('normalizes new workbench fields and rejects a negative clipboard delay', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fe-deployer-app-settings-'));
    try {
      const service = new AppSettingsService(path.join(root, 'app-settings.json'));
      const input = {
        updateFeedUrl: '',
        autoCheckUpdates: true,
        closeToTray: true,
        launchAtLogin: false,
        theme: 'dark',
        globalHotkey: '  Alt+Space  ',
        clipboardClearSeconds: 15.9,
        scanRoots: [' D:\\work ', '', 42 as unknown as string],
        preferredTerminal: 'powershell',
        customLauncherPaths: { vscode: 'C:\\Editors\\code.exe', bogus: 3 as unknown as string },
        enabledModules: { projects: true, vault: 'no' as unknown as boolean },
      } as unknown as Parameters<AppSettingsService['save']>[0];
      const saved = await service.save(input);
      expect(saved).toEqual({
        updateFeedUrl: undefined,
        autoCheckUpdates: true,
        closeToTray: true,
        launchAtLogin: false,
        theme: 'dark',
        globalHotkey: 'Alt+Space',
        clipboardClearSeconds: 15,
        scanRoots: ['D:\\work'],
        preferredTerminal: 'powershell',
        customLauncherPaths: { vscode: 'C:\\Editors\\code.exe' },
        enabledModules: { projects: true },
      });
      expect(await service.get()).toEqual(saved);

      // 非法主题回退默认；负数清空秒数显式抛错。
      const invalidInput = { ...input, theme: 'bogus', clipboardClearSeconds: -1 } as unknown as Parameters<AppSettingsService['save']>[0];
      await expect(service.save(invalidInput))
        .rejects.toMatchObject({ code: 'clipboard-clear-invalid' });
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
