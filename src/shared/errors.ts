/** 损坏配置在覆盖前必须由用户显式确认；IPC 只传 message 字符串，用固定前缀让渲染层识别该错误。 */
export const CONFIG_CORRUPT_ERROR_PREFIX = '[config-corrupt] ';

export class UserFacingError extends Error {
  readonly code: string;
  readonly details?: Record<string, unknown>;

  constructor(code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'UserFacingError';
    this.code = code;
    this.details = details;
  }
}

export interface GitCommandErrorOptions {
  command: string;
  cwd: string;
  exitCode: number;
  stdout?: string;
  stderr?: string;
  termination?: 'cancelled' | 'timedOut';
  terminationFailure?: 'taskkillFailed' | 'taskkillTimedOut';
  diagnostics?: string[];
}

/**
 * Raised when Git itself reports a failed operation. Probe callers may
 * explicitly allow a small set of documented non-zero exit codes, but every
 * other command failure reaches this typed boundary with bounded diagnostics.
 */
export class GitCommandError extends UserFacingError {
  readonly command: string;
  readonly cwd: string;
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly termination?: GitCommandErrorOptions['termination'];
  readonly terminationFailure?: GitCommandErrorOptions['terminationFailure'];
  readonly diagnostics?: string[];

  constructor(options: GitCommandErrorOptions) {
    const stdout = boundDiagnostic(options.stdout);
    const stderr = boundDiagnostic(options.stderr);
    const diagnostics = options.diagnostics?.map(boundDiagnostic).filter(Boolean);
    const detail = [stderr, stdout, ...(diagnostics || [])].filter(Boolean).join('\n');
    const termination = options.termination ? `；${options.termination === 'timedOut' ? '命令超时' : '命令已取消'}` : '';
    super(
      'git-command-failed',
      `Git 命令执行失败：${options.command}\n工作目录：${options.cwd}\n退出码：${options.exitCode}${termination}${detail ? `\n${detail}` : ''}`,
      {
        command: options.command,
        cwd: options.cwd,
        exitCode: options.exitCode,
        stdout,
        stderr,
        termination: options.termination,
        terminationFailure: options.terminationFailure,
        diagnostics,
      },
    );
    this.name = 'GitCommandError';
    this.command = options.command;
    this.cwd = options.cwd;
    this.exitCode = options.exitCode;
    this.stdout = stdout;
    this.stderr = stderr;
    this.termination = options.termination;
    this.terminationFailure = options.terminationFailure;
    this.diagnostics = diagnostics?.length ? diagnostics : undefined;
  }
}

function boundDiagnostic(value: string | undefined): string {
  if (!value) return '';
  const maxBytes = 262144;
  const buffer = Buffer.from(value);
  return buffer.length > maxBytes ? buffer.subarray(buffer.length - maxBytes).toString() : value;
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}
