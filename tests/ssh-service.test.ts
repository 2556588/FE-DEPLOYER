import { DEFAULT_CONFIG } from '../src/shared/config-schema';
import { EventEmitter } from 'node:events';
import { SshConnectionImpl, SshService, buildCapabilityProbeScript, type SshConnection } from '../src/main/services/ssh-service';

describe('SSH capability probing', () => {
  it('checks each remote capability independently and reports missing tools', async () => {
    const commands: string[] = [];
    const connection: SshConnection = {
      fingerprint: 'SHA256:test',
      exec: async (command) => {
        commands.push(command);
        return {
          code: 127,
          stdout: 'FE_DEPLOYER_OK\nFE_DEPLOYER_CAP tar /usr/bin/tar\nFE_DEPLOYER_MISSING checksum\n',
          stderr: '',
        };
      },
      upload: async () => undefined,
      writeFile: async () => undefined,
      close: () => undefined,
    };
    const service = new (class extends SshService {
      override async connect(): Promise<SshConnection> { return connection; }
    })();

    const result = await service.testConnection(
      { ...structuredClone(DEFAULT_CONFIG.server), host: 'test', username: 'deploy', remotePath: '/srv/site' },
      { password: 'not-used' },
    );
    expect(result.ok).toBe(false);
    expect(result.message).toContain('缺少能力');
    expect(result.message).toContain('checksum');
    expect(commands[0]).toContain('target-parent-writable');
    expect(commands[0]).toContain('.site.fe-deployer');
  });

  it('treats a null SSH exit status as a failed command rather than success', async () => {
    const connection: SshConnection = {
      fingerprint: 'SHA256:test',
      exec: async () => ({ code: null, stdout: 'FE_DEPLOYER_OK\n', stderr: '' }),
      upload: async () => undefined,
      writeFile: async () => undefined,
      close: () => undefined,
    };
    const service = new (class extends SshService {
      override async connect(): Promise<SshConnection> { return connection; }
    })();
    const result = await service.testConnection(
      { ...structuredClone(DEFAULT_CONFIG.server), host: 'test', username: 'deploy', remotePath: '/srv/site' },
      { password: 'not-used' },
    );
    expect(result.ok).toBe(false);
  });

  it('reads the remote exit status from ssh2 exit events, not close arguments', async () => {
    const channel = new EventEmitter() as EventEmitter & {
      stderr: EventEmitter;
      signal: (name: string) => void;
      destroy: () => void;
    };
    channel.stderr = new EventEmitter();
    channel.signal = () => undefined;
    channel.destroy = () => undefined;
    const client = {
      exec: (_command: string, callback: (error: Error | undefined, value: typeof channel) => void) => {
        callback(undefined, channel);
        queueMicrotask(() => {
          channel.emit('data', Buffer.from('ok'));
          channel.emit('exit', 7);
          channel.emit('close');
        });
      },
      destroy: () => undefined,
    } as never;
    const connection = new SshConnectionImpl(client, {} as never, 'SHA256:test');

    await expect(connection.exec('false')).resolves.toMatchObject({ code: 7, stdout: 'ok' });
  });

  it('forwards ssh2 cumulative SFTP progress without adding chunk sizes again', async () => {
    let step: ((transferred: number, chunk: number, total: number) => void) | undefined;
    const sftp = {
      fastPut: (
        _localPath: string,
        _remotePath: string,
        options: { step: typeof step },
        callback: (error?: Error) => void,
      ) => {
        step = options.step;
        step?.(10, 10, 100);
        step?.(25, 15, 100);
        callback();
      },
    };
    const progress: Array<[number, number]> = [];
    const connection = new SshConnectionImpl({ destroy: () => undefined } as never, sftp as never, 'SHA256:test');

    await connection.upload('local.tar.gz', '/remote.tar.gz', (transferred, total) => progress.push([transferred, total]));

    expect(progress).toEqual([[10, 100], [25, 100]]);
  });

  it('bounds retained SSH stdout while keeping the newest output', async () => {
    const channel = new EventEmitter() as EventEmitter & {
      stderr: EventEmitter;
      signal: (name: string) => void;
      destroy: () => void;
    };
    channel.stderr = new EventEmitter();
    channel.signal = () => undefined;
    channel.destroy = () => undefined;
    const client = {
      exec: (_command: string, callback: (error: Error | undefined, value: typeof channel) => void) => {
        callback(undefined, channel);
        queueMicrotask(() => {
          channel.emit('data', Buffer.from(`${'x'.repeat(300_000)}NEWEST`));
          channel.emit('exit', 0);
          channel.emit('close');
        });
      },
      destroy: () => undefined,
    } as never;
    const connection = new SshConnectionImpl(client, {} as never, 'SHA256:test');

    const result = await connection.exec('large-output');

    expect(Buffer.byteLength(result.stdout)).toBeLessThanOrEqual(262_144);
    expect(result.stdout.endsWith('NEWEST')).toBe(true);
  });

  it('validates the generated capability script inputs and uses a sibling control root', () => {
    const script = buildCapabilityProbeScript('/srv/site');
    expect(script).toContain("control-root-not-symlink");
    expect(script).toContain("target-parent-writable");
    expect(() => buildCapabilityProbeScript('/srv/../etc')).toThrow();
  });
});
