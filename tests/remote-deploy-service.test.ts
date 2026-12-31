import { execFile } from 'node:child_process';
import { existsSync, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { DEFAULT_CONFIG } from '../src/shared/config-schema';
import type { ArtifactInfo } from '../src/shared/config-types';
import { UserFacingError } from '../src/shared/errors';
import {
  RemoteDeployService,
  RemoteDeploymentCancelledError,
  RemoteInplaceDeploymentError,
  RemoteDeploymentUncertainError,
  buildLockHeldMessage,
  formatBytes,
  parseDiskFreeKb,
  type RemoteDeploymentState,
} from '../src/main/services/remote-deploy-service';
import type { SshConnection } from '../src/main/services/ssh-service';

describe('buildLockHeldMessage', () => {
  const controlRoot = '/srv/.site.fe-deployer';

  it('reports the lock holder and age when the preflight exposes them', () => {
    const message = buildLockHeldMessage('FE_DEPLOYER_LOCK_OWNER release-1730000000-ab12cd34\nFE_DEPLOYER_LOCK_AGE 125\nREMOTE_LOCK_HELD\n', controlRoot);
    expect(message).toContain('锁持有者：release-1730000000-ab12cd34');
    expect(message).toContain('已占用 2 分 5 秒');
    expect(message).toContain('请确认没有另一个 FE Deployer 正在向同一目标发布');
  });

  it('suggests manual stale-lock removal once the lock age exceeds the threshold', () => {
    const message = buildLockHeldMessage(`FE_DEPLOYER_LOCK_OWNER stale-1-abc\nFE_DEPLOYER_LOCK_AGE ${31 * 60}\n`, controlRoot);
    expect(message).toContain('陈旧锁');
    expect(message).toContain(`${controlRoot}/lock`);
  });

  it('keeps a generic message when no lock details are available', () => {
    const message = buildLockHeldMessage('REMOTE_LOCK_HELD\n', controlRoot);
    expect(message).toContain('远程发布目标已有另一个 FE Deployer 发布任务占用');
    expect(message).not.toContain('锁持有者');
    expect(message).not.toContain('陈旧锁');
  });
});

describe('RemoteDeployService configuration', () => {
  it('requires a valid URL whenever health checks are enabled', async () => {
    const service = new RemoteDeployService();
    await expect(service.healthCheck({ enabled: true, timeoutMs: 100, expectedStatus: 200 })).rejects.toMatchObject({ code: 'health-check-config' });
    await expect(service.healthCheck({ enabled: true, url: 'file:///tmp/health', timeoutMs: 100, expectedStatus: 200 })).rejects.toMatchObject({ code: 'health-check-config' });
  });
});

describe('RemoteDeployService disk preflight', () => {
  const server = { ...structuredClone(DEFAULT_CONFIG.server), remotePath: '/srv/site' };
  const deployment = { ...structuredClone(DEFAULT_CONFIG.deployment), keepReleases: 3 };
  const artifact: ArtifactInfo = {
    archivePath: 'release.tar.gz',
    archiveName: 'release.tar.gz',
    sha256: 'checksum',
    sizeBytes: 1000,
    outputDirectory: 'build',
    releaseId: 'release',
  };

  it('fails with a clear error and releases the lock when remote disk space is insufficient', async () => {
    const commands: string[] = [];
    const connection: SshConnection = {
      fingerprint: 'SHA256:test',
      exec: async (command) => {
        commands.push(command);
        if (command.includes('FE_DEPLOYER_LOCK_ACQUIRED')) {
          return { code: 78, stdout: 'FE_DEPLOYER_LOCK_ACQUIRED\nFE_DEPLOYER_DISK_INSUFFICIENT 1024 51200\n', stderr: '' };
        }
        return { code: 0, stdout: '', stderr: '' };
      },
      upload: async () => undefined,
      writeFile: async () => undefined,
      close: () => undefined,
    };

    const error = await new RemoteDeployService().prepare({ connection, server, deployment, artifact, releaseId: 'release', extractedSizeBytes: 3000 }).then(
      () => undefined,
      (cause: unknown) => cause,
    );

    expect(error).toBeInstanceOf(UserFacingError);
    expect((error as UserFacingError).code).toBe('remote-disk-insufficient');
    expect((error as Error).message).toContain('可用约 1.0 MB');
    expect((error as Error).message).toContain('约需 50.0 MB');
    // 持锁后的失败路径必须释放远程锁（复用现有 cleanup 流程）。
    expect(commands[1]).toContain('/srv/.site.fe-deployer/lock');
  });

  it('reports remote free space once the preflight passes', async () => {
    const messages: string[] = [];
    const connection: SshConnection = {
      fingerprint: 'SHA256:test',
      exec: async () => ({ code: 0, stdout: 'FE_DEPLOYER_LOCK_ACQUIRED\nFE_DEPLOYER_TARGET_EXISTS\nFE_DEPLOYER_PREFLIGHT_OK\nFE_DEPLOYER_DISK_FREE 2097152\n', stderr: '' }),
      upload: async () => undefined,
      writeFile: async () => undefined,
      close: () => undefined,
    };

    const state = await new RemoteDeployService().prepare({
      connection,
      server,
      deployment,
      artifact,
      releaseId: 'release',
      extractedSizeBytes: 3000,
      onMessage: (message) => messages.push(message),
    });

    expect(state.phase).toBe('prepared');
    expect(messages.some((message) => message.includes('远端可用空间约 2.00 GB'))).toBe(true);
    expect(messages.some((message) => message.includes('本次发布约需'))).toBe(true);
  });

  it('injects the disk requirement derived from upload and extraction sizes', async () => {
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

    await new RemoteDeployService().prepare({ connection, server, deployment, artifact, releaseId: 'release', extractedSizeBytes: 3000 });

    // (1000 + 3000) * 1.1 = 4400 字节 → ceil(4400 / 1024) = 5 KB。
    expect(commands[0]).toContain('required_free_kb=5');
    expect(commands[0]).toContain('df -Pk');
  });

  it('parses the disk free marker and formats byte sizes', () => {
    expect(parseDiskFreeKb('FE_DEPLOYER_DISK_FREE 2097152\nFE_DEPLOYER_PREFLIGHT_OK\n')).toBe(2097152);
    expect(parseDiskFreeKb('FE_DEPLOYER_PREFLIGHT_OK\n')).toBeUndefined();
    expect(parseDiskFreeKb('FE_DEPLOYER_DISK_FREE not-a-number\n')).toBeUndefined();
    expect(formatBytes(0)).toBe('0 KB');
    expect(formatBytes(4400)).toBe('4 KB');
    expect(formatBytes(1024 * 1024)).toBe('1.0 MB');
    expect(formatBytes(52428800)).toBe('50.0 MB');
    expect(formatBytes(2147483648)).toBe('2.00 GB');
  });
});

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
    expect(commands).toHaveLength(3);
    expect(commands[0]).toContain('.fe-deployer-release-sha256');
    expect(commands[1]).toContain('tar -tzf');
    expect(commands[2]).toContain('tar -xzf');
    expect(commands[2]).toContain('.fe-deployer-release-sha256');
    expect(commands[2]).not.toContain('ln -s');

    const activated = await service.activate(connection, prepared);
    expect(activated.activated).toBe(true);
    expect(commands[3]).toContain('ln -s');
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
    expect(state.releasePath).toContain('.site.fe-deployer/releases');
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
    expect(state.stagePath).toContain('.site.fe-deployer/stages/release');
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
    expect(commands[1]).toContain('.site.fe-deployer/incoming');
  });

  it('reports an uncertain outcome when activation loses the SSH connection', async () => {
    let activation = false;
    const connection: SshConnection = {
      fingerprint: 'SHA256:test',
      exec: async (command) => {
        if (command.includes('target=') && command.includes('backup=')) {
          activation = true;
          throw new Error('socket closed');
        }
        return { code: 0, stdout: '', stderr: '' };
      },
      upload: async () => undefined,
      writeFile: async () => undefined,
      close: () => undefined,
    };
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

    await expect(new RemoteDeployService().deploy({ connection, server, deployment, artifact, releaseId: 'release' }))
      .rejects.toBeInstanceOf(RemoteDeploymentUncertainError);
    expect(activation).toBe(true);
  });

  it('reports an uncertain outcome when the rollback exit code is unknown', async () => {
    const connection: SshConnection = {
      fingerprint: 'SHA256:test',
      exec: async () => ({ code: null, stdout: '', stderr: '' }),
      upload: async () => undefined,
      writeFile: async () => undefined,
      close: () => undefined,
    };
    const state: RemoteDeploymentState = {
      targetPath: '/srv/site',
      backupPath: '/srv/.site.fe-deployer/backups/release',
      packagePath: '/srv/.site.fe-deployer/incoming/release.tar.gz',
      checksumPath: '/srv/.site.fe-deployer/incoming/release.tar.gz.sha256',
      stagePath: '/srv/.site.fe-deployer/stages/release',
      lockPath: '/srv/.site.fe-deployer/lock',
      lockOwner: 'owner',
      manifestPath: '/srv/.site.fe-deployer/manifests/release.json',
      releaseId: 'release',
      strategy: 'replace',
      phase: 'activated',
      targetMutationStarted: true,
      activated: true,
    };

    await expect(new RemoteDeployService().rollback(connection, state))
      .rejects.toBeInstanceOf(RemoteDeploymentUncertainError);
  });

  it('does not steal a remote target lock owned by another deployment', async () => {
    let uploaded = false;
    const commands: string[] = [];
    const connection: SshConnection = {
      fingerprint: 'SHA256:test',
      exec: async (command) => {
        commands.push(command);
        return { code: 75, stdout: '', stderr: 'REMOTE_LOCK_HELD' };
      },
      upload: async () => { uploaded = true; },
      writeFile: async () => undefined,
      close: () => undefined,
    };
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

    await expect(new RemoteDeployService().deploy({ connection, server, deployment, artifact, releaseId: 'release' }))
      .rejects.toMatchObject({ code: 'remote-lock-held' });
    expect(uploaded).toBe(false);
    expect(commands).toHaveLength(1);
    expect(commands[0]).not.toContain('rm -rf --');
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

    expect(state.packageRootPath).toBe('/srv/.site.fe-deployer/packages');
    expect(state.packagePath).toMatch(/^\/srv\/\.site\.fe-deployer\/packages\/fe-deployer-release-\d+\.tar\.gz$/u);
    expect(uploads).toHaveLength(1);
    const uploadPath = uploads[0] || '';
    expect(uploadPath).toMatch(/^\/srv\/\.site\.fe-deployer\/packages\/fe-deployer-release-\d+\.tar\.gz\.part$/u);
    expect(writes[0]).toEqual({
      path: uploadPath.replace(/\.tar\.gz\.part$/u, '.tar.gz.sha256.part'),
      content: `checksum  ${uploadPath}\n`,
    });
    expect(writes[1]?.path).toContain('/manifests/');
    expect(writes[1]?.content).toContain('"manifestVersion": 1');
    expect(writes[1]?.content).not.toContain('projectDirectory');
    expect(writes[1]?.content).not.toContain('privateKey');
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
    expect(retention).toContain("package_root='/srv/.site.fe-deployer/packages'");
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
      await new RemoteDeployService().deploy({ connection, server, deployment, artifact, releaseId: 'release' });
    } catch (error) {
      deploymentError = error;
    }

    expect(deploymentError).toBeInstanceOf(RemoteInplaceDeploymentError);
    const partial = deploymentError as RemoteInplaceDeploymentError;
    expect(partial.remoteState.targetMutationStarted).toBe(true);
    expect(partial.remoteState.phase).toBe('partial');
    expect(partial.remoteState.packagePath).toMatch(/^\/srv\/\.site\.fe-deployer\/packages\/fe-deployer-release-\d+\.tar\.gz$/u);
    expect(JSON.parse(writes.at(-1)?.content || '{}')).toMatchObject({
      phase: 'partial',
      targetMutationStarted: true,
      activated: false,
    });
    const extract = commands.at(-1) || '';
    expect(extract).toContain('tar -xzf');
    expect(extract).toContain(partial.remoteState.packagePath);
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

describe('RemoteDeployService merge transaction', () => {
  const artifact: ArtifactInfo = {
    archivePath: 'release.tar.gz',
    archiveName: 'release.tar.gz',
    sha256: 'checksum',
    sizeBytes: 1,
    outputDirectory: 'build',
    releaseId: 'release',
  };

  it('stages the live tree, keeps a sibling backup, and atomically renames the merge result', async () => {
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
    const deployment = { ...structuredClone(DEFAULT_CONFIG.deployment), strategy: 'merge' as const, keepReleases: 0 };
    const service = new RemoteDeployService();

    const prepared = await service.prepare({ connection, server, deployment, artifact, releaseId: 'release' });
    expect(prepared.controlRootPath).toBe('/srv/.site.fe-deployer');
    expect(prepared.backupPath).toBe('/srv/.site.fe-deployer/backups/release');
    expect(prepared.phase).toBe('prepared');
    expect(commands.some((command) => command.includes('cp -a -- "$target"/. "$stage"/'))).toBe(true);
    expect(commands.join('\n')).not.toContain('cp -a -- "$stage"/. "$target"/');

    const activated = await service.activate(connection, prepared);
    expect(activated.activated).toBe(true);
    const activation = commands.at(-1) || '';
    expect(activation).toContain('mv -- "$target" "$backup"');
    expect(activation).toContain('mv -- "$stage" "$target"');
    expect(activation).toContain('mv -- "$backup" "$target"');
  });
});

describe('RemoteDeployService health checks', () => {
  it('retries transient HTTP failures until the expected status arrives', async () => {
    let attempts = 0;
    vi.stubGlobal('fetch', vi.fn(async () => {
      attempts += 1;
      return { status: attempts < 3 ? 503 : 200 };
    }));
    try {
      await expect(new RemoteDeployService().healthCheck({
        enabled: true,
        url: 'https://example.invalid/health',
        timeoutMs: 1200,
        expectedStatus: 200,
      })).resolves.toBeUndefined();
      expect(attempts).toBe(3);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('reports the final HTTP failure after the retry budget expires', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ status: 503 })));
    try {
      await expect(new RemoteDeployService().healthCheck({
        enabled: true,
        url: 'https://example.invalid/health',
        timeoutMs: 20,
        expectedStatus: 200,
      })).rejects.toThrow('HTTP 503');
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('RemoteDeployService enhanced health checks', () => {
  const baseConfig = { enabled: true, url: 'https://a.invalid/health', timeoutMs: 800, expectedStatus: 200 };

  function jsonResponse(body: string, status = 200) {
    return { status, text: async () => body };
  }

  it('passes when the body contains all keywords and matches the pattern', async () => {
    const fetched: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: URL) => {
      fetched.push(String(input));
      return jsonResponse('{"status":"ok","version":"9.9"}');
    }));
    try {
      await expect(new RemoteDeployService().healthCheck({
        ...baseConfig,
        keywords: ['ok', '9.9'],
        pattern: '"status"\\s*:\\s*"ok"',
      })).resolves.toBeUndefined();
      expect(fetched).toEqual(['https://a.invalid/health']);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('retries and finally reports the missing keyword', async () => {
    let attempts = 0;
    vi.stubGlobal('fetch', vi.fn(async () => {
      attempts += 1;
      return jsonResponse('{"status":"starting"}');
    }));
    try {
      await expect(new RemoteDeployService().healthCheck({
        ...baseConfig,
        keywords: ['ready'],
      })).rejects.toThrow('响应缺少关键字：ready');
      expect(attempts).toBeGreaterThan(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('reports a pattern mismatch with the configured source', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse('{"status":"bad"}')));
    try {
      await expect(new RemoteDeployService().healthCheck({
        ...baseConfig,
        pattern: '"status"\\s*:\\s*"ok"',
        timeoutMs: 20,
      })).rejects.toThrow('响应未匹配正则');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('checks every merged URL in order and identifies the failing one', async () => {
    const fetched: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: URL) => {
      fetched.push(String(input));
      return String(input).includes('b.invalid') ? jsonResponse('boom', 500) : jsonResponse('fine');
    }));
    try {
      await expect(new RemoteDeployService().healthCheck({
        ...baseConfig,
        urls: ['https://b.invalid/health', 'https://a.invalid/health'],
      })).rejects.toThrow(/b\.invalid/);
      // 首个 URL 立即通过；失败 URL 在预算内重试，全部落在第二个 URL 上。
      expect(fetched[0]).toBe('https://a.invalid/health');
      expect(fetched.length).toBeGreaterThan(1);
      expect(fetched.slice(1).every((item) => item === 'https://b.invalid/health')).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('deduplicates repeated URLs before requesting them', async () => {
    const fetched: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: URL) => {
      fetched.push(String(input));
      return jsonResponse('ok');
    }));
    try {
      await new RemoteDeployService().healthCheck({
        ...baseConfig,
        url: ' https://a.invalid/health ',
        urls: ['https://a.invalid/health', 'https://b.invalid/ping'],
      });
      expect(fetched).toEqual(['https://a.invalid/health', 'https://b.invalid/ping']);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('rejects invalid extra URLs and uncompilable patterns before any request', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    try {
      await expect(new RemoteDeployService().healthCheck({
        ...baseConfig,
        urls: ['notaurl'],
        timeoutMs: 20,
      })).rejects.toMatchObject({ code: 'health-check-config' });
      await expect(new RemoteDeployService().healthCheck({
        ...baseConfig,
        pattern: '([unbalanced',
        timeoutMs: 20,
      })).rejects.toMatchObject({ code: 'health-check-config' });
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('RemoteDeployService current deployment pointer', () => {
  const fakeConnection = (respond: (command: string) => { code: number; stdout: string; stderr: string }, onWriteFile?: (path: string, content: string) => void): SshConnection => ({
    fingerprint: 'SHA256:test',
    exec: async (command) => respond(command),
    upload: async () => undefined,
    writeFile: async (filePath, content) => onWriteFile?.(filePath, content),
    close: () => undefined,
  });

  it('writes an atomic current pointer and reads it back', async () => {
    let written: { path: string; content: string } | undefined;
    const service = new RemoteDeployService();
    const commit = 'a'.repeat(40);
    const connection = fakeConnection(
      () => ({ code: 0, stdout: written?.content ?? '', stderr: '' }),
      (filePath, content) => { written = { path: filePath, content }; },
    );

    await service.writeCurrentDeployment(connection, '/srv/app', { releaseId: 'rel-1', commit, branch: 'main', artifactSha256: 'sha', strategy: 'atomic', releaseNotes: '更新：1. 修复样式' });

    expect(written?.path).toBe('/srv/.app.fe-deployer/manifests/current.json.part');
    expect(written?.content).toContain('"pointerVersion": 1');
    expect(written?.content).toContain('"commit"');
    expect(written?.content).toContain('更新：1. 修复样式');

    const current = await service.readCurrentDeployment(connection, '/srv/app');
    expect(current).toMatchObject({ releaseId: 'rel-1', commit, branch: 'main', releaseNotes: '更新：1. 修复样式' });
  });

  it('returns undefined when the pointer is missing or contains invalid JSON', async () => {
    const service = new RemoteDeployService();
    const missing = fakeConnection(() => ({ code: 1, stdout: '', stderr: 'No such file or directory' }));
    await expect(service.readCurrentDeployment(missing, '/srv/app')).resolves.toBeUndefined();

    const invalid = fakeConnection((command) => command.includes('current.json')
      ? { code: 0, stdout: 'not json at all', stderr: '' }
      : { code: 0, stdout: '', stderr: '' });
    await expect(service.readCurrentDeployment(invalid, '/srv/app')).resolves.toBeUndefined();

    const noReleaseId = fakeConnection((command) => command.includes('current.json')
      ? { code: 0, stdout: '{"pointerVersion":1,"deployedAt":"2026-12-02T00:00:00.000Z"}', stderr: '' }
      : { code: 0, stdout: '', stderr: '' });
    await expect(service.readCurrentDeployment(noReleaseId, '/srv/app')).resolves.toBeUndefined();
  });
});

describe('RemoteDeployService remote releases & one-click rollback', () => {
  const commit = 'a'.repeat(40);
  const listOutput = [
    'FE_DEPLOYER_MODE versioned',
    'FE_DEPLOYER_ACTIVE rel-new',
    'FE_DEPLOYER_CURRENT_BEGIN',
    JSON.stringify({ pointerVersion: 1, releaseId: 'rel-new', commit, branch: 'main', deployedAt: '2026-12-02T02:00:00.000Z' }),
    'FE_DEPLOYER_CURRENT_END',
    'FE_DEPLOYER_MANIFEST_BEGIN rel-old',
    JSON.stringify({ manifestVersion: 1, releaseId: 'rel-old', commit: 'c'.repeat(40), branch: 'release' }),
    'FE_DEPLOYER_MANIFEST_END',
    'FE_DEPLOYER_RELEASES_BEGIN',
    `rel-new\t1764648000\t${'b'.repeat(64)}`,
    'rel-old\t1764561600\t',
    'FE_DEPLOYER_RELEASES_END',
    '',
  ].join('\n');
  const inplaceOutput = [
    'FE_DEPLOYER_MODE inplace',
    'FE_DEPLOYER_CURRENT_BEGIN',
    JSON.stringify({ pointerVersion: 1, releaseId: 'sha256-' + 'd'.repeat(64), commit, branch: 'main' }),
    'FE_DEPLOYER_CURRENT_END',
    'FE_DEPLOYER_MANIFEST_BEGIN sha256-' + 'e'.repeat(64),
    JSON.stringify({ manifestVersion: 1, releaseId: 'sha256-' + 'e'.repeat(64), commit: 'c'.repeat(40), branch: 'release' }),
    'FE_DEPLOYER_MANIFEST_END',
    'FE_DEPLOYER_RELEASES_BEGIN',
    `fe-deployer-sha256-${'d'.repeat(64)}-1764648001234\t1764648000\t${'b'.repeat(64)}`,
    `fe-deployer-sha256-${'e'.repeat(64)}-1764561601234\t1764561600\t${'9'.repeat(64)}`,
    'FE_DEPLOYER_RELEASES_END',
    '',
  ].join('\n');

  const fakeConnection = (respond: (command: string) => { code: number; stdout: string; stderr: string }): SshConnection => ({
    fingerprint: 'SHA256:test',
    exec: async (command) => respond(command),
    upload: async () => undefined,
    writeFile: async () => undefined,
    close: () => undefined,
  });

  it('parses the combined releases output including manifests and current pointer', async () => {
    const service = new RemoteDeployService();
    const connection = fakeConnection(() => ({ code: 0, stdout: listOutput, stderr: '' }));
    const snapshot = await service.listRemoteDeployments(connection, '/srv/app');
    expect(snapshot.mode).toBe('versioned');
    expect(snapshot.versioned).toBe(true);
    expect(snapshot.activeReleaseId).toBe('rel-new');
    expect(snapshot.current).toMatchObject({ releaseId: 'rel-new', commit, branch: 'main' });
    expect(snapshot.releases).toHaveLength(2);
    expect(snapshot.releases[0]).toMatchObject({ releaseId: 'rel-new', kind: 'release', active: true, mtime: 1764648000, sha256: 'b'.repeat(64) });
    expect(snapshot.releases[1]).toMatchObject({ releaseId: 'rel-old', kind: 'release', active: false, commit: 'c'.repeat(40), branch: 'release' });
  });

  it('parses inplace packages and maps them to manifests by stripping the timestamp', async () => {
    const service = new RemoteDeployService();
    const connection = fakeConnection(() => ({ code: 0, stdout: inplaceOutput, stderr: '' }));
    const snapshot = await service.listRemoteDeployments(connection, '/srv/app');
    expect(snapshot.mode).toBe('inplace');
    expect(snapshot.releases).toHaveLength(2);
    expect(snapshot.releases[0]).toMatchObject({ releaseId: `fe-deployer-sha256-${'d'.repeat(64)}-1764648001234`, kind: 'package', active: true });
    expect(snapshot.releases[1]).toMatchObject({ releaseId: `fe-deployer-sha256-${'e'.repeat(64)}-1764561601234`, kind: 'package', active: false, commit: 'c'.repeat(40), branch: 'release' });
  });

  it('reports a non-versioned target when the control directory is absent', async () => {
    const service = new RemoteDeployService();
    const connection = fakeConnection(() => ({ code: 0, stdout: 'FE_DEPLOYER_NO_CONTROL\n', stderr: '' }));
    const snapshot = await service.listRemoteDeployments(connection, '/srv/app');
    expect(snapshot).toEqual({ mode: 'none', versioned: false, releases: [] });
  });

  it('classifies rollback failures and writes the pointer back on success', async () => {
    const service = new RemoteDeployService();
    const manifest = JSON.stringify({ manifestVersion: 1, releaseId: 'rel-old', commit: 'c'.repeat(40), branch: 'release' });
    const writes: string[] = [];
    let response = { code: 0, stdout: 'FE_DEPLOYER_ROLLBACK_SWITCHED\n', stderr: '' };
    const connection = fakeConnection((command) => {
      if (command.includes('manifests/rel-old.json')) return { code: 0, stdout: manifest, stderr: '' };
      if (command.startsWith('mv -f --')) return { code: 0, stdout: '', stderr: '' };
      return response;
    });
    connection.writeFile = async (path, content) => { writes.push(path); void content; };

    await service.rollbackToRelease(connection, '/srv/app', 'rel-old', { kind: 'release', requiredFiles: ['index.html'] });
    expect(writes.some((path) => path.endsWith('manifests/current.json.part'))).toBe(true);

    response = { code: 75, stdout: '', stderr: 'REMOTE_LOCK_HELD\n' };
    await expect(service.rollbackToRelease(connection, '/srv/app', 'rel-old', { kind: 'release' })).rejects.toMatchObject({ code: 'remote-lock-held' });

    response = { code: 76, stdout: '', stderr: 'REMOTE_TARGET_NOT_SYMLINK\n' };
    await expect(service.rollbackToRelease(connection, '/srv/app', 'rel-old', { kind: 'release' })).rejects.toMatchObject({ code: 'rollback-not-versioned' });

    response = { code: 77, stdout: '', stderr: 'REMOTE_ALREADY_ACTIVE\n' };
    await expect(service.rollbackToRelease(connection, '/srv/app', 'rel-old', { kind: 'release' })).rejects.toMatchObject({ code: 'rollback-already-active' });

    await expect(service.rollbackToRelease(connection, '/srv/app', '../escape', { kind: 'release' })).rejects.toMatchObject({ code: 'rollback-invalid' });
    await expect(service.rollbackToRelease(connection, '/srv/app', 'not-a-package', { kind: 'package' })).rejects.toMatchObject({ code: 'rollback-invalid' });
  });

  it('rolls back an inplace package by overlay-extracting it and writes the pointer', async () => {
    const service = new RemoteDeployService();
    const manifestId = `sha256-${'e'.repeat(64)}`;
    const manifest = JSON.stringify({ manifestVersion: 1, releaseId: manifestId, commit: 'c'.repeat(40), branch: 'release' });
    const execs: string[] = [];
    const writes: string[] = [];
    const connection = fakeConnection((command) => {
      execs.push(command);
      if (command.includes(`manifests/${manifestId}.json`)) return { code: 0, stdout: manifest, stderr: '' };
      if (command.startsWith('mv -f --')) return { code: 0, stdout: '', stderr: '' };
      return { code: 0, stdout: 'FE_DEPLOYER_ROLLBACK_SWITCHED\n', stderr: '' };
    });
    connection.writeFile = async (path, content) => { writes.push(path); void content; };

    await service.rollbackToRelease(connection, '/srv/app', `fe-deployer-${manifestId}-1764561601234`, { kind: 'package', requiredFiles: ['index.html'] });

    expect(execs.some((command) => command.includes('tar -xzf') && command.includes('.fe-deployer/packages/'))).toBe(true);
    expect(writes.some((path) => path.endsWith('manifests/current.json.part'))).toBe(true);
  });

  it('treats an unknown rollback exit code as uncertain and never rewrites the current pointer', async () => {
    const service = new RemoteDeployService();
    const writes: string[] = [];
    const execs: string[] = [];
    const connection: SshConnection = {
      fingerprint: 'SHA256:test',
      exec: async (command) => {
        execs.push(command);
        return { code: null, stdout: '', stderr: '' };
      },
      upload: async () => undefined,
      writeFile: async (path) => { writes.push(path); },
      close: () => undefined,
    };

    await expect(service.rollbackToRelease(connection, '/srv/app', 'rel-old', { kind: 'release' }))
      .rejects.toMatchObject({ code: 'rollback-uncertain', message: expect.stringContaining('未改写线上版本指针') });
    await expect(service.rollbackToRelease(connection, '/srv/app', `fe-deployer-sha256-${'d'.repeat(64)}-1764561601234`, { kind: 'package' }))
      .rejects.toMatchObject({ code: 'rollback-uncertain' });

    expect(execs).toHaveLength(2);
    expect(writes).toEqual([]);
  });
});

describe('RemoteDeployService cleanup command assembly', () => {
  const execFileAsync = promisify(execFile);

  const resolvePosixShell = (): string => process.platform === 'win32'
    ? ['D:\\git\\Git\\usr\\bin\\sh.exe', 'C:\\Program Files\\Git\\usr\\bin\\sh.exe', 'sh.exe'].find((candidate) => existsSync(candidate)) || 'sh.exe'
    : 'sh';

  it('assembles an inplace cleanup command that passes POSIX syntax validation and releases the lock', async () => {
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
    // 复现现场：inplace 成功发布后的 verified 状态（keepReleases 强制 >=2，retention 必生成）。
    const state: RemoteDeploymentState = {
      targetPath: '/srv/site',
      controlRootPath: '/srv/.site.fe-deployer',
      lockPath: '/srv/.site.fe-deployer/lock',
      lockOwner: 'sha256-abc-1796111020564-e58fd679',
      manifestPath: '/srv/.site.fe-deployer/manifests/release.json',
      packagePath: '/srv/.site.fe-deployer/packages/fe-deployer-release-1.tar.gz',
      checksumPath: '/srv/.site.fe-deployer/packages/fe-deployer-release-1.tar.gz.sha256',
      packageRootPath: '/srv/.site.fe-deployer/packages',
      keepReleases: 2,
      strategy: 'inplace',
      requiredFile: 'index.html',
      requiredFiles: ['index.html'],
      phase: 'verified',
      activated: true,
      targetMutationStarted: true,
      releaseId: 'release',
    };

    await new RemoteDeployService().cleanup(connection, state);

    expect(commands).toHaveLength(1);
    const command = commands[0]!;
    // 历史缺陷：三段脚本模板串接后变成 `...; doneset -eu`，bash 报 unexpected end of file，
    // 锁释放整条未执行，每次成功的 inplace 发布都留下陈旧锁。
    expect(command).not.toContain('doneset');
    expect(command).toContain("lock='/srv/.site.fe-deployer/lock'");
    expect(command).toContain("owner='sha256-abc-1796111020564-e58fd679'");
    expect(command).toContain('rm -rf -- "$lock"');

    const filePath = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'fe-deployer-cleanup-syntax-')), 'cleanup.sh');
    try {
      await fs.writeFile(filePath, `${command}\n`, 'utf8');
      await expect(execFileAsync(resolvePosixShell(), ['-n', filePath])).resolves.toBeDefined();
    } finally {
      await fs.rm(path.dirname(filePath), { recursive: true, force: true });
    }
  });

  it('assembles a versioned cleanup command that passes POSIX syntax validation', async () => {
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
    const state: RemoteDeploymentState = {
      targetPath: '/srv/site',
      controlRootPath: '/srv/.site.fe-deployer',
      lockPath: '/srv/.site.fe-deployer/lock',
      lockOwner: 'release-1796111020564-ab12cd34',
      manifestPath: '/srv/.site.fe-deployer/manifests/release.json',
      packagePath: '/srv/.site.fe-deployer/incoming/release.tar.gz',
      checksumPath: '/srv/.site.fe-deployer/incoming/release.tar.gz.sha256',
      stagePath: '/srv/.site.fe-deployer/stages/release',
      releaseRootPath: '/srv/.site.fe-deployer/releases',
      releasePath: '/srv/.site.fe-deployer/releases/release',
      versioned: true,
      keepReleases: 3,
      strategy: 'replace',
      requiredFile: 'index.html',
      requiredFiles: ['index.html'],
      phase: 'verified',
      activated: true,
      targetMutationStarted: true,
      releaseId: 'release',
    };

    await new RemoteDeployService().cleanup(connection, state);

    expect(commands).toHaveLength(1);
    const command = commands[0]!;
    expect(command).toContain("release_root='/srv/.site.fe-deployer/releases'");

    const filePath = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'fe-deployer-cleanup-syntax-')), 'cleanup.sh');
    try {
      await fs.writeFile(filePath, `${command}\n`, 'utf8');
      await expect(execFileAsync(resolvePosixShell(), ['-n', filePath])).resolves.toBeDefined();
    } finally {
      await fs.rm(path.dirname(filePath), { recursive: true, force: true });
    }
  });
});
