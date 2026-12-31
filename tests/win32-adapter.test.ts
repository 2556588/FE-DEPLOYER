import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import {
  Win32Adapter,
  isSafeExternalUrl,
  openCommandInTerminal,
  parseNetstatOutput,
  parseTasklistCsv,
} from '../src/main/platform/win32-adapter';

const FAKE_WT = 'C:\\FakeTools\\wt.exe';
const FAKE_PS = 'C:\\FakePS\\powershell.exe';

interface RecordedSpawnCall {
  executable: string;
  args: string[];
  options: Record<string, unknown>;
}

interface FakeChild extends EventEmitter {
  stdout: EventEmitter;
  stderr: EventEmitter;
  pid: number;
}

/** 记录 spawn 调用、可手动派发事件的假 child（不真正启动进程）。 */
function makeSpawnRecorder() {
  const calls: RecordedSpawnCall[] = [];
  const children: FakeChild[] = [];
  const spawnFn = ((executable: string, args: readonly string[], options: Record<string, unknown>) => {
    const child = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
      pid: 4321,
    }) as FakeChild;
    calls.push({ executable, args: [...args], options: { ...options } });
    children.push(child);
    return child as unknown as ChildProcess;
  }) as unknown as typeof import('node:child_process').spawn;
  return { calls, children, spawnFn };
}

const TERMINAL_DEFAULT_DEPS = {
  cwdExists: async () => true,
  pathExists: async () => false,
  wtPath: FAKE_WT as string | null,
  powershellPath: FAKE_PS,
};

describe('parseNetstatOutput', () => {
  it('keeps only LISTENING tcp rows, dedupes identical rows and ignores other states', () => {
    const output = [
      '',
      '活动连接',
      '',
      '  Proto  Local Address          Foreign Address        State           PID',
      '  TCP    0.0.0.0:135            0.0.0.0:0              LISTENING       1234',
      '  TCP    127.0.0.1:5173         127.0.0.1:52301        ESTABLISHED     999',
      '  TCP    [::]:5173              [::]:0                 LISTENING       1234',
      '  TCP    192.168.1.5:3000       192.168.1.5:51000      TIME_WAIT       0',
      '  TCP    0.0.0.0:5173           0.0.0.0:0              LISTENING       1234',
      '  TCP    0.0.0.0:5173           0.0.0.0:0              LISTENING       1234',
      '  UDP    0.0.0.0:5353           *:*                                    5678',
      '',
    ].join('\r\n');
    expect(parseNetstatOutput(output)).toEqual([
      { address: '0.0.0.0', port: 135, pid: 1234 },
      { address: '[::]', port: 5173, pid: 1234 },
      { address: '0.0.0.0', port: 5173, pid: 1234 },
    ]);
  });

  it('returns an empty list for garbage or empty output', () => {
    expect(parseNetstatOutput('')).toEqual([]);
    expect(parseNetstatOutput('not netstat output at all')).toEqual([]);
  });
});

describe('parseTasklistCsv', () => {
  it('parses csv rows with commas inside quoted fields and ignores non-data lines', () => {
    const csv = [
      '"映像名称","PID 会话名","会话名","会话#","内存使用"',
      '"node.exe","12345","Console","1","25,600 K"',
      '"Code.exe","888","Console","1","300,000 K"',
      'INFO: 没有运行的任务匹配指定标准。',
    ].join('\r\n');
    expect(parseTasklistCsv(csv)).toEqual([
      { imageName: 'node.exe', pid: 12345 },
      { imageName: 'Code.exe', pid: 888 },
    ]);
  });
});

describe('isSafeExternalUrl', () => {
  it('allows only absolute http/https urls', () => {
    expect(isSafeExternalUrl('https://example.com/path')).toBe(true);
    expect(isSafeExternalUrl('http://localhost:5173/')).toBe(true);
    expect(isSafeExternalUrl('file:///C:/x')).toBe(false);
    expect(isSafeExternalUrl('javascript:alert(1)')).toBe(false);
    expect(isSafeExternalUrl('data:text/html,hi')).toBe(false);
    expect(isSafeExternalUrl('not a url')).toBe(false);
    expect(isSafeExternalUrl('')).toBe(false);
  });
});

describe('openCommandInTerminal', () => {
  const spec = { program: 'npm.cmd', args: ['run', 'dev'] };

  it('rejects when the cwd does not exist and never spawns', async () => {
    const { calls, spawnFn } = makeSpawnRecorder();
    await expect(
      openCommandInTerminal('D:\\missing', spec, 'windowsTerminal', { ...TERMINAL_DEFAULT_DEPS, cwdExists: async () => false, spawnFn }),
    ).rejects.toMatchObject({ code: 'cwd-not-found' });
    expect(calls).toHaveLength(0);
  });

  it('launches a visible windows terminal tab at the cwd with shell disabled', async () => {
    const { calls, spawnFn } = makeSpawnRecorder();
    await openCommandInTerminal('D:\\proj', spec, 'windowsTerminal', { ...TERMINAL_DEFAULT_DEPS, spawnFn });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.executable).toBe(FAKE_WT);
    expect(calls[0]?.args[0]).toBe('-d');
    expect(calls[0]?.args).toContain('D:\\proj');
    expect(calls[0]?.args).toContain('npm.cmd');
    expect(calls[0]?.args).toEqual(expect.arrayContaining(['run', 'dev']));
    expect(calls[0]?.options).toMatchObject({ shell: false, windowsHide: false, detached: true });
  });

  it('falls back to powershell with single-quote escaping when windows terminal is unavailable', async () => {
    const { calls, spawnFn } = makeSpawnRecorder();
    await openCommandInTerminal("D:\\it's dir", spec, 'windowsTerminal', { ...TERMINAL_DEFAULT_DEPS, wtPath: null, spawnFn });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.executable).toBe(FAKE_PS);
    expect(calls[0]?.args[0]).toBe('-NoExit');
    const command = String(calls[0]?.args.at(-1));
    expect(command).toContain("Set-Location -LiteralPath 'D:\\it''s dir'");
    expect(command).toContain("& 'npm.cmd' 'run' 'dev'");
    expect(calls[0]?.options).toMatchObject({ shell: false, windowsHide: false, detached: true });
  });

  it('respects the powershell preference without probing windows terminal', async () => {
    const { calls, spawnFn } = makeSpawnRecorder();
    await openCommandInTerminal('D:\\proj', { program: 'node.exe', args: ['script.js'] }, 'powershell', {
      ...TERMINAL_DEFAULT_DEPS,
      spawnFn,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.executable).toBe(FAKE_PS);
    const command = String(calls[0]?.args.at(-1));
    expect(command).toContain("Set-Location -LiteralPath 'D:\\proj'");
    expect(command).toContain("& 'node.exe' 'script.js'");
  });
});

describe('Win32Adapter process helpers', () => {
  it('listListeningPorts spawns netstat and returns parsed rows', async () => {
    const { calls, children, spawnFn } = makeSpawnRecorder();
    const adapter = new Win32Adapter({ spawnFn, netstatPath: 'C:\\FakeNetstat\\netstat.exe' });
    const pending = adapter.listListeningPorts();
    const child = children[0];
    expect(child).toBeDefined();
    child?.stdout.emit('data', Buffer.from('  TCP    0.0.0.0:8080          0.0.0.0:0              LISTENING       4321\r\n'));
    child?.emit('close', 0);
    await expect(pending).resolves.toEqual([{ address: '0.0.0.0', port: 8080, pid: 4321 }]);
    expect(calls[0]?.executable).toBe('C:\\FakeNetstat\\netstat.exe');
    expect(calls[0]?.args).toEqual(['-ano', '-p', 'TCP']);
    expect(calls[0]?.options).toMatchObject({ shell: false, windowsHide: true });
  });

  it('killProcessTree reports success on taskkill exit 0 and failure with stderr otherwise', async () => {
    const { calls, children, spawnFn } = makeSpawnRecorder();
    const adapter = new Win32Adapter({ spawnFn, taskkillPath: 'C:\\FakeTaskkill\\taskkill.exe' });
    const pending = adapter.killProcessTree(4321);
    children[0]?.emit('close', 0);
    await expect(pending).resolves.toEqual({ ok: true });
    expect(calls[0]?.args).toEqual(['/PID', '4321', '/T', '/F']);

    const second = makeSpawnRecorder();
    const adapter2 = new Win32Adapter({ spawnFn: second.spawnFn, taskkillPath: 'C:\\FakeTaskkill\\taskkill.exe' });
    const pending2 = adapter2.killProcessTree(4321);
    second.children[0]?.stderr.emit('data', Buffer.from('错误: 没有找到进程'));
    second.children[0]?.emit('close', 1);
    await expect(pending2).resolves.toMatchObject({ ok: false });
  });

  it('detectLaunchers probes candidates and reports availability for every launcher id', async () => {
    const adapter = new Win32Adapter({
      pathExists: async (candidate: string) => candidate === 'C:\\fake\\Code.exe',
      launcherPaths: {
        vscode: ['C:\\fake\\Code.exe'],
        cursor: ['C:\\fake\\Cursor.exe'],
        webstorm: [],
        windowsTerminal: ['C:\\fake\\wt.exe'],
        powershell: ['C:\\fake\\powershell.exe'],
        explorer: ['C:\\fake\\explorer.exe'],
      },
    });
    const launchers = await adapter.detectLaunchers();
    expect(launchers.map((item) => item.id)).toEqual(['vscode', 'cursor', 'webstorm', 'windowsTerminal', 'powershell', 'explorer']);
    const vscode = launchers.find((item) => item.id === 'vscode');
    expect(vscode).toMatchObject({ available: true, path: 'C:\\fake\\Code.exe' });
    expect(launchers.filter((item) => !item.available)).toHaveLength(5);
  });

  it('openInLauncher spawns a detached visible process with shell disabled', async () => {
    const { calls, spawnFn } = makeSpawnRecorder();
    const adapter = new Win32Adapter({ spawnFn, launcherPaths: { vscode: ['C:\\fake\\Code.exe'] }, pathExists: async () => true });
    await adapter.openInLauncher('vscode', 'D:\\proj');
    expect(calls[0]?.executable).toBe('C:\\fake\\Code.exe');
    expect(calls[0]?.args).toEqual(['D:\\proj']);
    expect(calls[0]?.options).toMatchObject({ shell: false, detached: true });
  });

  it('openInLauncher rejects unknown launchers without spawning', async () => {
    const { calls, spawnFn } = makeSpawnRecorder();
    const adapter = new Win32Adapter({ spawnFn, launcherPaths: { vscode: [] }, pathExists: async () => false });
    await expect(adapter.openInLauncher('vscode', 'D:\\proj')).rejects.toMatchObject({ code: 'launcher-not-found' });
    expect(calls).toHaveLength(0);
  });

  it('openExternalUrl only forwards http/https urls', async () => {
    const opened: string[] = [];
    const adapter = new Win32Adapter({ openExternalFn: async (url: string) => { opened.push(url); } });
    await expect(adapter.openExternalUrl('file:///C:/x')).rejects.toMatchObject({ code: 'unsafe-url' });
    expect(opened).toHaveLength(0);
    await adapter.openExternalUrl('https://example.com/');
    expect(opened).toEqual(['https://example.com/']);
  });
});
