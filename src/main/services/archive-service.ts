import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream, promises as fs } from 'node:fs';
import path from 'node:path';
import * as tar from 'tar';
import type { ArtifactInfo } from '../../shared/config-types';
import { UserFacingError } from '../../shared/errors';

export interface ArchiveOptions {
  outputDirectory: string;
  /** @deprecated Archives are now created directly from outputDirectory. */
  stagingDirectory?: string;
  archiveDirectory: string;
  archiveName: string;
  releaseId: string;
  branch?: string;
  commit?: string;
  metadata?: Record<string, unknown>;
  signal?: AbortSignal;
}

export class ArchiveService {
  async create(options: ArchiveOptions): Promise<ArtifactInfo> {
    throwIfCancelled(options.signal);
    await fs.mkdir(options.archiveDirectory, { recursive: true });
    const archivePath = path.join(options.archiveDirectory, options.archiveName);
    await fs.rm(archivePath, { force: true });
    const archiveResult = await createTarArchive(options.outputDirectory, archivePath, options.metadata, options.signal);
    throwIfCancelled(options.signal);
    return {
      archivePath,
      archiveName: options.archiveName,
      sha256: archiveResult.sha256,
      sizeBytes: archiveResult.sizeBytes,
      outputDirectory: options.outputDirectory,
      releaseId: options.releaseId,
      branch: options.branch,
      commit: options.commit,
    };
  }
}

interface ArchiveStreamResult {
  sizeBytes: number;
  sha256: string;
}

async function createTarArchive(
  outputDirectory: string,
  archivePath: string,
  metadata: Record<string, unknown> | undefined,
  signal?: AbortSignal,
): Promise<ArchiveStreamResult> {
  throwIfCancelled(signal);
  let metadataPath: string | undefined;
  try {
    let metadataName: string | undefined;
    if (metadata) {
      const preferredName = 'release.json';
      const preferredPath = path.join(outputDirectory, preferredName);
      const preferredExists = await fs.stat(preferredPath).then(() => true).catch(() => false);
      metadataName = preferredExists ? `.fe-deployer-release-${randomUUID()}.json` : preferredName;
      metadataPath = path.join(outputDirectory, metadataName);
      await fs.writeFile(metadataPath, `${JSON.stringify(metadata, null, 2)}\n`, 'utf8');
    }

    const pack = tar.create({
      cwd: outputDirectory,
      gzip: true,
      portable: true,
      preservePaths: false,
      strict: true,
      onWriteEntry: metadataName
        ? (entry) => {
          const entryPath = entry.path.replaceAll('\\', '/').replace(/^\.\//u, '');
          if (entryPath === metadataName) entry.path = 'release.json';
        }
        : undefined,
    }, ['.']);
    const output = createWriteStream(archivePath);
    const hash = createHash('sha256');
    let sizeBytes = 0;
    pack.on('data', (chunk: Buffer | string) => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      sizeBytes += buffer.length;
      hash.update(buffer);
    });

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const settle = (callback: () => void): void => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', abort);
        callback();
      };
      const abort = (): void => {
        if (settled) return;
        settle(() => reject(new UserFacingError('cancelled', '操作已取消')));
        pack.destroy();
        output.destroy();
      };
      signal?.addEventListener('abort', abort, { once: true });
      pack.once('error', (error: Error) => settle(() => reject(error)));
      output.once('error', (error: Error) => settle(() => reject(error)));
      output.once('finish', () => settle(resolve));
      if (signal?.aborted) {
        abort();
        return;
      }
      pack.pipe(output);
    });

    return { sizeBytes, sha256: hash.digest('hex') };
  } finally {
    if (metadataPath) await fs.rm(metadataPath, { force: true }).catch(() => undefined);
  }
}

function throwIfCancelled(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new UserFacingError('cancelled', '操作已取消');
}
