import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CommandRunner, formatCommand, quoteWindowsCmdArg, resolveExecutable } from '../src/main/services/command-runner';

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
      expect(Date.now() - startedAt).toBeLessThan(5000);
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }
  });
});
