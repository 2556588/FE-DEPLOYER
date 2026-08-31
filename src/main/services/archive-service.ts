import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, promises as fs } from 'node:fs';
import path from 'node:path';
import * as tar from 'tar';
import type { ArtifactInfo } from '../../shared/config-types';
import { UserFacingError } from '../../shared/errors';

export interface ArchiveOptions {
  outputDirectory: string;
  stagingDirectory: string;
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
    await fs.rm(options.stagingDirectory, { recursive: true, force: true });
    await fs.mkdir(options.stagingDirectory, { recursive: true });
    await fs.cp(options.outputDirectory, options.stagingDirectory, { recursive: true, dereference: false });
    throwIfCancelled(options.signal);
    if (options.metadata) {
      await fs.writeFile(path.join(options.stagingDirectory, 'release.json'), `${JSON.stringify(options.metadata, null, 2)}\n`, 'utf8');
    }
    await fs.mkdir(options.archiveDirectory, { recursive: true });
    const archivePath = path.join(options.archiveDirectory, options.archiveName);
    await fs.rm(archivePath, { force: true });
    await createTarArchive(options.stagingDirectory, archivePath, options.signal);
    throwIfCancelled(options.signal);
    const stat = await fs.stat(archivePath);
    const sha256 = await hashFile(archivePath, options.signal);
    return {
      archivePath,
      archiveName: options.archiveName,
      sha256,
      sizeBytes: stat.size,
      outputDirectory: options.outputDirectory,
      releaseId: options.releaseId,
      branch: options.branch,
      commit: options.commit,
    };
  }
}

async function createTarArchive(stagingDirectory: string, archivePath: string, signal?: AbortSignal): Promise<void> {
  throwIfCancelled(signal);
  const pack = tar.create({
    cwd: stagingDirectory,
    gzip: true,
    portable: true,
    preservePaths: false,
    strict: true,
  }, ['.']);
  const output = createWriteStream(archivePath);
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
}

async function hashFile(filePath: string, signal?: AbortSignal): Promise<string> {
  throwIfCancelled(signal);
  return new Promise<string>((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(filePath);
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
      stream.destroy();
    };
    signal?.addEventListener('abort', abort, { once: true });
    stream.on('data', (chunk) => hash.update(chunk));
    stream.once('error', (error) => settle(() => reject(error)));
    stream.once('end', () => settle(() => resolve(hash.digest('hex'))));
    if (signal?.aborted) abort();
  });
}

function throwIfCancelled(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new UserFacingError('cancelled', '操作已取消');
}
