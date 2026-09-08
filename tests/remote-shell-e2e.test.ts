import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as tar from 'tar';
import { DEFAULT_CONFIG } from '../src/shared/config-schema';
import type { ArtifactInfo, DeploymentStrategy } from '../src/shared/config-types';
import {
  RemoteDeployService,
  RemoteInplaceDeploymentError,
} from '../src/main/services/remote-deploy-service';
import type { SshConnection, SshExecResult } from '../src/main/services/ssh-service';

const shell = resolvePosixTool('sh.exe', [
  'D:\\git\\Git\\usr\\bin\\sh.exe',
  'C:\\Program Files\\Git\\usr\\bin\\sh.exe',
]);
const cygpath = process.platform === 'win32'
  ? resolvePosixTool('cygpath.exe', [
    'D:\\git\\Git\\usr\\bin\\cygpath.exe',
    'C:\\Program Files\\Git\\usr\\bin\\cygpath.exe',
  ])
  : undefined;

describe('remote deployment scripts against a real POSIX filesystem', () => {
  it('activates and rolls back a transactional merge with a real backup', async () => {
    const harness = await createHarness();
    try {
      const targetPath = `${harness.remoteRoot}/site`;
      const targetDirectory = await harness.toNative(targetPath);
      await writeFiles(targetDirectory, {
        'index.html': 'old-index',
        'stale.txt': 'keep-me',
      });
      const artifact = await createArtifact(harness.nativeRoot, 'merge-release', {
        'index.html': 'new-index',
        'assets/new.js': 'new-asset',
      });
      const service = new RemoteDeployService();

      const state = await service.deploy({
        connection: harness.connection,
        server: serverFor(targetPath),
        deployment: deploymentFor('merge'),
        artifact,
        releaseId: artifact.releaseId,
        requiredFiles: ['index.html', 'assets/new.js'],
      });

      expect(state.phase).toBe('activated');
      expect(state.targetExisted).toBe(true);
      expect(await fs.readFile(path.join(targetDirectory, 'index.html'), 'utf8')).toBe('new-index');
      expect(await fs.readFile(path.join(targetDirectory, 'stale.txt'), 'utf8')).toBe('keep-me');
      expect(await fs.readFile(path.join(targetDirectory, 'assets', 'new.js'), 'utf8')).toBe('new-asset');
      const backupDirectory = await harness.toNative(state.backupPath || '');
      expect(await fs.readFile(path.join(backupDirectory, 'index.html'), 'utf8')).toBe('old-index');

      await service.rollback(harness.connection, state);

      expect(state.phase).toBe('rolledBack');
      expect(await fs.readFile(path.join(targetDirectory, 'index.html'), 'utf8')).toBe('old-index');
      expect(await fs.readFile(path.join(targetDirectory, 'stale.txt'), 'utf8')).toBe('keep-me');
      await expect(fs.access(path.join(targetDirectory, 'assets', 'new.js'))).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(fs.access(await harness.toNative(state.lockPath || ''))).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await fs.rm(harness.nativeRoot, { recursive: true, force: true });
    }
  });

  it.each(['replace', 'atomic'] as const)('restores an absent target when the first %s deployment is rolled back', async (strategy) => {
    const harness = await createHarness();
    try {
      const targetPath = `${harness.remoteRoot}/first-site`;
      const targetDirectory = await harness.toNative(targetPath);
      const artifact = await createArtifact(harness.nativeRoot, 'first-release', {
        'index.html': 'first-index',
      });
      const service = new RemoteDeployService();

      const state = await service.deploy({
        connection: harness.connection,
        server: serverFor(targetPath),
        deployment: deploymentFor(strategy),
        artifact,
        releaseId: artifact.releaseId,
        requiredFiles: ['index.html'],
      });

      expect(state.targetExisted).toBe(false);
      expect(await fs.readFile(path.join(targetDirectory, 'index.html'), 'utf8')).toBe('first-index');

      await service.rollback(harness.connection, state);

      await expect(fs.access(targetDirectory)).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(fs.access(await harness.toNative(state.lockPath || ''))).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await fs.rm(harness.nativeRoot, { recursive: true, force: true });
    }
  });

  it.runIf(process.platform !== 'win32')('activates a versioned release and restores the original directory on rollback', async () => {
    const harness = await createHarness();
    try {
      const targetPath = `${harness.remoteRoot}/versioned-site`;
      const targetDirectory = await harness.toNative(targetPath);
      await writeFiles(targetDirectory, { 'index.html': 'old-index' });
      const artifact = await createArtifact(harness.nativeRoot, 'versioned-release', {
        'index.html': 'new-index',
      });
      const service = new RemoteDeployService();

      const state = await service.deploy({
        connection: harness.connection,
        server: serverFor(targetPath),
        deployment: deploymentFor('replace', 2),
        artifact,
        releaseId: artifact.releaseId,
        requiredFiles: ['index.html'],
      });

      expect(state.versioned).toBe(true);
      expect((await fs.lstat(targetDirectory)).isSymbolicLink()).toBe(true);
      expect(await fs.readFile(path.join(targetDirectory, 'index.html'), 'utf8')).toBe('new-index');

      await service.rollback(harness.connection, state);

      expect((await fs.lstat(targetDirectory)).isSymbolicLink()).toBe(false);
      expect(await fs.readFile(path.join(targetDirectory, 'index.html'), 'utf8')).toBe('old-index');
      await expect(fs.access(await harness.toNative(state.releasePath || ''))).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await fs.rm(harness.nativeRoot, { recursive: true, force: true });
    }
  });

  it('persists a partial manifest and retains the package after an in-place overlay fails validation', async () => {
    const harness = await createHarness();
    try {
      const targetPath = `${harness.remoteRoot}/inplace-site`;
      const targetDirectory = await harness.toNative(targetPath);
      await writeFiles(targetDirectory, { 'index.html': 'old-index' });
      const artifact = await createArtifact(harness.nativeRoot, 'inplace-release', {
        'index.html': 'new-index',
      });
      const service = new RemoteDeployService();
      let deploymentError: unknown;

      try {
        await service.deploy({
          connection: harness.connection,
          server: serverFor(targetPath),
          deployment: deploymentFor('inplace', 2),
          artifact,
          releaseId: artifact.releaseId,
          requiredFiles: ['index.html', 'required-after-extract.txt'],
        });
      } catch (error) {
        deploymentError = error;
      }

      expect(deploymentError).toBeInstanceOf(RemoteInplaceDeploymentError);
      const partial = deploymentError as RemoteInplaceDeploymentError;
      expect(partial.remoteState.phase).toBe('partial');
      expect(await fs.readFile(path.join(targetDirectory, 'index.html'), 'utf8')).toBe('new-index');
      await expect(fs.access(await harness.toNative(partial.remoteState.packagePath))).resolves.toBeUndefined();
      const manifest = JSON.parse(await fs.readFile(await harness.toNative(partial.remoteState.manifestPath || ''), 'utf8')) as Record<string, unknown>;
      expect(manifest).toMatchObject({ phase: 'partial', targetMutationStarted: true, activated: false });

      await service.cleanup(harness.connection, partial.remoteState);

      await expect(fs.access(await harness.toNative(partial.remoteState.packagePath))).resolves.toBeUndefined();
      await expect(fs.access(await harness.toNative(partial.remoteState.lockPath || ''))).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await fs.rm(harness.nativeRoot, { recursive: true, force: true });
    }
  });

  it('does not delete the first deployment resources when a second deployment loses the target lock', async () => {
    const harness = await createHarness();
    try {
      const targetPath = `${harness.remoteRoot}/locked-site`;
      const targetDirectory = await harness.toNative(targetPath);
      await writeFiles(targetDirectory, { 'index.html': 'old-index' });
      const firstArtifact = await createArtifact(harness.nativeRoot, 'lock-first', { 'index.html': 'first-index' });
      const secondArtifact = await createArtifact(harness.nativeRoot, 'lock-second', { 'index.html': 'second-index' });
      const service = new RemoteDeployService();

      const firstState = await service.prepare({
        connection: harness.connection,
        server: serverFor(targetPath),
        deployment: deploymentFor('merge'),
        artifact: firstArtifact,
        releaseId: firstArtifact.releaseId,
        requiredFiles: ['index.html'],
      });

      await expect(service.prepare({
        connection: harness.connection,
        server: serverFor(targetPath),
        deployment: deploymentFor('merge'),
        artifact: secondArtifact,
        releaseId: secondArtifact.releaseId,
        requiredFiles: ['index.html'],
      })).rejects.toMatchObject({ code: 'remote-lock-held' });

      await expect(fs.access(await harness.toNative(firstState.packagePath))).resolves.toBeUndefined();
      await expect(fs.access(await harness.toNative(firstState.stagePath || ''))).resolves.toBeUndefined();
      expect((await fs.readFile(path.join(await harness.toNative(firstState.lockPath || ''), 'owner'), 'utf8')).trim()).toBe(firstState.lockOwner);
      expect(await fs.readFile(path.join(targetDirectory, 'index.html'), 'utf8')).toBe('old-index');

      await service.cleanup(harness.connection, firstState);

      await expect(fs.access(await harness.toNative(firstState.lockPath || ''))).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await fs.rm(harness.nativeRoot, { recursive: true, force: true });
    }
  });
});

interface PosixHarness {
  nativeRoot: string;
  remoteRoot: string;
  connection: SshConnection;
  toNative(remotePath: string): Promise<string>;
}

async function createHarness(): Promise<PosixHarness> {
  const nativeRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'fe-deployer-remote-e2e-'));
  const remoteRoot = await toPosixPath(nativeRoot);
  const toNative = (remotePath: string): Promise<string> => toNativePath(remotePath);
  const connection: SshConnection = {
    fingerprint: 'local-posix-e2e',
    exec: (command) => runShell(command),
    upload: async (localPath, remotePath, onProgress) => {
      const destination = await toNative(remotePath);
      await fs.mkdir(path.dirname(destination), { recursive: true });
      await fs.copyFile(localPath, destination);
      const size = (await fs.stat(localPath)).size;
      onProgress?.(size, size);
    },
    writeFile: async (remotePath, content) => {
      const destination = await toNative(remotePath);
      await fs.mkdir(path.dirname(destination), { recursive: true });
      await fs.writeFile(destination, content, 'utf8');
    },
    close: () => undefined,
  };
  return { nativeRoot, remoteRoot, connection, toNative };
}

async function createArtifact(nativeRoot: string, releaseId: string, files: Record<string, string>): Promise<ArtifactInfo> {
  const sourceDirectory = path.join(nativeRoot, `source-${releaseId}`);
  await writeFiles(sourceDirectory, files);
  const archivePath = path.join(nativeRoot, `${releaseId}.tar.gz`);
  await tar.create({ cwd: sourceDirectory, file: archivePath, gzip: true, portable: true }, ['.']);
  const bytes = await fs.readFile(archivePath);
  return {
    archivePath,
    archiveName: path.basename(archivePath),
    sha256: createHash('sha256').update(bytes).digest('hex'),
    sizeBytes: bytes.length,
    outputDirectory: sourceDirectory,
    releaseId,
  };
}

async function writeFiles(directory: string, files: Record<string, string>): Promise<void> {
  await Promise.all(Object.entries(files).map(async ([relativePath, content]) => {
    const filePath = path.join(directory, ...relativePath.split('/'));
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, content, 'utf8');
  }));
}

function serverFor(remotePath: string) {
  return { ...structuredClone(DEFAULT_CONFIG.server), remotePath };
}

function deploymentFor(strategy: DeploymentStrategy, keepReleases = 0) {
  return { ...structuredClone(DEFAULT_CONFIG.deployment), strategy, keepReleases };
}

async function runShell(command: string): Promise<SshExecResult> {
  // Git for Windows only prepends its POSIX tool directories for a login
  // shell. Linux runners behave the same for these non-interactive scripts.
  const result = await runFile(shell, ['-lc', command]);
  return { code: result.code, stdout: result.stdout, stderr: result.stderr };
}

async function toPosixPath(nativePath: string): Promise<string> {
  if (!cygpath) return nativePath;
  const result = await runFile(cygpath, ['-u', nativePath]);
  if (result.code !== 0) throw new Error(`cygpath -u failed: ${result.stderr}`);
  return result.stdout.trim();
}

async function toNativePath(remotePath: string): Promise<string> {
  if (!cygpath) return remotePath;
  const result = await runFile(cygpath, ['-w', remotePath]);
  if (result.code !== 0) throw new Error(`cygpath -w failed: ${result.stderr}`);
  return result.stdout.trim();
}

function runFile(executable: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(executable, args, { encoding: 'utf8', maxBuffer: 2 * 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => {
      const exitCode = error && typeof (error as NodeJS.ErrnoException & { code?: number | string }).code === 'number'
        ? (error as NodeJS.ErrnoException & { code: number }).code
        : error ? 1 : 0;
      resolve({ code: exitCode, stdout, stderr });
    });
  });
}

function resolvePosixTool(fallback: string, candidates: string[]): string {
  if (process.platform !== 'win32') return fallback.replace(/\.exe$/u, '');
  return candidates.find((candidate) => existsSync(candidate)) || fallback;
}
