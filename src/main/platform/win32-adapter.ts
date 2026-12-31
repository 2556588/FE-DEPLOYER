import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, promises as fs } from 'node:fs';
import path from 'node:path';
import { UserFacingError } from '../../shared/errors';
import type { LauncherId } from '../../shared/module-types';
import type { LauncherInfo, ListeningPortInfo, PlatformAdapter, TerminalCommandSpec } from './platform-adapter';

export type { LauncherInfo, ListeningPortInfo, PlatformAdapter, TerminalCommandSpec };

export type PreferredTerminal = 'windowsTerminal' | 'powershell';

/** 全部可选、可在测试中注入的运行时依赖；缺省时使用真实系统实现。 */
export interface Win32AdapterDeps {
  spawnFn?: typeof spawn;
  /** 目录存在性探测（openCommandInTerminal 用）。 */
  cwdExists?: (cwd: string) => Promise<boolean>;
  /** 通用文件存在性探测（启动器候选、wt.exe 探测用）。 */
  pathExists?: (candidate: string) => Promise<boolean>;
  /** 启动器候选路径覆盖（键缺省时使用默认候选清单）。 */
  launcherPaths?: Partial<Record<LauncherId, string[]>>;
  netstatPath?: string;
  taskkillPath?: string;
  /** 外链打开实现覆盖；缺省时动态加载 electron `shell.openExternal`。 */
  openExternalFn?: (url: string) => Promise<void>;
  /** Windows Terminal 可执行路径；`null` 强制跳过 wt 回退 PowerShell，缺省自动探测。 */
  wtPath?: string | null;
  powershellPath?: string;
}

const NETSTAT_TIMEOUT_MS = 10_000;
const TASKKILL_TIMEOUT_MS = 5_000;

/** 只保留 TCP LISTENING 行；同一地址/端口/PID 去重。 */
const NETSTAT_LISTENING_PATTERN = /^\s*TCP\s+(.+):(\d+)\s+\S+\s+LISTENING\s+(\d+)\s*$/iu;

export function parseNetstatOutput(output: string): ListeningPortInfo[] {
  const seen = new Set<string>();
  const results: ListeningPortInfo[] = [];
  for (const line of output.split(/\r?\n/)) {
    const match = NETSTAT_LISTENING_PATTERN.exec(line);
    if (!match) continue;
    const address = match[1] ?? '';
    const port = Number(match[2]);
    const pid = Number(match[3]);
    if (!address || !Number.isInteger(port) || !Number.isInteger(pid) || pid <= 0) continue;
    const key = `${address}|${port}|${pid}`;
    if (seen.has(key)) continue;
    seen.add(key);
    results.push({ address, port, pid });
  }
  return results;
}

/** 单行 CSV 字段拆分：支持引号内逗号与双写引号。 */
function splitCsvLine(line: string): string[] {
  const fields: string[] = [];
  let current = '';
  let inQuotes = false;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index] ?? '';
    if (inQuotes) {
      if (char === '"') {
        if (line[index + 1] === '"') {
          current += '"';
          index += 1;
        } else {
          inQuotes = false;
        }
      } else {
        current += char;
      }
    } else if (char === '"') {
      inQuotes = true;
    } else if (char === ',') {
      fields.push(current);
      current = '';
    } else {
      current += char;
    }
  }
  fields.push(current);
  return fields;
}

export function parseTasklistCsv(output: string): Array<{ imageName: string; pid: number }> {
  const results: Array<{ imageName: string; pid: number }> = [];
  for (const line of output.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('"')) continue;
    const fields = splitCsvLine(trimmed);
    const imageName = fields[0] ?? '';
    const pid = Number(fields[1]);
    if (imageName && Number.isInteger(pid) && pid >= 0) {
      results.push({ imageName, pid });
    }
  }
  return results;
}

export function isSafeExternalUrl(value: string): boolean {
  if (!value || value.length > 4096) return false;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  return parsed.protocol === 'http:' || parsed.protocol === 'https:';
}

/** PowerShell 单引号字面量转义：成对单引号表示一个字面单引号。 */
export function quotePowerShellSingleQuoted(value: string): string {
  return `'${value.replace(/'/gu, "''")}'`;
}

function defaultPathExists(candidate: string): Promise<boolean> {
  return Promise.resolve(existsSync(candidate));
}

async function defaultCwdExists(cwd: string): Promise<boolean> {
  try {
    const stat = await fs.stat(cwd);
    return stat.isDirectory();
  } catch {
    return false;
  }
}

function systemPath(...segments: string[]): string {
  return path.join(process.env.SystemRoot || 'C:\\Windows', ...segments);
}

function defaultLauncherCandidates(launcherId: LauncherId): string[] {
  const localAppData = process.env.LOCALAPPDATA;
  switch (launcherId) {
    case 'vscode':
      return localAppData ? [path.join(localAppData, 'Programs', 'Microsoft VS Code', 'Code.exe')] : [];
    case 'cursor':
      return localAppData ? [path.join(localAppData, 'Programs', 'cursor', 'Cursor.exe')] : [];
    // WebStorm 安装位置不定（Toolbox/独立安装/自定义），默认依赖用户在设置中提供路径。
    case 'webstorm':
      return [];
    case 'windowsTerminal':
      return localAppData ? [path.join(localAppData, 'Microsoft', 'WindowsApps', 'wt.exe')] : [];
    case 'powershell':
      return [systemPath('System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')];
    case 'explorer':
      return [systemPath('explorer.exe')];
  }
}

const DEFAULT_WT_CANDIDATES = defaultLauncherCandidates('windowsTerminal');

export class Win32Adapter implements PlatformAdapter {
  constructor(private readonly deps: Win32AdapterDeps = {}) {}

  private get spawnFn(): typeof spawn {
    return this.deps.spawnFn ?? spawn;
  }

  private get pathExists(): (candidate: string) => Promise<boolean> {
    return this.deps.pathExists ?? defaultPathExists;
  }

  private startDetached(executable: string, args: string[], options: Record<string, unknown>): void {
    const child: ChildProcess = this.spawnFn(executable, args, options as never);
    // detached + stdio ignore 下的异步 ENOENT 不能没有监听器（否则成为未捕获异常）。
    child.once?.('error', () => undefined);
  }

  async listListeningPorts(): Promise<ListeningPortInfo[]> {
    const executable = this.deps.netstatPath ?? systemPath('System32', 'netstat.exe');
    return new Promise<ListeningPortInfo[]>((resolve) => {
      let stdout = '';
      let settled = false;
      const child: ChildProcess = this.spawnFn(executable, ['-ano', '-p', 'TCP'], {
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const finish = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(parseNetstatOutput(stdout));
      };
      const timer = setTimeout(() => {
        try { child.kill(); } catch { /* already exited */ }
        finish();
      }, NETSTAT_TIMEOUT_MS);
      child.stdout?.on('data', (data: Buffer | string) => { stdout += data.toString(); });
      child.once('error', () => finish());
      child.once('close', () => finish());
    });
  }

  async killProcessTree(pid: number): Promise<{ ok: boolean; message?: string }> {
    const executable = this.deps.taskkillPath
      ?? process.env.FE_DEPLOYER_TASKKILL_PATH
      ?? systemPath('System32', 'taskkill.exe');
    return new Promise((resolve) => {
      let stderr = '';
      let settled = false;
      const child: ChildProcess = this.spawnFn(executable, ['/PID', String(pid), '/T', '/F'], {
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const finish = (ok: boolean, message?: string): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(message ? { ok, message } : { ok });
      };
      const timer = setTimeout(() => {
        try { child.kill(); } catch { /* already exited */ }
        finish(false, `taskkill 超时（${TASKKILL_TIMEOUT_MS}ms）`);
      }, TASKKILL_TIMEOUT_MS);
      child.stderr?.on('data', (data: Buffer | string) => { stderr += data.toString(); });
      child.once('error', (error) => finish(false, `taskkill 调用失败：${error instanceof Error ? error.message : String(error)}`));
      child.once('close', (code) => {
        if (code === 0) finish(true);
        else finish(false, `taskkill 退出码 ${code ?? 'unknown'}${stderr.trim() ? `；${stderr.trim()}` : ''}`);
      });
    });
  }

  async detectLaunchers(): Promise<LauncherInfo[]> {
    const launcherIds: LauncherId[] = ['vscode', 'cursor', 'webstorm', 'windowsTerminal', 'powershell', 'explorer'];
    const results: LauncherInfo[] = [];
    for (const id of launcherIds) {
      const candidates = this.deps.launcherPaths?.[id] ?? defaultLauncherCandidates(id);
      let found: string | undefined;
      for (const candidate of candidates) {
        if (await this.pathExists(candidate)) {
          found = candidate;
          break;
        }
      }
      results.push(found ? { id, available: true, path: found } : { id, available: false });
    }
    return results;
  }

  async openInLauncher(launcherId: LauncherId, targetPath: string, customPath?: string): Promise<void> {
    let executable = customPath?.trim() || undefined;
    if (!executable) {
      const candidates = this.deps.launcherPaths?.[launcherId] ?? defaultLauncherCandidates(launcherId);
      for (const candidate of candidates) {
        if (await this.pathExists(candidate)) {
          executable = candidate;
          break;
        }
      }
    }
    if (!executable) {
      throw new UserFacingError('launcher-not-found', `未找到可用的启动器：${launcherId}；可在设置中自定义其可执行路径`);
    }
    try {
      if (launcherId === 'windowsTerminal') {
        this.startDetached(executable, ['-d', targetPath], { shell: false, windowsHide: false, detached: true, stdio: 'ignore' });
        return;
      }
      if (launcherId === 'powershell') {
        this.startDetached(executable, ['-NoExit', '-Command', `Set-Location -LiteralPath ${quotePowerShellSingleQuoted(targetPath)}`], {
          shell: false,
          windowsHide: false,
          detached: true,
          stdio: 'ignore',
        });
        return;
      }
      this.startDetached(executable, [targetPath], { shell: false, detached: true, stdio: 'ignore' });
    } catch (error) {
      throw new UserFacingError('launcher-start-failed', `启动 ${launcherId} 失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async openCommandInTerminal(cwd: string, spec: TerminalCommandSpec, preferredTerminal: PreferredTerminal = 'windowsTerminal'): Promise<void> {
    const cwdExists = this.deps.cwdExists ?? defaultCwdExists;
    if (!await cwdExists(cwd)) {
      throw new UserFacingError('cwd-not-found', `目录不存在，无法在终端中打开：${cwd}`);
    }
    const useWindowsTerminal = preferredTerminal === 'windowsTerminal' && this.deps.wtPath !== null;
    if (useWindowsTerminal) {
      const wtPath = this.deps.wtPath ?? (await this.firstExisting(DEFAULT_WT_CANDIDATES));
      if (wtPath) {
        // cmd /k 让命令结束后终端窗口保留，便于查看输出（用户显式确认后才调用）。
        this.startDetached(wtPath, ['-d', cwd, 'cmd', '/k', spec.program, ...spec.args], {
          shell: false,
          windowsHide: false,
          detached: true,
          stdio: 'ignore',
        });
        return;
      }
    }
    const powershellPath = this.deps.powershellPath ?? systemPath('System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const argumentsText = spec.args.map((arg) => ` ${quotePowerShellSingleQuoted(arg)}`).join('');
    const command = `Set-Location -LiteralPath ${quotePowerShellSingleQuoted(cwd)}; & ${quotePowerShellSingleQuoted(spec.program)}${argumentsText}`;
    this.startDetached(powershellPath, ['-NoExit', '-Command', command], {
      shell: false,
      windowsHide: false,
      detached: true,
      stdio: 'ignore',
    });
  }

  async openExternalUrl(url: string): Promise<void> {
    if (!isSafeExternalUrl(url)) {
      throw new UserFacingError('unsafe-url', `出于安全考虑只允许通过 http/https 打开链接：${url}`);
    }
    if (this.deps.openExternalFn) {
      await this.deps.openExternalFn(url);
      return;
    }
    const { shell } = await import('electron');
    await shell.openExternal(url);
  }

  private async firstExisting(candidates: string[]): Promise<string | undefined> {
    for (const candidate of candidates) {
      if (await this.pathExists(candidate)) return candidate;
    }
    return undefined;
  }
}

/** 独立入口：与 `Win32Adapter.openCommandInTerminal` 行为一致，便于直接复用与测试。 */
export async function openCommandInTerminal(
  cwd: string,
  spec: TerminalCommandSpec,
  preferredTerminal?: PreferredTerminal,
  deps: Win32AdapterDeps = {},
): Promise<void> {
  return new Win32Adapter(deps).openCommandInTerminal(cwd, spec, preferredTerminal);
}
