import { DEFAULT_CONFIG } from '../src/shared/config-schema';
import type { ArtifactInfo } from '../src/shared/config-types';
import { UserFacingError } from '../src/shared/errors';
import {
  RemoteDeployService,
  RemoteDeploymentCancelledError,
} from '../src/main/services/remote-deploy-service';
import type { SshConnection } from '../src/main/services/ssh-service';

describe('RemoteDeployService cancellation', () => {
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
