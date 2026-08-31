import { DEFAULT_CONFIG } from '../src/shared/config-schema';
import type { ArtifactInfo } from '../src/shared/config-types';
import { UserFacingError } from '../src/shared/errors';
import {
  RemoteDeployService,
  RemoteDeploymentCancelledError,
} from '../src/main/services/remote-deploy-service';
import type { SshConnection } from '../src/main/services/ssh-service';

describe('RemoteDeployService cancellation', () => {
  it('cleans a prepared but not activated release without deleting active versions', async () => {
    let cleanupCommand = '';
    const connection: SshConnection = {
      fingerprint: 'SHA256:test',
      exec: async (command) => {
        cleanupCommand = command;
        return { code: 0, stdout: '', stderr: '' };
      },
      upload: async () => undefined,
      writeFile: async () => undefined,
      close: () => undefined,
    };

    await new RemoteDeployService().cleanup(connection, {
      targetPath: '/srv/site',
      packagePath: '/srv/.incoming/release.tar.gz',
      checksumPath: '/srv/.incoming/release.tar.gz.sha256',
      stagePath: '/srv/.site-stage-release',
      releaseRootPath: '/srv/.site.fe-deployer-releases',
      releasePath: '/srv/.site.fe-deployer-releases/release',
      versioned: true,
      releaseReused: false,
      keepReleases: 3,
      releaseId: 'release',
    });

    expect(cleanupCommand).toContain('/srv/.site.fe-deployer-releases/release');
    expect(cleanupCommand).toContain('readlink');
  });

  it('separates remote preparation from activation', async () => {
    const commands: string[] = [];
    const connection: SshConnection = {
      fingerprint: 'SHA256:test',
      exec: async (command) => {
        commands.push(command);
        return { code: 0, stdout: '', stderr: '' };
      },
      upload: async () => undefined,
      writeFile: async () => undefined,
      close: () => undefined,
    };
    const server = { ...structuredClone(DEFAULT_CONFIG.server), remotePath: '/srv/site' };
    const deployment = { ...structuredClone(DEFAULT_CONFIG.deployment), keepReleases: 3 };
    const artifact: ArtifactInfo = {
      archivePath: 'release.tar.gz',
      archiveName: 'release.tar.gz',
      sha256: 'checksum',
      sizeBytes: 1,
      outputDirectory: 'build',
      releaseId: 'release',
    };
    const service = new RemoteDeployService();

    const prepared = await service.prepare({ connection, server, deployment, artifact, releaseId: 'release' });
    expect(prepared.activated).toBeUndefined();
    expect(commands).toHaveLength(2);
    expect(commands[1]).toContain('tar -xzf');
    expect(commands[0]).toContain('.fe-deployer-release-id');
    expect(commands[1]).toContain('.fe-deployer-release-id');
    expect(commands[1]).not.toContain('ln -s');

    const activated = await service.activate(connection, prepared);
    expect(activated.activated).toBe(true);
    expect(commands[2]).toContain('ln -s');
  });

  it('reuses an existing versioned release without uploading the archive', async () => {
    const commands: string[] = [];
    let uploaded = false;
    const connection: SshConnection = {
      fingerprint: 'SHA256:test',
      exec: async (command) => {
        commands.push(command);
        if (command.includes('FE_DEPLOYER_RELEASE_EXISTS')) {
          return { code: 0, stdout: 'FE_DEPLOYER_RELEASE_EXISTS\n', stderr: '' };
        }
        return { code: 0, stdout: 'FE_DEPLOYER_DEPLOYED\n', stderr: '' };
      },
      upload: async () => { uploaded = true; },
      writeFile: async () => undefined,
      close: () => undefined,
    };
    const server = { ...structuredClone(DEFAULT_CONFIG.server), remotePath: '/srv/site' };
    const deployment = { ...structuredClone(DEFAULT_CONFIG.deployment), keepReleases: 3 };
    const artifact: ArtifactInfo = {
      archivePath: 'release.tar.gz',
      archiveName: 'release.tar.gz',
      sha256: 'checksum',
      sizeBytes: 1,
      outputDirectory: 'build',
      releaseId: 'release',
    };

    const state = await new RemoteDeployService().deploy({
      connection,
      server,
      deployment,
      artifact,
      releaseId: 'release',
    });

    expect(uploaded).toBe(false);
    expect(state.releasePath).toContain('fe-deployer-releases');
    expect(commands[0]).toContain('set -eu');
    expect(commands[0]).toContain('FE_DEPLOYER_RELEASE_EXISTS');
    expect(commands[commands.length - 1]).toContain('ln -s');
  });

  it('keeps the legacy stage path when version retention is disabled', async () => {
    const commands: string[] = [];
    const connection: SshConnection = {
      fingerprint: 'SHA256:test',
      exec: async (command) => {
        commands.push(command);
        return { code: 0, stdout: '', stderr: '' };
      },
      upload: async () => undefined,
      writeFile: async () => undefined,
      close: () => undefined,
    };
    const server = { ...structuredClone(DEFAULT_CONFIG.server), remotePath: '/srv/site' };
    const deployment = { ...structuredClone(DEFAULT_CONFIG.deployment), keepReleases: 0 };
    const artifact: ArtifactInfo = {
      archivePath: 'release.tar.gz',
      archiveName: 'release.tar.gz',
      sha256: 'checksum',
      sizeBytes: 1,
      outputDirectory: 'build',
      releaseId: 'release',
    };

    const state = await new RemoteDeployService().deploy({
      connection,
      server,
      deployment,
      artifact,
      releaseId: 'release',
    });

    expect(state.versioned).toBe(false);
    expect(state.stagePath).toContain('.site.fe-deployer-stage-release');
    expect(commands[commands.length - 1]).toContain('mv --');
    expect(commands[commands.length - 1]).not.toContain('ln -s');
  });

  it('cancels an in-flight upload and cleans the incoming package', async () => {
    const commands: string[] = [];
    let uploadStarted!: () => void;
    const uploadStartedPromise = new Promise<void>((resolve) => { uploadStarted = resolve; });
    const connection: SshConnection = {
      fingerprint: 'SHA256:test',
      exec: async (command) => {
        commands.push(command);
        return { code: 0, stdout: '', stderr: '' };
      },
      upload: async (_localPath, _remotePath, _onProgress, signal) => {
        uploadStarted();
        return new Promise<void>((resolve, reject) => {
          if (signal?.aborted) {
            reject(new UserFacingError('cancelled', '操作已取消'));
            return;
          }
          signal?.addEventListener('abort', () => reject(new UserFacingError('cancelled', '操作已取消')), { once: true });
        });
      },
      writeFile: async () => undefined,
      close: () => undefined,
    };
    const controller = new AbortController();
    const server = { ...structuredClone(DEFAULT_CONFIG.server), remotePath: '/srv/site' };
    const deployment = structuredClone(DEFAULT_CONFIG.deployment);
    const artifact: ArtifactInfo = {
      archivePath: 'release.tar.gz',
      archiveName: 'release.tar.gz',
      sha256: 'checksum',
      sizeBytes: 1,
      outputDirectory: 'build',
      releaseId: 'release',
    };

    const pending = new RemoteDeployService().deploy({
      connection,
      server,
      deployment,
      artifact,
      releaseId: 'release',
      signal: controller.signal,
    });
    await uploadStartedPromise;
    controller.abort();

    await expect(pending).rejects.toBeInstanceOf(RemoteDeploymentCancelledError);
    expect(commands).toHaveLength(2);
    expect(commands[1]).toContain('fe-deployer-incoming-site');
  });
});
