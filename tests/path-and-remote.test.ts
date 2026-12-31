import { existsSync, promises as fs } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import os from 'node:os';
import path from 'node:path';
import { assertSafeRelativePath, assertSafeRemotePath } from '../src/shared/path-utils';
import { resolveSessionRoot } from '../src/main/services/deployment-orchestrator';
import {
  buildActivateScript,
  buildDeployScript,
  buildFinalizeScript,
  buildInplaceExtractScript,
  buildInplaceRetentionScript,
  buildListReleasesScript,
  buildMergeActivateScript,
  buildMergePrepareScript,
  buildPreflightScript,
  buildPrepareScript,
  buildRetentionScript,
  buildRollbackScript,
  buildVersionedActivateScript,
  buildVersionedDeployScript,
  buildVersionedPrepareScript,
  shellQuote,
} from '../src/main/services/remote-deploy-scripts';

const execFileAsync = promisify(execFile);

describe('path validation and remote scripts', () => {
  it('chooses a project-local session root when the fallback is on another drive', () => {
    if (process.platform !== 'win32') {
      expect(resolveSessionRoot('/work/project', '/tmp/sessions')).toBe('/tmp/sessions');
      return;
    }

    expect(resolveSessionRoot('D:\\work\\project', 'C:\\Users\\tester\\sessions'))
      .toBe('D:\\work\\.fe-deployer-sessions');
    expect(resolveSessionRoot('C:\\work\\project', 'C:\\Users\\tester\\sessions'))
      .toBe('C:\\Users\\tester\\sessions');
  });

  it('blocks traversal and accepts the requested absolute remote form', () => {
    expect(() => assertSafeRelativePath('../build', '产物目录')).toThrow();
    expect(assertSafeRemotePath('/home/mes-sass/mes.bc')).toBe('/home/mes-sass/mes.bc');
    expect(() => assertSafeRemotePath('/home/../root')).toThrow();
  });

  it('quotes shell values and uses a staged replacement', () => {
    expect(shellQuote("/tmp/a'b")).toBe("'/tmp/a'\\''b'");
    const script = buildDeployScript({
      targetPath: '/home/mes-sass/mes.bc',
      packagePath: '/home/mes-sass/.incoming/release.tar.gz',
      checksumPath: '/home/mes-sass/.incoming/release.tar.gz.sha256',
      stagePath: '/home/mes-sass/.mes.bc-stage-release',
      backupPath: '/home/mes-sass/.mes.bc-backup-release',
      requiredFile: 'index.html',
      strategy: 'replace',
    });
    expect(script).toContain('tar -xzf');
    expect(script).toContain('mv --');
    expect(script).toContain('FE_DEPLOYER_DEPLOYED');
    expect(buildRollbackScript('/home/mes-sass/mes.bc', '/home/mes-sass/.backup', '/tmp/a', '/tmp/a.sha256')).toContain('FE_DEPLOYER_ROLLED_BACK');
    const versionedRollback = buildRollbackScript('/home/mes-sass/mes.bc', '/home/mes-sass/.backup', '/tmp/a', '/tmp/a.sha256', '/home/mes-sass/.releases/new');
    expect(versionedRollback).toContain('failed');
    expect(versionedRollback).toContain('mv -- "$backup" "$target"');
    expect(versionedRollback).not.toContain('\nelse\n');
    const firstDeploymentRollback = buildRollbackScript('/home/mes-sass/mes.bc', '/home/mes-sass/.backup', '/tmp/a', '/tmp/a.sha256', undefined, undefined, false);
    expect(firstDeploymentRollback).toContain('rm -rf -- "$target"');
    const missingBackupRollback = buildRollbackScript('/home/mes-sass/mes.bc', '/home/mes-sass/.backup', '/tmp/a', '/tmp/a.sha256', undefined, undefined, true);
    expect(missingBackupRollback).toContain('REMOTE_BACKUP_MISSING');
    expect(buildRollbackScript('/home/mes-sass/mes.bc', '/home/mes-sass/.backup', '/tmp/a', '/tmp/a.sha256', undefined, '/home/mes-sass/.stage/release')).toContain("rm -rf -- '/home/mes-sass/.stage/release'");
    expect(buildRetentionScript('/home/mes-sass/mes.bc', '/home/mes-sass/.mes.bc.fe-deployer-releases', 5)).toContain('stat -c %Y');
    expect(buildRetentionScript('/home/mes-sass/mes.bc', '/home/mes-sass/.mes.bc.fe-deployer-releases', 5)).toContain('sort -nr');
    expect(buildRetentionScript('/home/mes-sass/mes.bc', '/home/mes-sass/.mes.bc.fe-deployer-releases', 5)).not.toContain('$(find');
    const listing = buildListReleasesScript({ targetPath: '/home/mes-sass/mes bc', controlRootPath: '/home/mes-sass/.mes bc.fe-deployer' });
    expect(listing).not.toContain('$(find');
    expect(listing).toContain('for package in "$package_root"/fe-deployer-*.tar.gz; do');
  });

  it('handles remote paths containing spaces in retention and release listing scripts', async () => {
    const shell = resolvePosixShell();
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fe-deployer-space-path-'));
    try {
      const releaseRoot = path.join(root, 'release root');
      for (const name of ['release one', 'release two', 'release three']) {
        await fs.mkdir(path.join(releaseRoot, name), { recursive: true });
      }
      const seed = Date.now() / 1000 - 3600;
      for (const [index, name] of ['release one', 'release two', 'release three'].entries()) {
        await fs.utimes(path.join(releaseRoot, name), seed + index * 60, seed + index * 60);
      }
      await execFileAsync(shell, ['-c', buildRetentionScript('site dir', 'release root', 2)], { cwd: root, env: posixShellEnv() });
      expect(existsSync(path.join(releaseRoot, 'release one'))).toBe(false);
      expect(existsSync(path.join(releaseRoot, 'release two'))).toBe(true);
      expect(existsSync(path.join(releaseRoot, 'release three'))).toBe(true);

      const controlRoot = path.join(root, 'control root');
      await fs.mkdir(path.join(controlRoot, 'manifests'), { recursive: true });
      await fs.mkdir(path.join(controlRoot, 'packages'), { recursive: true });
      await fs.writeFile(path.join(controlRoot, 'packages', 'fe-deployer-sha256-abc-1764561601234.tar.gz'), 'x');
      const listed = await execFileAsync(shell, ['-c', buildListReleasesScript({ targetPath: 'site dir', controlRootPath: 'control root' })], { cwd: root, env: posixShellEnv() });
      expect(listed.stdout).toContain('FE_DEPLOYER_MODE inplace');
      expect(listed.stdout).toContain('fe-deployer-sha256-abc-1764561601234\t');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('reports every missing remote capability before it mutates the target', async () => {
    const emptyPath = await fs.mkdtemp(path.join(os.tmpdir(), 'fe-deployer-empty-path-'));
    const script = buildPreflightScript({
      targetPath: '/srv/site',
      controlRootPath: '/srv/.site.fe-deployer',
      incomingDirectory: '/srv/.site.fe-deployer/incoming',
      releaseRootPath: '/srv/.site.fe-deployer/releases',
      lockPath: '/srv/.site.fe-deployer/lock',
      lockOwner: 'owner',
      artifactSha256: 'checksum',
      requiredFile: 'index.html',
      strategy: 'replace',
    });
    try {
      await expect(execFileAsync(resolvePosixShell(), ['-c', script], {
        env: { ...process.env, PATH: emptyPath },
      })).rejects.toMatchObject({ code: 69 });
      await execFileAsync(resolvePosixShell(), ['-c', `${script}`], {
        env: { ...process.env, PATH: emptyPath },
      }).catch((error: { stderr?: string }) => {
        for (const capability of ['sh', 'tar', 'cut', 'mkdir', 'mv', 'rm', 'rmdir', 'cp', 'ln', 'readlink', 'ls', 'cat', 'checksum']) {
          expect(error.stderr).toContain(`FE_DEPLOYER_MISSING ${capability}`);
        }
      });
    } finally {
      await fs.rm(emptyPath, { recursive: true, force: true });
    }
  });

  it('generates scripts that pass POSIX shell syntax validation', async () => {
    const shell = resolvePosixShell();
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'fe-deployer-shell-syntax-'));
    const scripts = [
      buildPreflightScript({
        targetPath: '/srv/site',
        controlRootPath: '/srv/.site.fe-deployer',
        incomingDirectory: '/srv/.site.fe-deployer/incoming',
        packageRootPath: '/srv/.site.fe-deployer/packages',
        releaseRootPath: '/srv/.site.fe-deployer/releases',
        releasePath: '/srv/.site.fe-deployer/releases/release',
        lockPath: '/srv/.site.fe-deployer/lock',
        lockOwner: 'owner',
        artifactSha256: 'checksum',
        requiredFile: 'index.html',
        strategy: 'replace',
        requiredFreeBytes: 50 * 1024 * 1024,
      }),
      buildPreflightScript({
        targetPath: '/srv/site',
        controlRootPath: '/srv/.site.fe-deployer',
        incomingDirectory: '/srv/.site.fe-deployer/incoming',
        packageRootPath: '/srv/.site.fe-deployer/packages',
        lockPath: '/srv/.site.fe-deployer/lock',
        lockOwner: 'owner',
        artifactSha256: 'checksum',
        requiredFile: 'index.html',
        strategy: 'inplace',
      }),
      buildPrepareScript({
        packagePath: '/srv/.site.fe-deployer/incoming/release.tar.gz',
        checksumPath: '/srv/.site.fe-deployer/incoming/release.tar.gz.sha256',
        stagePath: '/srv/.site.fe-deployer/stages/release',
        requiredFile: 'index.html',
      }),
      buildFinalizeScript({
        uploadPackagePath: '/srv/.site.fe-deployer/incoming/release.tar.gz.part',
        uploadChecksumPath: '/srv/.site.fe-deployer/incoming/release.tar.gz.sha256.part',
        packagePath: '/srv/.site.fe-deployer/incoming/release.tar.gz',
        checksumPath: '/srv/.site.fe-deployer/incoming/release.tar.gz.sha256',
      }),
      buildInplaceExtractScript({
        packagePath: '/srv/.site.fe-deployer/packages/release.tar.gz',
        targetPath: '/srv/site',
        requiredFile: 'index.html',
      }),
      buildInplaceRetentionScript('/srv/.site.fe-deployer/packages', 2),
      buildMergePrepareScript({
        packagePath: '/srv/.site.fe-deployer/incoming/release.tar.gz',
        checksumPath: '/srv/.site.fe-deployer/incoming/release.tar.gz.sha256',
        stagePath: '/srv/.site.fe-deployer/stages/release',
        targetPath: '/srv/site',
        requiredFile: 'index.html',
      }),
      buildVersionedPrepareScript({
        packagePath: '/srv/.site.fe-deployer/incoming/release.tar.gz',
        checksumPath: '/srv/.site.fe-deployer/incoming/release.tar.gz.sha256',
        stagePath: '/srv/.site.fe-deployer/stages/release',
        releasePath: '/srv/.site.fe-deployer/releases/release',
        releaseId: 'release',
        artifactSha256: 'checksum',
        requiredFile: 'index.html',
        releaseReused: false,
      }),
      buildVersionedPrepareScript({
        packagePath: '/srv/.site.fe-deployer/incoming/release.tar.gz',
        checksumPath: '/srv/.site.fe-deployer/incoming/release.tar.gz.sha256',
        stagePath: '/srv/.site.fe-deployer/stages/release',
        releasePath: '/srv/.site.fe-deployer/releases/release',
        releaseId: 'release',
        artifactSha256: 'checksum',
        requiredFile: 'index.html',
        releaseReused: true,
      }),
      buildActivateScript({
        targetPath: '/srv/site',
        stagePath: '/srv/.site.fe-deployer/stages/release',
        backupPath: '/srv/.site.fe-deployer/backups/release',
        strategy: 'replace',
      }),
      buildActivateScript({
        targetPath: '/srv/site',
        stagePath: '/srv/.site.fe-deployer/stages/release',
        strategy: 'merge',
      }),
      buildMergeActivateScript({
        targetPath: '/srv/site',
        stagePath: '/srv/.site.fe-deployer/stages/release',
        backupPath: '/srv/.site.fe-deployer/backups/release',
      }),
      buildVersionedActivateScript({
        targetPath: '/srv/site',
        backupPath: '/srv/.site.fe-deployer/backups/release',
        releasePath: '/srv/.site.fe-deployer/releases/release',
      }),
      buildDeployScript({
        targetPath: '/srv/site',
        packagePath: '/srv/.site.fe-deployer/incoming/release.tar.gz',
        checksumPath: '/srv/.site.fe-deployer/incoming/release.tar.gz.sha256',
        stagePath: '/srv/.site.fe-deployer/stages/release',
        backupPath: '/srv/.site.fe-deployer/backups/release',
        requiredFile: 'index.html',
        strategy: 'replace',
      }),
      buildDeployScript({
        targetPath: '/srv/site',
        packagePath: '/srv/.site.fe-deployer/incoming/release.tar.gz',
        checksumPath: '/srv/.site.fe-deployer/incoming/release.tar.gz.sha256',
        stagePath: '/srv/.site.fe-deployer/stages/release',
        backupPath: '/srv/.site.fe-deployer/backups/release',
        requiredFile: 'index.html',
        strategy: 'merge',
      }),
      buildVersionedDeployScript({
        targetPath: '/srv/site',
        packagePath: '/srv/.site.fe-deployer/incoming/release.tar.gz',
        checksumPath: '/srv/.site.fe-deployer/incoming/release.tar.gz.sha256',
        stagePath: '/srv/.site.fe-deployer/stages/release',
        backupPath: '/srv/.site.fe-deployer/backups/release',
        releaseRootPath: '/srv/.site.fe-deployer/releases',
        releasePath: '/srv/.site.fe-deployer/releases/release',
        requiredFile: 'index.html',
        releaseReused: false,
      }),
      buildVersionedDeployScript({
        targetPath: '/srv/site',
        packagePath: '/srv/.site.fe-deployer/incoming/release.tar.gz',
        checksumPath: '/srv/.site.fe-deployer/incoming/release.tar.gz.sha256',
        stagePath: '/srv/.site.fe-deployer/stages/release',
        backupPath: '/srv/.site.fe-deployer/backups/release',
        releaseRootPath: '/srv/.site.fe-deployer/releases',
        releasePath: '/srv/.site.fe-deployer/releases/release',
        requiredFile: 'index.html',
        releaseReused: true,
      }),
      buildRollbackScript('/srv/site', '/srv/.site.fe-deployer/backups/release', '/srv/.site.fe-deployer/incoming/release.tar.gz', '/srv/.site.fe-deployer/incoming/release.tar.gz.sha256'),
      buildRollbackScript('/srv/site', '/srv/.site.fe-deployer/backups/release', '/srv/.site.fe-deployer/incoming/release.tar.gz', '/srv/.site.fe-deployer/incoming/release.tar.gz.sha256', '/srv/.site.fe-deployer/releases/release'),
      buildRollbackScript('/srv/site', '/srv/.site.fe-deployer/backups/release', '/srv/.site.fe-deployer/incoming/release.tar.gz', '/srv/.site.fe-deployer/incoming/release.tar.gz.sha256', undefined, undefined, false),
      buildRollbackScript('/srv/site', '/srv/.site.fe-deployer/backups/release', '/srv/.site.fe-deployer/incoming/release.tar.gz', '/srv/.site.fe-deployer/incoming/release.tar.gz.sha256', undefined, undefined, true),
      buildRetentionScript('/srv/site', '/srv/.site.fe-deployer/releases', 3),
    ];
    try {
      for (const [index, script] of scripts.entries()) {
        const filePath = path.join(directory, `script-${index}.sh`);
        await fs.writeFile(filePath, `${script}\n`, 'utf8');
        await expect(execFileAsync(shell, ['-n', filePath])).resolves.toBeDefined();
      }
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  it('injects the disk preflight requirement and keeps it disabled by default', () => {
    const base = {
      targetPath: '/srv/site',
      controlRootPath: '/srv/.site.fe-deployer',
      incomingDirectory: '/srv/.site.fe-deployer/incoming',
      releaseRootPath: '/srv/.site.fe-deployer/releases',
      releasePath: '/srv/.site.fe-deployer/releases/release',
      lockPath: '/srv/.site.fe-deployer/lock',
      lockOwner: 'owner',
      artifactSha256: 'checksum',
      requiredFile: 'index.html',
      strategy: 'replace',
    } as const;
    const withCheck = buildPreflightScript({ ...base, requiredFreeBytes: 50 * 1024 * 1024 + 1 });
    expect(withCheck).toContain('df -Pk');
    expect(withCheck).toContain('required_free_kb=51201');
    expect(withCheck).toContain('FE_DEPLOYER_DISK_INSUFFICIENT');
    expect(withCheck).toContain('FE_DEPLOYER_DISK_FREE_UNKNOWN');
    // 远端复用已有版本（RELEASE_EXISTS）时脚本内跳过磁盘检查。
    expect(withCheck).toContain('release_reused=1');
    expect(withCheck).toContain('[ "$release_reused" -ne 1 ]');
    const withoutCheck = buildPreflightScript({ ...base });
    expect(withoutCheck).toContain('required_free_kb=0');
    expect(withoutCheck).toContain('df -Pk');
  });
});

function resolvePosixShell(): string {
  return process.platform === 'win32'
    ? ['D:\\git\\Git\\usr\\bin\\sh.exe', 'C:\\Program Files\\Git\\usr\\bin\\sh.exe', 'sh.exe'].find((candidate) => existsSync(candidate)) || 'sh.exe'
    : 'sh';
}

/**
 * 本地执行远端脚本时保证 stat/sort/awk/rm 可用：
 * Windows 的父进程 PATH 不一定包含 Git 的 usr/bin，sh.exe 也不会自动补全，
 * 缺失时 pipeline 中段会静默失败（退出码仍为 0），所以显式把 sh.exe 同级的 usr/bin 前置。
 */
function posixShellEnv(): NodeJS.ProcessEnv {
  const shell = resolvePosixShell();
  const shellBinDirectory = path.dirname(shell);
  const existingPath = process.env.PATH || '';
  const include = (candidate: string): boolean => candidate.length > 0 && !existingPath.toLowerCase().includes(candidate.toLowerCase());
  const extras = include(shellBinDirectory) ? `${shellBinDirectory};` : '';
  return { ...process.env, PATH: `${extras}${existingPath}` };
}
