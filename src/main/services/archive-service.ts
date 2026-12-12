import { createHash } from 'node:crypto';
import { createWriteStream, promises as fs } from 'node:fs';
import path from 'node:path';
import * as tar from 'tar';
import type { ArtifactInfo } from '../../shared/config-types';
import { matchesExcludePattern } from '../../shared/deploy-environments';
import { UserFacingError } from '../../shared/errors';
import { safeFileName } from '../../shared/path-utils';

export interface ArchiveOptions {
  outputDirectory: string;
  /** @deprecated Archives are now created directly from outputDirectory. */
  stagingDirectory?: string;
  archiveDirectory: string;
  archiveName: string;
  releaseId: string;
  branch?: string;
  commit?: string;
  /** 打包时排除的相对路径（支持 * 通配符）；不修改本地产物目录，只影响发布包内容。 */
  excludeFiles?: string[];
  /** Optional control-plane metadata. It is written beside the archive, never inside it. */
  metadata?: Record<string, unknown>;
  signal?: AbortSignal;
}

export class ArchiveService {
  async create(options: ArchiveOptions): Promise<ArtifactInfo> {
    throwIfCancelled(options.signal);
    await fs.mkdir(options.archiveDirectory, { recursive: true });
    const archiveName = assertArchiveName(options.archiveName);
    const archivePath = path.join(options.archiveDirectory, archiveName);
    await fs.rm(archivePath, { force: true });
    const archiveResult = await createTarArchive(options.outputDirectory, archivePath, options.signal, options.excludeFiles ?? []);
    let metadataPath: string | undefined;
    if (options.metadata) {
      metadataPath = `${archivePath}.manifest.json`;
      await fs.writeFile(metadataPath, `${JSON.stringify(sanitizeMetadata(options.metadata), null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    }
    throwIfCancelled(options.signal);
    return {
      archivePath,
      archiveName,
      sha256: archiveResult.sha256,
      sizeBytes: archiveResult.sizeBytes,
      outputDirectory: options.outputDirectory,
      releaseId: options.releaseId,
      metadataPath,
      branch: options.branch,
      commit: options.commit,
    };
  }
}

function assertArchiveName(value: string): string {
  const trimmed = value.trim();
  if (!trimmed || path.basename(trimmed) !== trimmed || safeFileName(trimmed) !== trimmed) {
    throw new UserFacingError('archive-name', '发布包文件名只能包含字母、数字、点、下划线和短横线');
  }
  return trimmed;
}

interface ArchiveStreamResult {
  sizeBytes: number;
  sha256: string;
}

async function createTarArchive(
  outputDirectory: string,
  archivePath: string,
  signal?: AbortSignal,
  excludeFiles: string[] = [],
): Promise<ArchiveStreamResult> {
  throwIfCancelled(signal);
  const excludePatterns = excludeFiles.map((file) => file.trim()).filter(Boolean);
  const filter = excludePatterns.length
    ? (entryPath: string): boolean => {
      const normalized = entryPath.replaceAll('\\', '/').replace(/^\.\//u, '');
      return !excludePatterns.some((pattern) => matchesExcludePattern(normalized, pattern));
    }
    : undefined;
  const seenEntries = new Set<string>();
  const pack = tar.create({
      cwd: outputDirectory,
      gzip: true,
      portable: true,
      preservePaths: false,
      strict: true,
      ...(filter ? { filter } : {}),
      onWriteEntry: (entry) => {
        const entryPath = entry.path.replaceAll('\\', '/').replace(/^\.\//u, '');
        if (entryPath.startsWith('/') || entryPath.split('/').includes('..')) {
          throw new UserFacingError('archive-unsafe-entry', `发布包包含不安全路径：${entry.path}`);
        }
        if (entryPath && seenEntries.has(entryPath)) {
          throw new UserFacingError('archive-duplicate-entry', `发布包包含重复条目：${entryPath}`);
        }
        if (entryPath) seenEntries.add(entryPath);
      },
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
}

function sanitizeMetadata(metadata: Record<string, unknown>): Record<string, unknown> {
  const allowed = new Set(['releaseId', 'branch', 'commit', 'builtAt', 'artifactDirectory', 'strategy', 'artifactSha256']);
  return Object.fromEntries(Object.entries(metadata).filter(([key, value]) => allowed.has(key) && isSafeMetadataValue(value)));
}

function isSafeMetadataValue(value: unknown): value is string | number | boolean | null {
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return true;
  if (typeof value !== 'string') return false;
  return !path.win32.isAbsolute(value) && !path.posix.isAbsolute(value);
}

function throwIfCancelled(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new UserFacingError('cancelled', '操作已取消');
}
