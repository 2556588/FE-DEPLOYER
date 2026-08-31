import { DEFAULT_CONFIG } from '../src/shared/config-schema';
import type { ArtifactInfo } from '../src/shared/config-types';
import { UserFacingError } from '../src/shared/errors';
import {
  RemoteDeployService,
  RemoteDeploymentCancelledError,
  RemoteInplaceDeploymentError,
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

describe('RemoteDeployService inplace', () => {
  const artifact: ArtifactInfo = {
    archivePath: 'release.tar.gz',
    archiveName: 'release.tar.gz',
    sha256: 'checksum',
    sizeBytes: 1,
    outputDirectory: 'build',
    releaseId: 'release',
  };

  function createConnection(commands: string[], uploads: string[], writes: Array<{ path: string; content: string }>): SshConnection {
    return {
      fingerprint: 'SHA256:test',
      exec: async (command) => {
        commands.push(command);
        return { code: 0, stdout: 'FE_DEPLOYER_PREPARED\n', stderr: '' };
      },
      upload: async (_localPath, remotePath) => { uploads.push(remotePath); },
      writeFile: async (remotePath, content) => { writes.push({ path: remotePath, content }); },
      close: () => undefined,
    };
  }

  it('uploads a unique package into a tool-owned publish subdirectory before overlay extraction', async () => {
    const commands: string[] = [];
    const uploads: string[] = [];
    const writes: Array<{ path: string; content: string }> = [];
    const connection = createConnection(commands, uploads, writes);
    const server = { ...structuredClone(DEFAULT_CONFIG.server), remotePath: '/srv/site' };
    const deployment = { ...structuredClone(DEFAULT_CONFIG.deployment), strategy: 'inplace' as const, keepReleases: 3 };

    const state = await new RemoteDeployService().deploy({ connection, server, deployment, artifact, releaseId: 'release' });

    expect(state.packageRootPath).toBe('/srv/site/.fe-deployer/packages');
    expect(state.packagePath).toMatch(/^\/srv\/site\/\.fe-deployer\/packages\/fe-deployer-release-\d+\.tar\.gz$/u);
    expect(uploads).toHaveLength(1);
    const uploadPath = uploads[0] || '';
    expect(uploadPath).toMatch(/^\/srv\/site\/\.fe-deployer\/packages\/fe-deployer-release-\d+\.tar\.gz\.part$/u);
    expect(writes).toEqual([{
      path: uploadPath.replace(/\.tar\.gz\.part$/u, '.tar.gz.sha256.part'),
      content: `checksum  ${uploadPath}\n`,
    }]);
    expect(commands).toHaveLength(3);
    expect(commands[0]).toContain('REMOTE_TARGET_IS_SYMLINK');
    expect(commands[1]).toContain('tar -tzf "$package_part"');
    expect(commands[1]).not.toContain('tar --no-same-owner -xzf');
    expect(commands[2]).toContain('tar -xzf "$package" -C "$target"');
    expect(commands.join('\n')).not.toContain('ln -s');
  });

  it('uses the same portable tar extraction form as the existing deployment strategies', async () => {
    const commands: string[] = [];
    const uploads: string[] = [];
    const writes: Array<{ path: string; content: string }> = [];
    const connection = createConnection(commands, uploads, writes);
    const server = { ...structuredClone(DEFAULT_CONFIG.server), remotePath: '/srv/site' };
    const deployment = { ...structuredClone(DEFAULT_CONFIG.deployment), strategy: 'inplace' as const, keepReleases: 2 };

    await new RemoteDeployService().deploy({ connection, server, deployment, artifact, releaseId: 'release' });

    const extract = commands.at(-1) || '';
    expect(extract).toContain('tar -xzf "$package" -C "$target"');
    expect(extract).not.toContain('--no-same-owner');
  });

  it('prunes only its own packages after a successful deployment and retains at least two', async () => {
    const commands: string[] = [];
    const uploads: string[] = [];
    const writes: Array<{ path: string; content: string }> = [];
    const connection = createConnection(commands, uploads, writes);
    const server = { ...structuredClone(DEFAULT_CONFIG.server), remotePath: '/srv/site' };
    const deployment = { ...structuredClone(DEFAULT_CONFIG.deployment), strategy: 'inplace' as const, keepReleases: 0 };
    const service = new RemoteDeployService();

    const state = await service.deploy({ connection, server, deployment, artifact, releaseId: 'release' });
    const commandsBeforeCleanup = commands.length;

    expect(state.keepReleases).toBe(2);
    expect(commands.join('\n')).not.toContain('count=$((count + 1))');

    await service.cleanup(connection, state);

    expect(commands).toHaveLength(commandsBeforeCleanup + 1);
    const retention = commands.at(-1) || '';
    expect(retention).toContain("package_root='/srv/site/.fe-deployer/packages'");
    expect(retention).toContain('fe-deployer-*.tar.gz');
    expect(retention).toContain('-gt 2');
    expect(retention).not.toContain("-name '*.tar.gz'");
  });

  it('rejects an existing publish-directory symbolic link before uploading', async () => {
    const commands: string[] = [];
    const uploads: string[] = [];
    const writes: Array<{ path: string; content: string }> = [];
    const connection = createConnection(commands, uploads, writes);
    connection.exec = async (command) => {
      commands.push(command);
      if (command.includes('REMOTE_TARGET_IS_SYMLINK')) {
        return { code: 2, stdout: '', stderr: 'REMOTE_TARGET_IS_SYMLINK' };
      }
      return { code: 0, stdout: 'ok', stderr: '' };
    };
    const server = { ...structuredClone(DEFAULT_CONFIG.server), remotePath: '/srv/site' };
    const deployment = { ...structuredClone(DEFAULT_CONFIG.deployment), strategy: 'inplace' as const, keepReleases: 2 };

    await expect(new RemoteDeployService().deploy({ connection, server, deployment, artifact, releaseId: 'release' })).rejects.toThrow('符号链接');
    expect(uploads).toEqual([]);
    expect(writes).toEqual([]);
  });

  it('retains the finalized package and reports a partial state when overlay extraction fails', async () => {
    const commands: string[] = [];
    const uploads: string[] = [];
    const writes: Array<{ path: string; content: string }> = [];
    const connection = createConnection(commands, uploads, writes);
    let execution = 0;
    connection.exec = async (command) => {
      commands.push(command);
      execution += 1;
      if (execution === 3) return { code: 1, stdout: '', stderr: 'disk full' };
      return { code: 0, stdout: 'ok', stderr: '' };
    };
    const server = { ...structuredClone(DEFAULT_CONFIG.server), remotePath: '/srv/site' };
    const deployment = { ...structuredClone(DEFAULT_CONFIG.deployment), strategy: 'inplace' as const, keepReleases: 2 };

    let deploymentError: unknown;
    try {
      await new RemoteDeployService().prepare({ connection, server, deployment, artifact, releaseId: 'release' });
    } catch (error) {
      deploymentError = error;
    }

    expect(deploymentError).toBeInstanceOf(RemoteInplaceDeploymentError);
    const partial = deploymentError as RemoteInplaceDeploymentError;
    expect(partial.remoteState.targetMutationStarted).toBe(true);
    expect(partial.remoteState.packagePath).toMatch(/^\/srv\/site\/\.fe-deployer\/packages\/fe-deployer-release-\d+\.tar\.gz$/u);
    const cleanup = commands.at(-1) || '';
    expect(cleanup).toContain('.part');
    expect(cleanup).not.toContain(`'${partial.remoteState.packagePath}'`);
    expect(cleanup).not.toContain(`'${partial.remoteState.checksumPath}'`);
  });

  it('does not claim an in-place overlay can be rolled back automatically', async () => {
    const commands: string[] = [];
    const uploads: string[] = [];
    const writes: Array<{ path: string; content: string }> = [];
    const connection = createConnection(commands, uploads, writes);

    await expect(new RemoteDeployService().rollback(connection, {
      targetPath: '/srv/site',
      packagePath: '/srv/site/.fe-deployer/packages/fe-deployer-release.tar.gz',
      checksumPath: '/srv/site/.fe-deployer/packages/fe-deployer-release.tar.gz.sha256',
      strategy: 'inplace',
      releaseId: 'release',
    })).rejects.toThrow('不支持自动回滚');
    expect(commands).toEqual([]);
  });
});
