import { contextBridge, ipcRenderer } from 'electron';
import type { FeDeployerApi } from './shared/ipc-types';

const api: FeDeployerApi = {
  branchMonitor: {
    getStatus: () => ipcRenderer.invoke('branch-monitor:status'),
    getHistory: (configId) => ipcRenderer.invoke('branch-monitor:history', configId),
    checkNow: (configId) => ipcRenderer.invoke('branch-monitor:check', configId),
    resolve: (configId, action, releaseNotes, confirmation) => ipcRenderer.invoke('branch-monitor:resolve', configId, action, releaseNotes, confirmation),
    onUpdate: (listener) => {
      const handler = (_event: Electron.IpcRendererEvent, status: Parameters<typeof listener>[0]): void => listener(status);
      ipcRenderer.on('branch-monitor:update', handler);
      return () => ipcRenderer.removeListener('branch-monitor:update', handler);
    },
    onCheck: (listener) => {
      const handler = (_event: Electron.IpcRendererEvent, record: Parameters<typeof listener>[0]): void => listener(record);
      ipcRenderer.on('branch-monitor:checked', handler);
      return () => ipcRenderer.removeListener('branch-monitor:checked', handler);
    },
    onNavigate: (listener) => {
      const handler = (_event: Electron.IpcRendererEvent, target: Parameters<typeof listener>[0]): void => listener(target);
      ipcRenderer.on('branch-monitor:navigate', handler);
      return () => ipcRenderer.removeListener('branch-monitor:navigate', handler);
    },
  },
  config: {
    list: () => ipcRenderer.invoke('config:list'),
    load: (id) => ipcRenderer.invoke('config:load', id),
    create: (displayName) => ipcRenderer.invoke('config:create', displayName),
    duplicate: (id, displayName) => ipcRenderer.invoke('config:duplicate', id, displayName),
    delete: (id) => ipcRenderer.invoke('config:delete', id),
    importFile: (filePath, requestedId) => ipcRenderer.invoke('config:import', filePath, requestedId),
    importJson: (raw, requestedId) => ipcRenderer.invoke('config:import-json', raw, requestedId),
    save: (request) => ipcRenderer.invoke('config:save', request),
  },
  dialog: {
    chooseDirectory: (defaultPath) => ipcRenderer.invoke('dialog:choose-directory', defaultPath),
    chooseFile: () => ipcRenderer.invoke('dialog:choose-file'),
  },
  project: {
    inspect: (directory) => ipcRenderer.invoke('project:inspect', directory),
  },
  git: {
    status: (directory) => ipcRenderer.invoke('git:status', directory),
    refs: (directory, remote) => ipcRenderer.invoke('git:refs', directory, remote),
  },
  ssh: {
    test: (config, credentials, trustUnknownHost, environmentId) => ipcRenderer.invoke('ssh:test', config, credentials, trustUnknownHost, environmentId),
  },
  deploy: {
    start: (request) => ipcRenderer.invoke('deploy:start', request),
    cancel: () => ipcRenderer.invoke('deploy:cancel'),
    preview: (config, credentials, trustUnknownHost, environmentId) => ipcRenderer.invoke('deploy:preview', config, credentials, trustUnknownHost, environmentId),
    remoteReleases: (config, credentials, trustUnknownHost, environmentId) => ipcRenderer.invoke('deploy:remote-releases', config, credentials, trustUnknownHost, environmentId),
    rollbackTo: (config, credentials, trustUnknownHost, releaseId, kind, environmentId) => ipcRenderer.invoke('deploy:remote-rollback', config, credentials, trustUnknownHost, releaseId, kind, environmentId),
    versionDiff: (config, fromCommit, toCommit) => ipcRenderer.invoke('deploy:version-diff', config, fromCommit, toCommit),
    onProgress: (listener) => {
      const handler = (_event: Electron.IpcRendererEvent, progress: Parameters<typeof listener>[0]): void => listener(progress);
      ipcRenderer.on('deploy:progress', handler);
      return () => ipcRenderer.removeListener('deploy:progress', handler);
    },
  },
  recovery: {
    list: () => ipcRenderer.invoke('recovery:list'),
    restore: (sessionId) => ipcRenderer.invoke('recovery:restore', sessionId),
    discard: (sessionId) => ipcRenderer.invoke('recovery:discard', sessionId),
  },
  history: {
    list: () => ipcRenderer.invoke('history:list'),
  },
  dashboard: {
    overview: () => ipcRenderer.invoke('dashboard:overview'),
    refreshRemote: () => ipcRenderer.invoke('dashboard:refresh-remote'),
    onRemoteProgress: (listener) => {
      const handler = (_event: Electron.IpcRendererEvent, result: Parameters<typeof listener>[0]): void => listener(result);
      ipcRenderer.on('dashboard:remote-progress', handler);
      return () => ipcRenderer.removeListener('dashboard:remote-progress', handler);
    },
  },
  taskQueue: {
    list: () => ipcRenderer.invoke('task-queue:list'),
    onUpdated: (listener) => {
      const handler = (_event: Electron.IpcRendererEvent, entries: Parameters<typeof listener>[0]): void => listener(entries);
      ipcRenderer.on('task-queue:updated', handler);
      return () => ipcRenderer.removeListener('task-queue:updated', handler);
    },
  },
  appSettings: {
    get: () => ipcRenderer.invoke('app-settings:get'),
    save: (settings) => ipcRenderer.invoke('app-settings:save', settings),
  },
  update: {
    getStatus: () => ipcRenderer.invoke('update:get-status'),
    check: () => ipcRenderer.invoke('update:check'),
    install: () => ipcRenderer.invoke('update:install'),
    onStatus: (listener) => {
      const handler = (_event: Electron.IpcRendererEvent, status: Parameters<typeof listener>[0]): void => listener(status);
      ipcRenderer.on('update:status', handler);
      return () => ipcRenderer.removeListener('update:status', handler);
    },
  },
  projects: {
    list: () => ipcRenderer.invoke('projects:list'),
    get: (id) => ipcRenderer.invoke('projects:get', id),
    save: (input, envUpdates, options) => ipcRenderer.invoke('projects:save', input, envUpdates, options),
    delete: (id) => ipcRenderer.invoke('projects:delete', id),
    findByDirectory: (directory) => ipcRenderer.invoke('projects:find-by-directory', directory),
    revealEnv: (projectId, presetId) => ipcRenderer.invoke('projects:reveal-env', projectId, presetId),
    discoverScripts: (directory) => ipcRenderer.invoke('projects:discover-scripts', directory),
    suggestFromDeployConfigs: () => ipcRenderer.invoke('projects:suggest'),
    scanRoots: () => ipcRenderer.invoke('projects:scan'),
  },
  devServer: {
    list: () => ipcRenderer.invoke('dev-server:list'),
    start: (request) => ipcRenderer.invoke('dev-server:start', request),
    stop: (id) => ipcRenderer.invoke('dev-server:stop', id),
    restart: (id) => ipcRenderer.invoke('dev-server:restart', id),
    logs: (id) => ipcRenderer.invoke('dev-server:logs', id),
  },
  ports: {
    list: () => ipcRenderer.invoke('ports:list'),
    kill: (pid) => ipcRenderer.invoke('ports:kill', pid),
  },
  vault: {
    list: () => ipcRenderer.invoke('vault:list'),
    save: (entry, options) => ipcRenderer.invoke('vault:save', entry, options),
    delete: (id) => ipcRenderer.invoke('vault:delete', id),
    revealSecret: (id) => ipcRenderer.invoke('vault:reveal-secret', id),
    copySecret: (id) => ipcRenderer.invoke('vault:copy-secret', id),
    runCommand: (request) => ipcRenderer.invoke('vault:run-command', request),
  },
  bundle: {
    previewExport: (options) => ipcRenderer.invoke('bundle:preview-export', options),
    export: (options, target) => ipcRenderer.invoke('bundle:export', options, target),
    previewImport: (filePath) => ipcRenderer.invoke('bundle:preview-import', filePath),
    import: (filePath, options) => ipcRenderer.invoke('bundle:import', filePath, options),
  },
  workbench: {
    launchers: () => ipcRenderer.invoke('workbench:launchers'),
    openInLauncher: (launcherId, targetPath, customPath) => ipcRenderer.invoke('workbench:open-in-launcher', launcherId, targetPath, customPath),
    openExternalUrl: (url) => ipcRenderer.invoke('workbench:open-url', url),
    hotkeyStatus: () => ipcRenderer.invoke('workbench:hotkey-status'),
    onOpenPalette: (listener) => {
      const handler = (): void => listener();
      ipcRenderer.on('workbench:open-palette', handler);
      return () => ipcRenderer.removeListener('workbench:open-palette', handler);
    },
  },
};

contextBridge.exposeInMainWorld('feDeployer', api);
