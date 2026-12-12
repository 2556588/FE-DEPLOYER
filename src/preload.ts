import { contextBridge, ipcRenderer } from 'electron';
import type { FeDeployerApi } from './shared/ipc-types';

const api: FeDeployerApi = {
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
};

contextBridge.exposeInMainWorld('feDeployer', api);
