import { assertSafeRelativePath, assertSafeRemotePath } from '../src/shared/path-utils';
import { resolveSessionRoot } from '../src/main/services/deployment-orchestrator';
import { buildDeployScript, buildRetentionScript, buildRollbackScript, shellQuote } from '../src/main/services/remote-deploy-service';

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
    expect(versionedRollback).toContain('else');
    expect(buildRetentionScript('/home/mes-sass/mes.bc', '/home/mes-sass/.mes.bc.fe-deployer-releases', 5)).toContain('count');
    expect(buildRetentionScript('/home/mes-sass/mes.bc', '/home/mes-sass/.mes.bc.fe-deployer-releases', 5)).toContain('readlink');
  });
});
