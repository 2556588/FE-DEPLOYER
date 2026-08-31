import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_CONFIG } from '../src/shared/config-schema';
import { DeploymentOrchestrator } from '../src/main/services/deployment-orchestrator';
import { RecoveryService } from '../src/main/services/recovery-service';
import { RemoteDeployService, type RemoteDeploymentState } from '../src/main/services/remote-deploy-service';
import type { SshConnection, SshService } from '../src/main/services/ssh-service';
import type { StoredDeployConfig } from '../src/shared/config-types';

describe('DeploymentOrchestrator', () => {
  it('builds and archives a package-less static project without deleting its output', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fe-deployer-orchestrator-'));
    const projectDirectory = path.join(root, 'project');
    await fs.mkdir(path.join(projectDirectory, 'build'), { recursive: true });
    await fs.writeFile(path.join(projectDirectory, 'build', 'index.html'), '<h1>static</h1>');
    const connection: SshConnection = {
      fingerprint: 'SHA256:test',
      exec: async () => ({ code: 0, stdout: 'ok', stderr: '' }),
      upload: async () => undefined,
      writeFile: async () => undefined,
      close: () => undefined,
    };
    const fakeSsh = { connect: async () => connection } as unknown as SshService;
    const config: StoredDeployConfig = {
      ...structuredClone(DEFAULT_CONFIG),
      id: 'static',
      displayName: 'Static',
      project: { ...structuredClone(DEFAULT_CONFIG.project), directory: projectDirectory },
      server: { ...structuredClone(DEFAULT_CONFIG.server), host: 'test', username: 'deploy', remotePath: '/srv/site' },
      source: { ...structuredClone(DEFAULT_CONFIG.source), defaultRef: '', refType: 'branch' },
    };
    try {
      const result = await new DeploymentOrchestrator({
        workDirectory: path.join(root, 'sessions'),
        recovery: new RecoveryService(path.join(root, 'recovery')),
        ssh: fakeSsh,
        remote: new RemoteDeployService(),
      }).execute({ runtime: { config, credentials: { password: 'not-used-by-fake' } } });
      expect(result.status).toBe('success');
      expect(await fs.readFile(path.join(projectDirectory, 'build', 'index.html'), 'utf8')).toContain('static');
      expect(result.artifact?.archivePath).toMatch(/\.tar\.gz$/u);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('rolls back a remote deployment when cancellation arrives after the remote switch', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fe-deployer-orchestrator-cancel-'));
    const projectDirectory = path.join(root, 'project');
    await fs.mkdir(path.join(projectDirectory, 'build'), { recursive: true });
    await fs.writeFile(path.join(projectDirectory, 'build', 'index.html'), '<h1>static</h1>');
    const connection: SshConnection = {
      fingerprint: 'SHA256:test',
      exec: async () => ({ code: 0, stdout: 'ok', stderr: '' }),
      upload: async () => undefined,
      writeFile: async () => undefined,
      close: () => undefined,
    };
    const fakeSsh = { connect: async () => connection } as unknown as SshService;
    const controller = new AbortController();
    let rollbackCalled = false;
    const remoteState: RemoteDeploymentState = {
      targetPath: '/srv/site',
      packagePath: '/srv/.incoming/release.tar.gz',
      checksumPath: '/srv/.incoming/release.tar.gz.sha256',
      stagePath: '/srv/.site-stage-release',
      releaseId: 'release',
    };
    const fakeRemote = {
      deploy: async (): Promise<RemoteDeploymentState> => {
        controller.abort();
        return remoteState;
      },
      healthCheck: async (): Promise<void> => undefined,
      cleanup: async (): Promise<void> => undefined,
      rollback: async (): Promise<void> => { rollbackCalled = true; },
    } as unknown as RemoteDeployService;
    const config: StoredDeployConfig = {
      ...structuredClone(DEFAULT_CONFIG),
      id: 'cancel-after-remote-switch',
      displayName: 'Cancel after remote switch',
      project: { ...structuredClone(DEFAULT_CONFIG.project), directory: projectDirectory },
      server: { ...structuredClone(DEFAULT_CONFIG.server), host: 'test', username: 'deploy', remotePath: '/srv/site' },
      source: { ...structuredClone(DEFAULT_CONFIG.source), defaultRef: '', refType: 'branch' },
    };
    try {
      const result = await new DeploymentOrchestrator({
        workDirectory: path.join(root, 'sessions'),
        recovery: new RecoveryService(path.join(root, 'recovery')),
        ssh: fakeSsh,
        remote: fakeRemote,
      }).execute({ runtime: { config, credentials: { password: 'not-used-by-fake' } }, signal: controller.signal });
      expect(result.status).toBe('cancelled');
      expect(rollbackCalled).toBe(true);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
