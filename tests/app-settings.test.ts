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
      const saved = await service.save({ updateFeedUrl: ' https://example.com/releases/latest/download ', autoCheckUpdates: false, closeToTray: false, launchAtLogin: true });
      expect(saved).toEqual({ updateFeedUrl: 'https://example.com/releases/latest/download', autoCheckUpdates: false, closeToTray: false, launchAtLogin: true });
      expect(await service.get()).toEqual(saved);
      const entries = await fs.readdir(path.dirname(file));
      expect(entries.filter((item) => item.endsWith('.tmp'))).toHaveLength(0);

      // 空字符串清空 feed（关闭更新）；布尔开关缺省/非法时回退默认（托盘驻留默认开，自启默认关）。
      expect(await service.save({ updateFeedUrl: '', autoCheckUpdates: undefined as unknown as boolean, closeToTray: undefined as unknown as boolean, launchAtLogin: undefined as unknown as boolean }))
        .toEqual({ updateFeedUrl: undefined, autoCheckUpdates: true, closeToTray: true, launchAtLogin: false });
      expect(await service.save({ updateFeedUrl: '', autoCheckUpdates: true, closeToTray: undefined as unknown as boolean, launchAtLogin: 'yes' as unknown as boolean }))
        .toEqual({ updateFeedUrl: undefined, autoCheckUpdates: true, closeToTray: true, launchAtLogin: false });
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('rejects non-http feed urls', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fe-deployer-app-settings-'));
    try {
      const service = new AppSettingsService(path.join(root, 'app-settings.json'));
      await expect(service.save({ updateFeedUrl: 'file:///C:/releases', autoCheckUpdates: true, closeToTray: true, launchAtLogin: false }))
        .rejects.toMatchObject({ code: 'update-feed-invalid' });
      await expect(service.save({ updateFeedUrl: 'not-a-url', autoCheckUpdates: true, closeToTray: true, launchAtLogin: false }))
        .rejects.toBeInstanceOf(UserFacingError);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
