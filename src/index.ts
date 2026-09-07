import { app, BrowserWindow } from 'electron';
import started from 'electron-squirrel-startup';
import path from 'node:path';
import { registerIpcHandlers } from './main/ipc/handlers';
import { ConfigRegistry } from './main/services/config-registry';
import { DeploymentOrchestrator } from './main/services/deployment-orchestrator';
import { GitService } from './main/services/git-service';
import { ProjectInspector } from './main/services/project-inspector';
import { RecoveryService } from './main/services/recovery-service';
import { SshService } from './main/services/ssh-service';
import { loadRendererEntry } from './main/renderer-entry';
import { exitAfterStartupFailure } from './main/startup-failure';
import { completeStartupSmoke, isStartupSmoke } from './main/startup-smoke';

declare const MAIN_WINDOW_WEBPACK_ENTRY: string;
declare const MAIN_WINDOW_PRELOAD_WEBPACK_ENTRY: string;

if (started) app.quit();

let handlersRegistered = false;

async function createWindow(): Promise<void> {
  const configDirectory = path.join(app.getPath('userData'), 'configs');
  const recoveryDirectory = path.join(app.getPath('userData'), 'recovery');
  const workDirectory = path.join(app.getPath('userData'), 'sessions');
  const git = new GitService();
  const recovery = new RecoveryService(recoveryDirectory);
  const registry = new ConfigRegistry({ directory: configDirectory });
  const ssh = new SshService();
  const inspector = new ProjectInspector(git);
  const orchestrator = new DeploymentOrchestrator({ recovery, workDirectory, git, ssh });

  // Clean up orphaned session directories and stale recovery journals from
  // previous runs. This reclaims disk space from node_modules backups that
  // were not removed due to crashes or Windows file-lock issues.
  await recovery.cleanupStale(workDirectory).catch(() => undefined);

  if (!handlersRegistered) {
    registerIpcHandlers({ registry, inspector, git, ssh, recovery, orchestrator, workDirectory });
    handlersRegistered = true;
  }

  const mainWindow = new BrowserWindow({
    width: 1260,
    height: 860,
    minWidth: 1024,
    minHeight: 700,
    backgroundColor: '#f5f7fb',
    webPreferences: {
      preload: MAIN_WINDOW_PRELOAD_WEBPACK_ENTRY,
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
    },
  });
  await loadRendererEntry(mainWindow, MAIN_WINDOW_WEBPACK_ENTRY);
  if (isStartupSmoke(process.argv)) completeStartupSmoke(app, process.stdout);
}

app.whenReady().then(() => createWindow()).catch((error: unknown) => {
  exitAfterStartupFailure(app, error);
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) void createWindow();
});
