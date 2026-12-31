import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { UpdateService, isSquirrelInstall, type AutoUpdaterLike } from '../src/main/services/update-service';
import type { AppSettings } from '../src/shared/update-types';

class FakeUpdater implements AutoUpdaterLike {
  readonly handlers = new Map<string, (...args: unknown[]) => void>();
  readonly feedUrls: string[] = [];
  checks = 0;
  installs = 0;

  setFeedURL(options: { url: string }): void { this.feedUrls.push(options.url); }
  checkForUpdates(): void { this.checks += 1; }
  quitAndInstall(): void { this.installs += 1; }
  on(event: string, listener: (...args: unknown[]) => void): void { this.handlers.set(event, listener); }
  emit(event: string, ...args: unknown[]): void { this.handlers.get(event)?.(...args); }
}

function fakeSettings(initial: AppSettings = { autoCheckUpdates: true, updateFeedUrl: 'https://example.com/releases/latest/download', closeToTray: true, launchAtLogin: false }) {
  let current = initial;
  return {
    get: async () => current,
    set: (next: AppSettings) => { current = next; },
  };
}

function squirrelExecutable(root: string): { execPath: string; rootDirectory: string } {
  const rootDirectory = path.join(root, 'FE-Deployer');
  const appDirectory = path.join(rootDirectory, 'app-1.0.0');
  return { execPath: path.join(appDirectory, 'FE-Deployer.exe'), rootDirectory };
}

describe('Squirrel install detection', () => {
  it('detects Update.exe in the application directory or its parent', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fe-deployer-squirrel-'));
    try {
      const { execPath, rootDirectory } = squirrelExecutable(root);
      expect(isSquirrelInstall(execPath)).toBe(false);
      await fs.mkdir(rootDirectory, { recursive: true });
      await fs.writeFile(path.join(rootDirectory, 'Update.exe'), '');
      expect(isSquirrelInstall(execPath)).toBe(true);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

describe('UpdateService', () => {
  it('disables updates outside a packaged Windows Squirrel install', async () => {
    const updater = new FakeUpdater();
    const service = new UpdateService({ settings: fakeSettings(), autoUpdater: updater, platform: 'linux', isPackaged: true, execPath: '/opt/app', currentVersion: '1.0.0' });
    expect(service.getStatus().supported).toBe(false);
    expect(service.getStatus().reason).toContain('Windows');
    await expect(service.check()).rejects.toMatchObject({ code: 'update-unsupported' });

    const dev = new UpdateService({ settings: fakeSettings(), autoUpdater: updater, platform: 'win32', isPackaged: false, execPath: 'C:\\app\\app.exe' });
    expect(dev.getStatus().reason).toContain('开发模式');
  });

  it('requires a feed url and transitions through available/downloaded states', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fe-deployer-updates-'));
    try {
      const { execPath, rootDirectory } = squirrelExecutable(root);
      await fs.mkdir(rootDirectory, { recursive: true });
      await fs.writeFile(path.join(rootDirectory, 'Update.exe'), '');
      const settings = fakeSettings({ autoCheckUpdates: true, updateFeedUrl: undefined, closeToTray: true, launchAtLogin: false });
      const updater = new FakeUpdater();
      const service = new UpdateService({ settings, autoUpdater: updater, platform: 'win32', isPackaged: true, execPath, currentVersion: '1.0.0' });
      const statuses: string[] = [];
      service.subscribe((status) => statuses.push(status.checking ? 'checking' : status.downloaded ? 'downloaded' : 'idle'));
      service.start();

      await expect(service.check()).rejects.toMatchObject({ code: 'update-no-feed' });
      expect(updater.checks).toBe(0);

      settings.set({ autoCheckUpdates: true, updateFeedUrl: 'https://github.com/2556588/FE-DEPLOYER/releases/latest/download', closeToTray: true, launchAtLogin: false });
      const checking = service.check();
      await Promise.resolve(); // check() 先异步读设置，再置 checking
      expect(service.getStatus().checking).toBe(true);
      updater.emit('update-available');
      expect(service.getStatus().available).toBe(true);
      updater.emit('update-downloaded', {}, '', 'FE Deployer 1.0.1');
      expect(service.getStatus()).toMatchObject({ downloaded: true, latestVersion: '1.0.1', checking: false });
      await checking;

      expect(updater.feedUrls).toEqual(['https://github.com/2556588/FE-DEPLOYER/releases/latest/download']);
      expect(statuses).toContain('checking');
      expect(statuses).toContain('downloaded');
      expect(updater.installs).toBe(0);
      service.install();
      expect(updater.installs).toBe(1);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('refuses to install while a deployment is active or before download completes', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fe-deployer-updates-'));
    try {
      const { execPath, rootDirectory } = squirrelExecutable(root);
      await fs.mkdir(rootDirectory, { recursive: true });
      await fs.writeFile(path.join(rootDirectory, 'Update.exe'), '');
      const updater = new FakeUpdater();
      let deploying = false;
      const service = new UpdateService({ settings: fakeSettings(), autoUpdater: updater, platform: 'win32', isPackaged: true, execPath, currentVersion: '1.0.0', isDeployActive: () => deploying });
      service.start();
      expect(() => service.install()).toThrow(/尚未下载完成/u);

      updater.emit('update-downloaded', {}, '', '1.0.1');
      deploying = true;
      expect(() => service.install()).toThrow(/发布任务进行中/u);
      expect(updater.installs).toBe(0);
      deploying = false;
      expect(service.install().ok).toBe(true);
      expect(updater.installs).toBe(1);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('reports errors without leaving the checking state stuck', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fe-deployer-updates-'));
    try {
      const { execPath, rootDirectory } = squirrelExecutable(root);
      await fs.mkdir(rootDirectory, { recursive: true });
      await fs.writeFile(path.join(rootDirectory, 'Update.exe'), '');
      const updater = new FakeUpdater();
      const service = new UpdateService({ settings: fakeSettings(), autoUpdater: updater, platform: 'win32', isPackaged: true, execPath, currentVersion: '1.0.0' });
      service.start();
      await service.check();
      updater.emit('error', new Error('network down'));
      expect(service.getStatus()).toMatchObject({ checking: false, available: false });
      expect(service.getStatus().error).toContain('network down');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
