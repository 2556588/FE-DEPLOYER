import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CommandRunner, formatCommand, quoteWindowsCmdArg, resolveExecutable } from '../src/main/services/command-runner';

async function removeFixtureDirectory(directory: string): Promise<void> {
  for (let attempt = 0; attempt < 30; attempt += 1) {
    try {
      await fs.rm(directory, { recursive: true, force: true });
      return;
    } catch (error) {
      const code = error && typeof error === 'object' && 'code' in error ? (error as { code?: string }).code : undefined;
      if (code !== 'EBUSY' && code !== 'EPERM') throw error;
      await new Promise<void>((resolve) => setTimeout(resolve, 500));
    }
  }
  await fs.rm(directory, { recursive: true, force: true });
}

describe('CommandRunner', () => {
  it('resolves package-manager shims on Windows', () => {
    if (process.platform !== 'win32') {
      expect(resolveExecutable('yarn')).toBe('yarn');
      return;
    }
    expect(resolveExecutable('npm')).toBe('npm.cmd');
    expect(resolveExecutable('yarn')).toBe('yarn.cmd');
    expect(resolveExecutable('corepack')).toBe('corepack.cmd');
  });

  it('escapes command arguments that contain shell metacharacters', () => {
    const escaped = quoteWindowsCmdArg('dist folder & copy', true);
    expect(escaped).toContain('^');
    expect(escaped).not.toBe('dist folder & copy');
  });

  it('runs npm.cmd through cmd.exe on Windows', async () => {
    if (process.platform !== 'win32') return;
    const result = await new CommandRunner().run({ program: 'npm', args: ['--version'] }, { cwd: process.cwd() });
    expect(result.code).toBe(0);
    expect(result.stdout.trim()).toMatch(/^\d+\.\d+\.\d+/u);
    expect(formatCommand({ program: 'npm', args: ['--version'] })).toBe('npm --version');
  });

  it('does not start a command when cancellation was already requested', async () => {
    const controller = new AbortController();
    controller.abort();

    await expect(new CommandRunner().run({ program: process.execPath, args: ['-e', 'setTimeout(() => {}, 1000)'] }, {
      cwd: process.cwd(),
      signal: controller.signal,
    })).rejects.toMatchObject({ code: 'cancelled' });
  });

  it('terminates the complete npm command tree when cancelled on Windows', async () => {
    if (process.platform !== 'win32') return;
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'fe-deployer-command-cancel-'));
    const controller = new AbortController();
    const startedAt = Date.now();
    try {
      await fs.writeFile(path.join(directory, 'package.json'), JSON.stringify({
        scripts: { wait: 'node -e "setTimeout(() => {}, 10000)"' },
      }));
      const running = new CommandRunner().run({ program: 'npm', args: ['run', 'wait'] }, {
        cwd: directory,
        signal: controller.signal,
      });
      await new Promise<void>((resolve) => setTimeout(resolve, 500));
      controller.abort();
      const result = await running;
      expect(result.code).not.toBe(0);
      expect(result.termination).toBe('cancelled');
      expect(Date.now() - startedAt).toBeLessThan(5000);
    } finally {
      await removeFixtureDirectory(directory);
    }
  });

  it('retains bounded output while forwarding every output chunk', async () => {
    const received: Array<{ chunk: string; stream: 'stdout' | 'stderr' }> = [];
    const size = 400 * 1024;
    const result = await new CommandRunner().run({
      program: process.execPath,
      args: ['-e', `const value = 'x'.repeat(${size}); process.stdout.write(value); process.stderr.write(value);`],
    }, {
      cwd: process.cwd(),
      onOutput: (chunk, stream) => received.push({ chunk, stream }),
    });

    expect(result.code).toBe(0);
    expect(result.stdout.length).toBeLessThanOrEqual(262144);
    expect(result.stderr.length).toBeLessThanOrEqual(262144);
    expect(received.some(({ stream }) => stream === 'stdout')).toBe(true);
    expect(received.some(({ stream }) => stream === 'stderr')).toBe(true);
    expect(received.filter(({ stream }) => stream === 'stdout').map(({ chunk }) => chunk).join('').length).toBe(size);
    expect(received.filter(({ stream }) => stream === 'stderr').map(({ chunk }) => chunk).join('').length).toBe(size);
  });

  it('reports timed-out commands separately from cancellation', async () => {
    const result = await new CommandRunner().run({
      program: process.execPath,
      args: ['-e', 'setTimeout(() => {}, 10000)'],
    }, {
      cwd: process.cwd(),
      timeoutMs: 100,
    });

    expect(result.code).not.toBe(0);
    expect(result.termination).toBe('timedOut');
  });

  it('rejects non-finite output limits before starting a command', async () => {
    await expect(new CommandRunner().run({
      program: process.execPath,
      args: ['-e', 'process.exit(0)'],
    }, {
      cwd: process.cwd(),
      maxOutputBytes: Number.POSITIVE_INFINITY,
    })).rejects.toMatchObject({ code: 'invalid-command-output-limit' });
  });

  it('keeps the first termination reason when an abort precedes the timeout', async () => {
    const controller = new AbortController();
    const running = new CommandRunner().run({
      program: process.execPath,
      args: ['-e', 'setTimeout(() => {}, 10000)'],
    }, {
      cwd: process.cwd(),
      signal: controller.signal,
      timeoutMs: 100,
    });
    controller.abort();

    const result = await running;
    expect(result.termination).toBe('cancelled');
  });

  it('reports taskkill failure without claiming tree termination on Windows', async () => {
    if (process.platform !== 'win32') return;
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'fe-deployer-command-taskkill-failure-'));
    const previousTaskkillPath = process.env.FE_DEPLOYER_TASKKILL_PATH;
    process.env.FE_DEPLOYER_TASKKILL_PATH = process.execPath;
    const startedAt = Date.now();
    try {
      await fs.writeFile(path.join(directory, 'package.json'), JSON.stringify({
        // Keep the descendant alive longer than the bounded direct-child
        // fallback. This proves a failed tree termination resolves the
        // command promise without waiting for inherited handles to close.
        scripts: { wait: 'node -e "setTimeout(() => {}, 4000)"' },
      }));
      const result = await new CommandRunner().run({
        program: 'npm',
        args: ['run', 'wait'],
      }, {
        cwd: directory,
        timeoutMs: 100,
      });

      expect(result.termination).toBe('timedOut');
      expect(result.terminationFailure).toBe('taskkillFailed');
      expect(result.diagnostics?.some((detail) => detail.includes('taskkill'))).toBe(true);
      expect(Date.now() - startedAt).toBeLessThan(3500);
      // The deliberately surviving fixture is finite; wait for it before
      // removing its cwd so this test does not leave a process behind.
      await new Promise<void>((resolve) => setTimeout(resolve, 4300));
    } finally {
      if (previousTaskkillPath === undefined) delete process.env.FE_DEPLOYER_TASKKILL_PATH;
      else process.env.FE_DEPLOYER_TASKKILL_PATH = previousTaskkillPath;
      await removeFixtureDirectory(directory);
    }
  });
});
