import { createHash } from 'node:crypto';
import { Client, type ClientChannel, type ConnectConfig, type SFTPWrapper } from 'ssh2';
import type { ServerConfig, RuntimeCredentials } from '../../shared/config-types';
import { UserFacingError } from '../../shared/errors';

export interface SshExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface SshConnection {
  readonly fingerprint: string;
  exec(command: string, signal?: AbortSignal): Promise<SshExecResult>;
  upload(localPath: string, remotePath: string, onProgress?: (transferred: number, total: number) => void, signal?: AbortSignal): Promise<void>;
  writeFile(remotePath: string, content: string, signal?: AbortSignal): Promise<void>;
  close(): void;
}

export interface SshTestResult {
  ok: boolean;
  fingerprint?: string;
  message: string;
  capabilities: string[];
}

export interface SshConnectOptions {
  trustUnknownHost?: boolean;
  signal?: AbortSignal;
}

export class SshService {
  async testConnection(server: ServerConfig, credentials: RuntimeCredentials, options: SshConnectOptions = {}): Promise<SshTestResult> {
    let connection: SshConnection | undefined;
    try {
      connection = await this.connect(server, credentials, options);
      const probe = await connection.exec('printf FE_DEPLOYER_OK; command -v tar; command -v sha256sum || command -v shasum', options.signal);
      if (probe.code !== 0 || !probe.stdout.includes('FE_DEPLOYER_OK')) {
        return { ok: false, fingerprint: connection.fingerprint, message: `远程服务器检查失败：${probe.stderr || probe.stdout}`, capabilities: [] };
      }
      const capabilities = probe.stdout.split(/\r?\n/u).map((line) => line.trim()).filter((line) => line && line !== 'FE_DEPLOYER_OK');
      return { ok: true, fingerprint: connection.fingerprint, message: 'SSH 连接及远端 tar/校验工具检查成功', capabilities };
    } catch (error) {
      const typed = error as UserFacingError;
      return {
        ok: false,
        fingerprint: typed.details?.fingerprint as string | undefined,
        message: error instanceof Error ? error.message : String(error),
        capabilities: [],
      };
    } finally {
      connection?.close();
    }
  }

  async connect(server: ServerConfig, credentials: RuntimeCredentials, options: SshConnectOptions = {}): Promise<SshConnection> {
    if (!server.host.trim() || !server.username.trim()) throw new UserFacingError('ssh-config', 'SSH 主机和用户名不能为空');
    const client = new Client();
    let observedFingerprint = '';
    const connectConfig: ConnectConfig = {
      host: server.host,
      port: server.port,
      username: server.username,
      readyTimeout: 15000,
      hostHash: 'sha256',
      hostVerifier: (fingerprint: string): boolean => {
        observedFingerprint = fingerprint;
        const expected = normaliseFingerprint(server.hostFingerprint);
        if (expected) return expected === normaliseFingerprint(fingerprint);
        return Boolean(options.trustUnknownHost);
      },
    };
    if (server.authentication.type === 'password') {
      if (!credentials.password) throw new UserFacingError('ssh-credential', '请输入 SSH 密码');
      connectConfig.password = credentials.password;
    } else {
      if (!credentials.privateKey) throw new UserFacingError('ssh-credential', '请输入 SSH 私钥');
      connectConfig.privateKey = credentials.privateKey;
      if (credentials.passphrase) connectConfig.passphrase = credentials.passphrase;
    }

    throwIfCancelled(options.signal);
    try {
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const onReady = (): void => finish(resolve);
        const onError = (error: Error): void => {
          if (!server.hostFingerprint && observedFingerprint) {
            finish(() => reject(new UserFacingError('host-key-untrusted', `首次连接检测到服务器指纹 ${observedFingerprint}，请确认后保存到配置再连接`, { fingerprint: observedFingerprint })));
          } else if (server.hostFingerprint && observedFingerprint && normaliseFingerprint(server.hostFingerprint) !== normaliseFingerprint(observedFingerprint)) {
            finish(() => reject(new UserFacingError('host-key-mismatch', `服务器指纹不匹配，当前指纹为 ${observedFingerprint}`, { fingerprint: observedFingerprint })));
          } else finish(() => reject(error));
        };
        const onAbort = (): void => {
          finish(() => {
            client.destroy();
            reject(cancelledError());
          });
        };
        const finish = (callback: () => void): void => {
          if (settled) return;
          settled = true;
          client.removeListener('ready', onReady);
          client.removeListener('error', onError);
          options.signal?.removeEventListener('abort', onAbort);
          callback();
        };

        client.once('ready', onReady);
        client.once('error', onError);
        options.signal?.addEventListener('abort', onAbort, { once: true });
        if (options.signal?.aborted) {
          onAbort();
          return;
        }
        try {
          client.connect(connectConfig);
        } catch (error) {
          finish(() => reject(error));
        }
      });
      const sftp = await openSftp(client, options.signal);
      throwIfCancelled(options.signal);
      return new SshConnectionImpl(client, sftp, observedFingerprint);
    } catch (error) {
      client.destroy();
      if (options.signal?.aborted) throw cancelledError();
      throw error;
    }
  }
}

class SshConnectionImpl implements SshConnection {
  constructor(
    private readonly client: Client,
    private readonly sftp: SFTPWrapper,
    readonly fingerprint: string,
  ) {}

  exec(command: string, signal?: AbortSignal): Promise<SshExecResult> {
    if (signal?.aborted) return Promise.reject(cancelledError());
    return new Promise<SshExecResult>((resolve, reject) => {
      let channel: ClientChannel | undefined;
      let settled = false;
      let stdout = '';
      let stderr = '';
      const finish = (callback: () => void): void => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', abort);
        callback();
      };
      const abort = (): void => {
        if (settled) return;
        finish(() => reject(cancelledError()));
        if (channel) {
          try {
            channel.signal('TERM');
          } catch {
            // Some SSH servers do not support channel signal requests.
          }
          channel.destroy();
        } else {
          this.client.destroy();
        }
      };
      signal?.addEventListener('abort', abort, { once: true });
      try {
        this.client.exec(command, (error, nextChannel) => {
          if (settled) {
            nextChannel?.destroy();
            return;
          }
          if (error) {
            finish(() => reject(error));
            return;
          }
          channel = nextChannel;
          if (signal?.aborted) {
            abort();
            return;
          }
          channel.on('data', (data: Buffer) => { stdout += data.toString(); });
          channel.stderr.on('data', (data: Buffer) => { stderr += data.toString(); });
          channel.once('error', (channelError: Error) => finish(() => reject(channelError)));
          channel.once('close', (code: number | null) => finish(() => {
            if (signal?.aborted) reject(cancelledError());
            else resolve({ code: code ?? 0, stdout, stderr });
          }));
        });
      } catch (error) {
        finish(() => reject(error));
      }
    });
  }

  upload(localPath: string, remotePath: string, onProgress?: (transferred: number, total: number) => void, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.reject(cancelledError());
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = (callback: () => void): void => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', abort);
        callback();
      };
      const abort = (): void => {
        if (settled) return;
        finish(() => reject(cancelledError()));
        destroySftp(this.sftp, () => this.client.destroy());
      };
      signal?.addEventListener('abort', abort, { once: true });
      try {
        this.sftp.fastPut(localPath, remotePath, {
          step: (transferred, chunk, total) => onProgress?.(transferred + chunk, total),
        }, (error) => error ? finish(() => reject(error)) : finish(resolve));
      } catch (error) {
        finish(() => reject(error));
      }
    });
  }

  writeFile(remotePath: string, content: string, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.reject(cancelledError());
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = (callback: () => void): void => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', abort);
        callback();
      };
      const abort = (): void => {
        if (settled) return;
        finish(() => reject(cancelledError()));
        destroySftp(this.sftp, () => this.client.destroy());
      };
      signal?.addEventListener('abort', abort, { once: true });
      try {
        this.sftp.writeFile(remotePath, content, (error) => error ? finish(() => reject(error)) : finish(resolve));
      } catch (error) {
        finish(() => reject(error));
      }
    });
  }

  close(): void {
    this.client.end();
  }
}

function openSftp(client: Client, signal?: AbortSignal): Promise<SFTPWrapper> {
  if (signal?.aborted) return Promise.reject(cancelledError());
  return new Promise<SFTPWrapper>((resolve, reject) => {
    let settled = false;
    const finish = (callback: () => void): void => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', abort);
      callback();
    };
    const abort = (): void => {
      if (settled) return;
      finish(() => {
        client.destroy();
        reject(cancelledError());
      });
    };
    signal?.addEventListener('abort', abort, { once: true });
    try {
      client.sftp((error, sftp) => {
        if (settled) {
          if (sftp) destroySftp(sftp);
          return;
        }
        if (error) finish(() => reject(error));
        else finish(() => resolve(sftp));
      });
    } catch (error) {
      finish(() => reject(error));
    }
  });
}

function destroySftp(sftp: SFTPWrapper, fallback?: () => void): void {
  const cancellable = sftp as SFTPWrapper & { destroy?: () => void };
  if (typeof cancellable.destroy === 'function') cancellable.destroy();
  else fallback?.();
}

function throwIfCancelled(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw cancelledError();
}

function cancelledError(): UserFacingError {
  return new UserFacingError('cancelled', '操作已取消');
}

function normaliseFingerprint(value: string | undefined): string {
  return (value || '').trim().replace(/^SHA256:/i, '').replace(/[:\s]/g, '').toLowerCase();
}

export function fingerprintForKey(key: Buffer): string {
  return `SHA256:${createHash('sha256').update(key).digest('base64').replace(/=+$/u, '')}`;
}
