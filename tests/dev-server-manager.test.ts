import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { DevServerManager, isSameOrNestedDirectory } from '../src/main/services/dev-server-manager';

interface FakeChild extends EventEmitter {
  stdout: EventEmitter;
  stderr: EventEmitter;
  pid: number;
  exitCode: number | null;
}

function makeFakeChild(): FakeChild {
  return Object.assign(new EventEmitter(), {
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    pid: 4321,
    exitCode: null,
  }) as FakeChild;
}

function makeSpawnRecorder() {
  const calls: Array<{ executable: string; args: string[]; options: Record<string, unknown> }> = [];
  const children: FakeChild[] = [];
  const spawnFn = ((executable: string, args: readonly string[], options: Record<string, unknown>) => {
    const child = makeFakeChild();
    calls.push({ executable, args: [...args], options: { ...options } });
    children.push(child);
    return child as unknown as ChildProcess;
  }) as unknown as typeof import('node:child_process').spawn;
  return { calls, children, spawnFn };
}

describe('isSameOrNestedDirectory', () => {
  it('matches same/ancestor/descendant paths case-insensitively on win32 and rejects sibling prefixes', () => {
    expect(isSameOrNestedDirectory('d:\\repo', 'D:\\repo\\apps\\web', 'win32')).toBe(true);
    expect(isSameOrNestedDirectory('D:\\repo\\apps\\web', 'd:\\repo', 'win32')).toBe(true);
    expect(isSameOrNestedDirectory('D:\\repo', 'D:\\repo', 'win32')).toBe(true);
    expect(isSameOrNestedDirectory('D:\\repo', 'D:\\repo-other', 'win32')).toBe(false);
    expect(isSameOrNestedDirectory('/repo', '/repo/apps/web', 'linux')).toBe(true);
    expect(isSameOrNestedDirectory('/repo', '/repo-other', 'linux')).toBe(false);
  });
});

describe('DevServerManager', () => {
  const BASE_REQUEST = { directory: 'D:\\proj', program: 'npm.cmd', args: ['run', 'dev'], label: 'dev' };

  it('runs two presets of the same project in parallel without occupying the deploy resource lock', async () => {
    const { spawnFn } = makeSpawnRecorder();
    const manager = new DevServerManager({ spawnFn });
    const first = await manager.start(BASE_REQUEST);
    const second = await manager.start({ ...BASE_REQUEST, args: ['run', 'docs'], label: 'docs' });
    const running = manager.list().filter((item) => item.status === 'running');
    expect(running).toHaveLength(2);
    expect(running.map((item) => item.id)).toEqual([first.id, second.id]);
    expect(manager.hasRunningForDirectory('d:\\PROJ')).toBe(true);
    // monorepo：子目录发布同样视为冲突
    expect(manager.findConflictsForDirectory('D:\\proj\\apps\\web')).toHaveLength(2);
  });

  it('captures bounded logs, strips ANSI and detects url/port from dev server output', async () => {
    const { spawnFn, children } = makeSpawnRecorder();
    const manager = new DevServerManager({ spawnFn });
    const instance = await manager.start(BASE_REQUEST);
    const child = children[0]!;
    child.stdout.emit('data', Buffer.from('\x1b[36m➜\x1b[0m  \x1b[35mLocal:\x1b[0m   \x1b[36mhttp://localhost:5173/\x1b[0m\r\n'));

    const listed = manager.list().find((item) => item.id === instance.id);
    expect(listed?.detectedUrl).toBe('http://localhost:5173/');
    expect(listed?.detectedPort).toBe(5173);

    const logs = manager.getLogs(instance.id);
    expect(logs).toHaveLength(1);
    expect(logs?.[0]).toContain('Local:');
    expect(logs?.[0]).not.toContain('\x1b');

    // 行数上限 2000
    for (let round = 0; round < 3; round += 1) {
      const lines = Array.from({ length: 1000 }, (_, index) => `line-${round}-${index}`).join('\n');
      child.stdout.emit('data', Buffer.from(`${lines}\n`));
    }
    expect(manager.getLogs(instance.id)).toHaveLength(2000);

    // 字节上限 200_000：超长行保留最新的
    const heavy = makeFakeChild();
    const spawnHeavy = ((...args: unknown[]) => heavy as unknown as ChildProcess) as unknown as typeof import('node:child_process').spawn;
    const heavyManager = new DevServerManager({ spawnFn: spawnHeavy });
    const heavyInstance = await heavyManager.start({ directory: 'D:\\heavy', program: 'node.exe', args: [] });
    heavy.stdout.emit('data', Buffer.from(Array.from({ length: 100 }, (_, index) => `x`.repeat(3072) + `-line-${index}`).join('\n') + '\n'));
    const heavyLogs = heavyManager.getLogs(heavyInstance.id)!;
    expect(heavyLogs.length).toBeLessThan(100);
    expect(Buffer.byteLength(heavyLogs.join('\n'), 'utf8')).toBeLessThanOrEqual(200_000);
  });

  it('forwards env and spawns via command-runner invocation with shell disabled', async () => {
    const { calls, spawnFn } = makeSpawnRecorder();
    const manager = new DevServerManager({ spawnFn });
    await manager.start({ ...BASE_REQUEST, env: { API_TOKEN: 'secret-value' } });
    expect(calls[0]?.options).toMatchObject({ shell: false, cwd: 'D:\\proj' });
    expect((calls[0]?.options.env as Record<string, string> | undefined)?.API_TOKEN).toBe('secret-value');
    // npm.cmd 在 Windows 上经由 cmd.exe /c（复用 resolveSpawnInvocation 语义）
    expect(calls[0]?.executable.toLowerCase()).toContain('cmd.exe');
  });

  it('marks the instance failed when spawn errors asynchronously', async () => {
    const spawnFn = (() => {
      const child = makeFakeChild();
      queueMicrotask(() => child.emit('error', new Error('spawn EINVAL')));
      return child as unknown as ChildProcess;
    }) as unknown as typeof import('node:child_process').spawn;
    const manager = new DevServerManager({ spawnFn });
    const instance = await manager.start(BASE_REQUEST);
    await vi.waitFor(() => {
      const listed = manager.list().find((item) => item.id === instance.id);
      expect(listed?.status).toBe('failed');
      expect(listed?.error).toContain('EINVAL');
    });
  });

  it('stopForDirectory awaits process tree termination and stopAll clears everything', async () => {
    const { spawnFn, children } = makeSpawnRecorder();
    const terminateCalls: number[] = [];
    const terminateFn = vi.fn(async () => {
      terminateCalls.push(children.length);
      await new Promise((resolve) => setTimeout(resolve, 15));
    });
    const manager = new DevServerManager({ spawnFn, terminateFn });
    const alpha = await manager.start({ ...BASE_REQUEST, directory: 'D:\\projA' });
    const beta = await manager.start({ ...BASE_REQUEST, directory: 'D:\\projA\\docs', label: 'docs' });
    const gamma = await manager.start({ ...BASE_REQUEST, directory: 'D:\\projB', label: 'other' });

    await manager.stopForDirectory('D:\\projA');
    expect(terminateFn).toHaveBeenCalledTimes(2);
    expect(manager.list().find((item) => item.id === alpha.id)?.status).toBe('stopped');
    expect(manager.list().find((item) => item.id === beta.id)?.status).toBe('stopped');
    expect(manager.list().find((item) => item.id === gamma.id)?.status).toBe('running');

    await manager.stopAll();
    expect(terminateFn).toHaveBeenCalledTimes(3);
    expect(manager.list().every((item) => item.status === 'stopped')).toBe(true);
  });

  it('restart terminates the previous process and spawns a fresh one', async () => {
    const { calls, spawnFn } = makeSpawnRecorder();
    const terminateFn = vi.fn(async () => undefined);
    const manager = new DevServerManager({ spawnFn, terminateFn });
    const instance = await manager.start(BASE_REQUEST);
    await manager.restart(instance.id);
    expect(terminateFn).toHaveBeenCalledTimes(1);
    expect(calls).toHaveLength(2);
    expect(manager.list().find((item) => item.id === instance.id)?.status).toBe('running');
    await expect(manager.restart('missing')).rejects.toMatchObject({ code: 'dev-server-not-found' });
  });

  it('records close results and notifies subscribers through onUpdate/onLog', async () => {
    const { spawnFn, children } = makeSpawnRecorder();
    const manager = new DevServerManager({ spawnFn });
    const updates: string[] = [];
    const logLines: string[] = [];
    manager.onUpdate((instance) => updates.push(`${instance.id}:${instance.status}`));
    manager.onLog((event) => logLines.push(...event.lines));

    const instance = await manager.start(BASE_REQUEST);
    children[0]?.stdout.emit('data', Buffer.from('listening on 3000\n'));
    expect(logLines).toContain('listening on 3000');
    expect(updates.some((item) => item === `${instance.id}:running`)).toBe(true);

    children[0]?.emit('close', 0, null);
    const listed = manager.list().find((item) => item.id === instance.id);
    expect(listed?.status).toBe('stopped');
    expect(listed?.exitCode).toBe(0);

    // 退订后不再接收
    const unsubscribe = manager.onUpdate(() => { throw new Error('should not be called'); });
    unsubscribe();
    const extra = await manager.start({ ...BASE_REQUEST, label: 'again' });
    expect(manager.list().find((item) => item.id === extra.id)?.status).toBe('running');
  });
});
