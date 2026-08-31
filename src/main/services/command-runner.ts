import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { platform } from 'node:os';
import type { CommandSpec } from '../../shared/config-types';
import { UserFacingError } from '../../shared/errors';

export interface CommandRunOptions {
  cwd: string;
  env?: Record<string, string>;
  timeoutMs?: number;
  signal?: AbortSignal;
  onOutput?: (chunk: string, stream: 'stdout' | 'stderr') => void;
}

export interface CommandResult {
  code: number;
  signal?: NodeJS.Signals;
  stdout: string;
  stderr: string;
}

export class CommandRunner {
  private active = new Set<ChildProcessWithoutNullStreams>();

  async run(spec: CommandSpec, options: CommandRunOptions): Promise<CommandResult> {
    throwIfCancelled(options.signal);
    const invocation = resolveSpawnInvocation(spec);
    const environment = buildEnvironment(spec.env, options.env);
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(invocation.executable, invocation.args, {
        cwd: options.cwd,
        env: environment,
        shell: false,
        windowsHide: true,
        ...invocation.options,
      });
    } catch (error) {
      throw commandStartError(spec, options.cwd, invocation.executable, error);
    }
    this.active.add(child);

    let stdout = '';
    let stderr = '';
    let settled = false;
    let timer: NodeJS.Timeout | undefined;

    const abort = (): void => {
      if (!settled) terminateProcessTree(child);
    };
    options.signal?.addEventListener('abort', abort, { once: true });
    if (options.timeoutMs && options.timeoutMs > 0) {
      timer = setTimeout(() => terminateProcessTree(child), options.timeoutMs);
    }

    return new Promise<CommandResult>((resolve, reject) => {
      const finish = (callback: () => void): void => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        options.signal?.removeEventListener('abort', abort);
        this.active.delete(child);
        callback();
      };

      child.stdout.on('data', (data: Buffer | string) => {
        const text = data.toString();
        stdout += text;
        options.onOutput?.(text, 'stdout');
      });
      child.stderr.on('data', (data: Buffer | string) => {
        const text = data.toString();
        stderr += text;
        options.onOutput?.(text, 'stderr');
      });
      child.once('error', (error) => finish(() => reject(commandStartError(spec, options.cwd, invocation.executable, error))));
      child.once('close', (code, signal) => finish(() => resolve({
        code: code ?? (signal ? 1 : 0),
        signal: signal ?? undefined,
        stdout,
        stderr,
      })));
    });
  }

  cancelAll(): void {
    for (const child of this.active) terminateProcessTree(child);
  }
}

function throwIfCancelled(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new UserFacingError('cancelled', '操作已取消');
}

/**
 * On Windows npm/pnpm/yarn/bun are commonly launched through cmd.exe. Killing
 * that wrapper alone leaves the Node process started by the .cmd file alive.
 * taskkill /T terminates the complete process tree rooted at the child PID.
 */
function terminateProcessTree(child: ChildProcessWithoutNullStreams): void {
  if (platform() === 'win32' && child.pid) {
    try {
      const killer = spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      killer.once('error', () => child.kill('SIGTERM'));
      killer.once('close', () => {
        if (!child.killed) child.kill('SIGTERM');
      });
      return;
    } catch {
      // Fall through to the direct child termination fallback.
    }
  }
  child.kill('SIGTERM');
}

export function resolveExecutable(program: string): string {
  if (platform() !== 'win32') return program;
  if (program.toLowerCase() === 'npm') return 'npm.cmd';
  if (program.toLowerCase() === 'npx') return 'npx.cmd';
  if (program.toLowerCase() === 'pnpm') return 'pnpm.cmd';
  if (program.toLowerCase() === 'yarn') return 'yarn.cmd';
  if (program.toLowerCase() === 'bun') return 'bun.exe';
  if (program.toLowerCase() === 'corepack') return 'corepack.cmd';
  return program;
}

interface SpawnInvocation {
  executable: string;
  args: string[];
  options?: { windowsVerbatimArguments?: boolean };
}

/**
 * Windows cannot reliably CreateProcess() a .cmd/.bat shim with shell:false
 * (Node 26 reports `spawn EINVAL`). Run the shim through the real cmd.exe
 * while keeping shell:false for the outer process. Arguments are escaped
 * before they are assembled into the /c command line.
 */
function resolveSpawnInvocation(spec: CommandSpec): SpawnInvocation {
  const executable = resolveExecutable(spec.program);
  if (platform() !== 'win32' || !/\.(?:cmd|bat)$/iu.test(executable)) {
    return { executable, args: spec.args };
  }

  const command = [quoteWindowsProgram(executable), ...spec.args.map((arg) => quoteWindowsCmdArg(arg, true))].join(' ');
  return {
    executable: process.env.ComSpec || process.env.COMSPEC || 'cmd.exe',
    args: ['/d', '/s', '/c', `"${command}"`],
    options: { windowsVerbatimArguments: true },
  };
}

function buildEnvironment(...sources: Array<Record<string, string> | undefined>): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = { ...process.env };
  for (const source of sources) {
    if (!source) continue;
    Object.assign(environment, source);
  }
  return Object.fromEntries(
    Object.entries(environment).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
}

function commandStartError(spec: CommandSpec, cwd: string, executable: string, error: unknown): UserFacingError {
  const errno = error && typeof error === 'object' && 'code' in error
    ? String((error as { code?: unknown }).code || '')
    : '';
  const detail = error instanceof Error ? error.message : String(error);
  const manager = spec.program.replace(/\.(?:cmd|bat)$/iu, '').toLowerCase();
  const hint = platform() === 'win32' && ['npm', 'npx', 'pnpm', 'yarn', 'bun', 'corepack'].includes(manager)
    ? `请确认已安装并加入 PATH；如果使用 Corepack/Yarn，请先执行“corepack enable”，然后重启本工具。`
    : '请确认命令可执行且项目目录存在。';
  return new UserFacingError(
    'command-start-failed',
    `无法启动命令：${formatCommand(spec)}\n工作目录：${cwd}\n${detail}${errno ? `（错误码：${errno}）` : ''}\n${hint}`,
    { command: formatCommand(spec), cwd, executable, errno },
  );
}

function quoteWindowsProgram(program: string): string {
  if (!/[\s"]/u.test(program)) return program;
  return `"${program.replace(/"/gu, '\\"')}"`;
}

/** Adapted from npm's cmd escaping rules; double escaping is required by .cmd/.bat files. */
export function quoteWindowsCmdArg(input: string, doubleEscape = false): string {
  if (!input.length) return '""';

  let result: string;
  if (!/[ \t\n\v"]/u.test(input)) {
    result = input;
  } else {
    result = '"';
    for (let index = 0; index <= input.length; index += 1) {
      let slashCount = 0;
      while (input[index] === '\\') {
        index += 1;
        slashCount += 1;
      }
      if (index === input.length) {
        result += '\\'.repeat(slashCount * 2);
        break;
      }
      if (input[index] === '"') {
        result += '\\'.repeat(slashCount * 2 + 1);
        result += input[index];
      } else {
        result += '\\'.repeat(slashCount);
        result += input[index];
      }
    }
    result += '"';
  }

  result = result.replace(/[ !%^&()<>|"]/gu, '^$&');
  if (doubleEscape) result = result.replace(/[ !%^&()<>|"]/gu, '^$&');
  return result;
}

export function quoteForLog(value: string): string {
  return /[\s"']/u.test(value) ? JSON.stringify(value) : value;
}

export function formatCommand(spec: CommandSpec): string {
  return [spec.program, ...spec.args].map(quoteForLog).join(' ');
}
