import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';

const script = path.resolve('scripts/smoke-packaged-app.mjs');

function runFixture(
  source: string,
  timeout = 2000,
  environment: NodeJS.ProcessEnv = process.env,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, '--executable', process.execPath,
      '--timeout-ms', String(timeout), '--argument', '-e', '--argument', source], { windowsHide: true, env: environment });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (data: Buffer) => { stdout += data.toString(); });
    child.stderr.on('data', (data: Buffer) => { stderr += data.toString(); });
    child.once('error', reject);
    child.once('close', (code) => resolve({ code, stdout, stderr }));
  });
}

describe('packaged smoke runner', () => {
  it('rejects exit zero without proof of renderer startup', async () => {
    const result = await runFixture('process.exit(0)');
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('missing FE_DEPLOYER_SMOKE_OK');
  });

  it('accepts a complete success marker followed by exit zero', async () => {
    const result = await runFixture('console.log("FE_DEPLOYER_SMOKE_OK")');
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('Packaged application smoke passed');
  });

  it('retains proof of startup when later output exceeds the diagnostic buffer', async () => {
    const result = await runFixture('console.log("FE_DEPLOYER_SMOKE_OK"); console.log("x".repeat(70 * 1024))');
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('Packaged application smoke passed');
  });

  it('rejects a failure exit even when a marker was emitted', async () => {
    const result = await runFixture('console.log("FE_DEPLOYER_SMOKE_OK"); process.exitCode = 2');
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('exit code 2');
  });

  it('does not accept a marker embedded inside an error message', async () => {
    const result = await runFixture('console.log("ERROR: FE_DEPLOYER_SMOKE_OK missing")');
    expect(result.code).toBe(1);
  });

  it('terminates a stalled fixture and reports a timeout', async () => {
    const result = await runFixture('setTimeout(() => {}, 10000)', 500);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('timed out');
  });

  it('bounds timeout cleanup when taskkill cannot be launched', async () => {
    const startedAt = Date.now();
    const result = await runFixture(
      'setTimeout(() => {}, 10000)',
      200,
      { ...process.env, FE_DEPLOYER_TASKKILL_PATH: path.join(os.tmpdir(), 'missing-smoke-taskkill.exe') },
    );

    expect(result.code).toBe(1);
    expect(result.stderr).toContain('timed out');
    expect(result.stderr).toContain('Termination warning');
    expect(Date.now() - startedAt).toBeLessThan(3500);
  });
});
