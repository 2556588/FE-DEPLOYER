import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { platform } from 'node:os';
import type { CommandSpec } from '../../shared/config-types';
import { UserFacingError } from '../../shared/errors';

export interface CommandRunOptions {
  cwd: string;
  env?: Record<string, string>;
  timeoutMs?: number;
  maxOutputBytes?: number;
  signal?: AbortSignal;
  onOutput?: (chunk: string, stream: 'stdout' | 'stderr') => void;
}

export interface CommandResult {
  code: number;
  signal?: NodeJS.Signals;
  stdout: string;
  stderr: string;
  termination?: 'cancelled' | 'timedOut';
  diagnostics?: string[];
}

const DEFAULT_MAX_OUTPUT_BYTES = 262144;
const TREE_TERMINATION_TIMEOUT_MS = 3000;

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

    const maxOutputBytes = normalizeMaxOutputBytes(options.maxOutputBytes);
    let stdout: Buffer<ArrayBufferLike> = Buffer.alloc(0);
    let stderr: Buffer<ArrayBufferLike> = Buffer.alloc(0);
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    let terminationReason: CommandResult['termination'];
    const diagnostics: string[] = [];
    let termination: Promise<void> | undefined;

    const requestTermination = (): Promise<void> => {
      if (!termination) {
        termination = terminateProcessTree(child, diagnostics);
      }
      return termination;
    };
    const abort = (): void => {
      if (settled) return;
      terminationReason = 'cancelled';
      void requestTermination();
    };
    options.signal?.addEventListener('abort', abort, { once: true });
    if (options.timeoutMs && options.timeoutMs > 0) {
      timer = setTimeout(() => {
        if (settled) return;
        terminationReason = 'timedOut';
        void requestTermination();
      }, options.timeoutMs);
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
        stdout = retainNewestBytes(stdout, data, maxOutputBytes);
        options.onOutput?.(text, 'stdout');
      });
      child.stderr.on('data', (data: Buffer | string) => {
        const text = data.toString();
        stderr = retainNewestBytes(stderr, data, maxOutputBytes);
        options.onOutput?.(text, 'stderr');
      });
      child.once('error', (error) => finish(() => reject(commandStartError(spec, options.cwd, invocation.executable, error))));
      child.once('close', (code, signal) => {
        void (async () => {
          await termination;
          finish(() => resolve({
            code: terminationReason && code === 0 ? 1 : (code ?? (signal ? 1 : 0)),
            signal: signal ?? undefined,
            stdout: stdout.toString(),
            stderr: stderr.toString(),
            termination: terminationReason,
            diagnostics: diagnostics.length ? diagnostics : undefined,
          }));
        })();
      });
    });
  }

  cancelAll(): void {
    for (const child of this.active) void terminateProcessTree(child, []);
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
async function terminateProcessTree(child: ChildProcessWithoutNullStreams, diagnostics: string[]): Promise<void> {
  if (platform() === 'win32' && child.pid) {
    try {
      const taskkill = process.env.FE_DEPLOYER_TASKKILL_PATH
        || `${process.env.SystemRoot || 'C:\\Windows'}\\System32\\taskkill.exe`;
      const killer = spawn(taskkill, ['/PID', String(child.pid), '/T', '/F'], {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      const result = await waitForTaskkill(killer);
      if (result.code !== 0) {
        diagnostics.push(`taskkill 退出码：${result.code ?? 'unknown'}${result.stderr ? `；${result.stderr.trim()}` : ''}`);
      }
    } catch (error) {
      diagnostics.push(`taskkill 调用失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }
  try { child.kill('SIGTERM'); } catch (error) {
    diagnostics.push(`终止直接子进程失败：${error instanceof Error ? error.message : String(error)}`);
  }
  // A killed Windows wrapper may leave its stdio handles open briefly while a
  // descendant exits. Closing our copies makes the CommandRunner close event
  // observable within the cancellation budget without retaining unbounded data.
  child.stdout.destroy();
  child.stderr.destroy();
}

async function waitForTaskkill(killer: ChildProcess): Promise<{ code: number | null; stderr: string }> {
  return new Promise((resolve) => {
    let settled = false;
    let stderr = '';
    const finish = (result: { code: number | null; stderr: string }): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      try { killer.kill(); } catch { /* already exited */ }
      finish({ code: null, stderr });
    }, TREE_TERMINATION_TIMEOUT_MS);
    killer.stdout?.resume();
    killer.stderr?.on('data', (data: Buffer | string) => {
      stderr = (stderr + data.toString()).slice(-4096);
    });
    killer.once('error', (error) => finish({ code: null, stderr: `${error.message}` }));
    killer.once('close', (code) => finish({ code, stderr }));
  });
}

function normalizeMaxOutputBytes(value: number | undefined): number {
  if (value === undefined) return DEFAULT_MAX_OUTPUT_BYTES;
  return Math.max(0, Math.floor(value));
}

function retainNewestBytes(existing: Buffer<ArrayBufferLike>, data: Buffer | string, maxBytes: number): Buffer<ArrayBufferLike> {
  if (maxBytes === 0) return Buffer.alloc(0);
  const chunk = Buffer.isBuffer(data) ? data : Buffer.from(data);
  const combined = Buffer.concat([existing, chunk]);
  return combined.length > maxBytes ? combined.subarray(combined.length - maxBytes) : combined;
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
