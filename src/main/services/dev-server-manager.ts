import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from 'node:child_process';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { resolveSpawnInvocation, terminateProcessTree } from './command-runner';
import { UserFacingError } from '../../shared/errors';

export type DevServerStatus = 'starting' | 'running' | 'stopping' | 'stopped' | 'failed';

export interface StartDevServerRequest {
  /** 运行目录（绝对路径）。 */
  directory: string;
  program: string;
  args?: string[];
  /** 明文环境变量；仅在启动子进程时注入，不落盘不回传渲染层。 */
  env?: Record<string, string>;
  label?: string;
  projectId?: string;
  presetId?: string;
}

export interface DevServerInstance {
  id: string;
  projectId?: string;
  presetId?: string;
  label: string;
  directory: string;
  program: string;
  args: string[];
  status: DevServerStatus;
  pid?: number;
  /** 从输出中自动识别的监听地址与端口。 */
  detectedUrl?: string;
  detectedPort?: number;
  startedAt: string;
  stoppedAt?: string;
  exitCode?: number | null;
  error?: string;
}

export interface DevServerLogEvent {
  instanceId: string;
  lines: string[];
}

export interface DevServerManagerDeps {
  spawnFn?: typeof spawn;
  /** 进程树终止实现；缺省复用 CommandRunner 的 terminateProcessTree（taskkill /T /F）。 */
  terminateFn?: (child: ChildProcessWithoutNullStreams, diagnostics: string[]) => Promise<unknown>;
}

const LOG_MAX_BYTES = 200_000;
const LOG_MAX_LINES = 2000;

/** 同一目录或父子目录（monorepo 兼容）；Windows 下大小写不敏感，且排除兄弟前缀误判。 */
export function isSameOrNestedDirectory(a: string, b: string, platform: NodeJS.Platform = process.platform): boolean {
  const resolvePath = platform === 'win32' ? path.win32.resolve : path.posix.resolve;
  const normalize = (value: string): string => {
    const trimmed = value.trim();
    if (!trimmed) return '';
    const resolved = resolvePath(trimmed);
    return platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  const left = normalize(a);
  const right = normalize(b);
  if (!left || !right) return false;
  if (left === right) return true;
  const separator = platform === 'win32' ? '\\' : '/';
  return right.startsWith(`${left}${separator}`) || left.startsWith(`${right}${separator}`);
}

/**
 * 托管 Dev Server：与发布资源锁完全解耦（同项目可并行托管多个预设），
 * 日志环形缓冲（200KB/2000 行），自动从输出识别监听 URL 与端口。
 */
export class DevServerManager {
  private readonly instances = new Map<string, DevServerInstance>();
  private readonly children = new Map<string, ChildProcess>();
  private readonly requests = new Map<string, StartDevServerRequest>();
  private readonly logs = new Map<string, { lines: string[]; bytes: number }>();
  private readonly updateListeners = new Set<(instance: DevServerInstance) => void>();
  private readonly logListeners = new Set<(event: DevServerLogEvent) => void>();
  private readonly spawnFn: typeof spawn;
  private readonly terminateFn: (child: ChildProcessWithoutNullStreams, diagnostics: string[]) => Promise<unknown>;

  constructor(deps: DevServerManagerDeps = {}) {
    this.spawnFn = deps.spawnFn ?? spawn;
    this.terminateFn = deps.terminateFn ?? terminateProcessTree;
  }

  async start(request: StartDevServerRequest): Promise<DevServerInstance> {
    const directory = request.directory.trim();
    if (!directory) throw new UserFacingError('dev-server-invalid', '启动目录不能为空');
    const program = request.program.trim();
    if (!program) throw new UserFacingError('dev-server-invalid', '启动命令不能为空');
    const args = [...(request.args ?? [])];
    const id = randomUUID().slice(0, 8);
    const instance: DevServerInstance = {
      id,
      projectId: request.projectId,
      presetId: request.presetId,
      label: request.label?.trim() || program,
      directory,
      program,
      args,
      status: 'starting',
      startedAt: new Date().toISOString(),
    };
    this.instances.set(id, instance);
    this.requests.set(id, { ...request, directory, program, args });
    await this.launch(id, request);
    return { ...this.instances.get(id)! };
  }

  async stop(id: string): Promise<void> {
    const instance = this.instances.get(id);
    if (!instance) throw new UserFacingError('dev-server-not-found', `托管服务不存在：${id}`);
    if (instance.status !== 'running' && instance.status !== 'starting') return;
    instance.status = 'stopping';
    this.emitUpdate(instance);
    const child = this.children.get(id);
    if (child) {
      const diagnostics: string[] = [];
      await this.terminateFn(child as ChildProcessWithoutNullStreams, diagnostics);
      if (diagnostics.length && instance.error === undefined) {
        instance.error = diagnostics.join('；');
      }
    }
    instance.status = 'stopped';
    instance.stoppedAt = new Date().toISOString();
    this.emitUpdate(instance);
  }

  async restart(id: string): Promise<DevServerInstance> {
    const request = this.requests.get(id);
    if (!request) throw new UserFacingError('dev-server-not-found', `托管服务不存在：${id}`);
    await this.stop(id);
    // 复用同一实例 id：UI 引用保持稳定；重置运行态字段并清空上一轮日志。
    const instance = this.instances.get(id)!;
    instance.status = 'starting';
    instance.startedAt = new Date().toISOString();
    instance.stoppedAt = undefined;
    instance.exitCode = undefined;
    instance.error = undefined;
    instance.detectedUrl = undefined;
    instance.detectedPort = undefined;
    this.logs.delete(id);
    this.emitUpdate(instance);
    await this.launch(id, request);
    return { ...this.instances.get(id)! };
  }

  /** 停止与目标目录相同或互为父子目录的全部托管服务，并等待进程树退出。 */
  async stopForDirectory(directory: string): Promise<void> {
    const targets = this.list().filter((item) => item.status === 'running' || item.status === 'starting')
      .filter((item) => isSameOrNestedDirectory(item.directory, directory));
    for (const target of targets) {
      await this.stop(target.id);
    }
  }

  async stopAll(): Promise<void> {
    const targets = this.list().filter((item) => item.status === 'running' || item.status === 'starting');
    for (const target of targets) {
      await this.stop(target.id);
    }
  }

  list(): DevServerInstance[] {
    return [...this.instances.values()].map((instance) => ({ ...instance }));
  }

  /** 原始（已剥离 ANSI）日志行，上限 2000 行 / 200KB（保留最新）。 */
  getLogs(id: string): string[] | undefined {
    return this.logs.get(id)?.lines.map((line) => line);
  }

  findConflictsForDirectory(directory: string): DevServerInstance[] {
    return this.list().filter((item) => (item.status === 'running' || item.status === 'starting')
      && isSameOrNestedDirectory(item.directory, directory));
  }

  hasRunningForDirectory(directory: string): boolean {
    return this.findConflictsForDirectory(directory).length > 0;
  }

  onUpdate(listener: (instance: DevServerInstance) => void): () => void {
    this.updateListeners.add(listener);
    return () => this.updateListeners.delete(listener);
  }

  onLog(listener: (event: DevServerLogEvent) => void): () => void {
    this.logListeners.add(listener);
    return () => this.logListeners.delete(listener);
  }

  /** 统一的子进程拉起与事件接线：start 新建实例、restart 复用实例 id。 */
  private async launch(id: string, request: StartDevServerRequest): Promise<void> {
    const instance = this.instances.get(id)!;
    const invocation = resolveSpawnInvocation({ program: request.program, args: request.args ?? [] });
    const environment: NodeJS.ProcessEnv = { ...process.env, ...request.env };
    let child: ChildProcess;
    try {
      child = this.spawnFn(invocation.executable, invocation.args, {
        cwd: request.directory,
        env: Object.fromEntries(Object.entries(environment).filter((entry): entry is [string, string] => entry[1] !== undefined)),
        shell: false,
        windowsHide: true,
        ...invocation.options,
      });
    } catch (error) {
      instance.status = 'failed';
      instance.error = error instanceof Error ? error.message : String(error);
      instance.stoppedAt = new Date().toISOString();
      this.emitUpdate(instance);
      throw error;
    }
    this.children.set(id, child);
    instance.pid = child.pid ?? undefined;
    instance.status = 'running';
    this.emitUpdate(instance);

    child.stdout?.on('data', (data: Buffer | string) => this.appendOutput(id, typeof data === 'string' ? data : data.toString()));
    child.stderr?.on('data', (data: Buffer | string) => this.appendOutput(id, typeof data === 'string' ? data : data.toString()));
    child.once('error', (error) => {
      const current = this.instances.get(id);
      if (!current || current.status === 'stopping' || current.status === 'stopped') return;
      current.status = 'failed';
      current.error = error instanceof Error ? error.message : String(error);
      current.stoppedAt = new Date().toISOString();
      this.emitUpdate(current);
    });
    child.once('close', (code) => {
      const current = this.instances.get(id);
      if (!current || current.status === 'stopping' || current.status === 'stopped' || current.status === 'failed') return;
      current.status = 'stopped';
      current.exitCode = code ?? null;
      current.stoppedAt = new Date().toISOString();
      this.emitUpdate(current);
    });
  }

  private appendOutput(id: string, text: string): void {
    const buffer = this.logs.get(id) ?? { lines: [], bytes: 0 };
    this.logs.set(id, buffer);
    const stripped = stripAnsi(text);
    const emitted: string[] = [];
    for (const chunk of stripped.split(/\r?\n|\r/)) {
      if (chunk.length === 0) continue;
      buffer.lines.push(chunk);
      buffer.bytes += Buffer.byteLength(chunk, 'utf8') + 1;
      emitted.push(chunk);
    }
    while (buffer.bytes > LOG_MAX_BYTES && buffer.lines.length > 0) {
      const dropped = buffer.lines.shift()!;
      buffer.bytes -= Buffer.byteLength(dropped, 'utf8') + 1;
    }
    while (buffer.lines.length > LOG_MAX_LINES) {
      const dropped = buffer.lines.shift()!;
      buffer.bytes -= Buffer.byteLength(dropped, 'utf8') + 1;
    }
    if (buffer.lines.length > LOG_MAX_LINES) buffer.lines.splice(0, buffer.lines.length - LOG_MAX_LINES);
    if (emitted.length) this.emitLog({ instanceId: id, lines: emitted });
    this.detectEndpoint(id);
  }

  private detectEndpoint(id: string): void {
    const instance = this.instances.get(id);
    if (!instance || instance.detectedUrl) return;
    const candidate = [...this.logs.get(id)?.lines ?? []].reverse().join('\n');
    const match = /https?:\/\/[^\s"'`)\]]+/iu.exec(candidate);
    if (!match) return;
    const url = match[0]!;
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return;
    }
    instance.detectedUrl = url;
    const port = parsed.port ? Number(parsed.port) : undefined;
    if (port && Number.isInteger(port)) instance.detectedPort = port;
    this.emitUpdate({ ...instance });
  }

  private emitUpdate(instance: DevServerInstance): void {
    for (const listener of this.updateListeners) {
      try {
        listener({ ...instance });
      } catch { /* 监听器异常不影响管理器 */ }
    }
  }

  private emitLog(event: DevServerLogEvent): void {
    for (const listener of this.logListeners) {
      try {
        listener(event);
      } catch { /* 监听器异常不影响管理器 */ }
    }
  }
}

/** 剥离 ANSI 转义序列（CSI 与简单两类）。 */
export function stripAnsi(value: string): string {
  return value.replace(/\x1b(?:[@-Z\\-_]|\[[0-9;?]*[ -/]*[@-~])/gu, '');
}
