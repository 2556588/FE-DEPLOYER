import path from 'node:path';
import type { ArtifactInfo, DeploymentConfig, HealthCheckConfig, ServerConfig } from '../../shared/config-types';
import { UserFacingError } from '../../shared/errors';
import { assertSafeRemotePath } from '../../shared/path-utils';
import type { SshConnection } from './ssh-service';

export interface RemoteDeploymentState {
  targetPath: string;
  backupPath?: string;
  packagePath: string;
  checksumPath: string;
  stagePath?: string;
  releaseId: string;
}

export interface RemoteDeployOptions {
  connection: SshConnection;
  server: ServerConfig;
  deployment: DeploymentConfig;
  artifact: ArtifactInfo;
  releaseId: string;
  requiredFile?: string;
  onProgress?: (transferred: number, total: number) => void;
  onMessage?: (message: string) => void;
  signal?: AbortSignal;
}

export class RemoteDeploymentCancelledError extends UserFacingError {
  constructor(readonly remoteState: RemoteDeploymentState) {
    super('cancelled', '操作已取消');
  }
}

export class RemoteDeployService {
  async deploy(options: RemoteDeployOptions): Promise<RemoteDeploymentState> {
    throwIfCancelled(options.signal);
    const targetPath = assertSafeRemotePath(options.server.remotePath);
    const parent = path.posix.dirname(targetPath);
    const baseName = path.posix.basename(targetPath);
    const safeRelease = options.releaseId.replace(/[^a-zA-Z0-9._-]/g, '-');
    const incomingDirectory = `${parent}/.fe-deployer-incoming-${baseName}`;
    const packagePath = `${incomingDirectory}/${safeRelease}.tar.gz`;
    const checksumPath = `${packagePath}.sha256`;
    const stagePath = `${parent}/.${baseName}.fe-deployer-stage-${safeRelease}`;
    const backupPath = `${parent}/.${baseName}.fe-deployer-backup-${safeRelease}`;

    options.onMessage?.('创建远程临时目录');
    const state: RemoteDeploymentState = {
      targetPath,
      backupPath: options.deployment.strategy === 'merge' ? undefined : backupPath,
      packagePath,
      checksumPath,
      stagePath,
      releaseId: safeRelease,
    };
    try {
      await execOk(options.connection, `mkdir -p -- ${shellQuote(incomingDirectory)}`, options.signal);
      throwIfCancelled(options.signal);
      await options.connection.upload(options.artifact.archivePath, packagePath, options.onProgress, options.signal);
      throwIfCancelled(options.signal);
      await options.connection.writeFile(checksumPath, `${options.artifact.sha256}  ${packagePath}\n`, options.signal);
      options.onMessage?.('上传完成，校验并解压远程产物');

      const script = buildDeployScript({
        targetPath,
        packagePath,
        checksumPath,
        stagePath,
        backupPath,
        requiredFile: options.requiredFile || 'index.html',
        strategy: options.deployment.strategy,
      });
      const result = await options.connection.exec(script, options.signal);
      if (result.code !== 0) throw new Error(`远程解压或替换失败：${result.stderr || result.stdout}`);
      options.onMessage?.('远程目录已切换到新版本');
      return state;
    } catch (error) {
      await cleanupIncoming(options.connection, [packagePath, checksumPath, stagePath]).catch(() => undefined);
      if (options.signal?.aborted) throw new RemoteDeploymentCancelledError(state);
      throw error;
    }
  }

  async rollback(connection: SshConnection, state: RemoteDeploymentState): Promise<void> {
    const script = buildRollbackScript(state.targetPath, state.backupPath, state.packagePath, state.checksumPath);
    const result = await connection.exec(script);
    if (result.code !== 0) throw new Error(`远程回滚失败：${result.stderr || result.stdout}`);
  }

  async cleanup(connection: SshConnection, state: RemoteDeploymentState): Promise<void> {
    const paths = [state.packagePath, state.checksumPath];
    if (state.stagePath) paths.push(state.stagePath);
    if (state.backupPath) paths.push(state.backupPath);
    const command = `for p in ${paths.map(shellQuote).join(' ')}; do if [ -e "$p" ] || [ -L "$p" ]; then rm -rf -- "$p"; fi; done`;
    const result = await connection.exec(command);
    if (result.code !== 0) throw new Error(`远程临时文件清理失败：${result.stderr || result.stdout}`);
  }

  async healthCheck(config: HealthCheckConfig, signal?: AbortSignal): Promise<void> {
    throwIfCancelled(signal);
    if (!config.enabled || !config.url) return;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), config.timeoutMs);
    const abort = (): void => controller.abort();
    signal?.addEventListener('abort', abort, { once: true });
    try {
      const response = await fetch(config.url, { signal: controller.signal, redirect: 'manual' });
      throwIfCancelled(signal);
      if (response.status !== config.expectedStatus) {
        throw new Error(`健康检查返回 HTTP ${response.status}，预期 ${config.expectedStatus}`);
      }
    } catch (error) {
      if (signal?.aborted) throwIfCancelled(signal);
      if (error instanceof Error && error.name === 'AbortError') throw new Error(`健康检查超时（${config.timeoutMs}ms）`);
      throw error;
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener('abort', abort);
    }
  }
}

async function cleanupIncoming(connection: SshConnection, paths: string[]): Promise<void> {
  const command = `for p in ${paths.map(shellQuote).join(' ')}; do if [ -e "$p" ] || [ -L "$p" ]; then rm -rf -- "$p"; fi; done`;
  const result = await connection.exec(command);
  if (result.code !== 0) throw new Error(result.stderr || result.stdout || 'remote cleanup failed');
}

function buildDeployScript(options: {
  targetPath: string;
  packagePath: string;
  checksumPath: string;
  stagePath: string;
  backupPath: string;
  requiredFile: string;
  strategy: DeploymentConfig['strategy'];
}): string {
  const target = shellQuote(options.targetPath);
  const packagePath = shellQuote(options.packagePath);
  const checksum = shellQuote(options.checksumPath);
  const stage = shellQuote(options.stagePath);
  const backup = shellQuote(options.backupPath);
  const required = shellQuote(`${options.stagePath}/${options.requiredFile}`);
  const cleanupOld = options.strategy === 'merge' ? '' : `\nif [ -e ${target} ] || [ -L ${target} ]; then mv -- ${target} ${backup}; fi`;
  const moveNew = options.strategy === 'merge'
    ? `\nmkdir -p -- ${target}\ncp -a -- ${stage}/. ${target}/`
    : `\nmv -- ${stage} ${target}`;
  return `set -eu
package=${packagePath}
checksum=${checksum}
stage=${stage}
target=${target}
test ! -e "$stage" && test ! -L "$stage"
mkdir -p -- "$stage"
if command -v sha256sum >/dev/null 2>&1; then actual=$(sha256sum "$package" | cut -d ' ' -f1); else actual=$(shasum -a 256 "$package" | cut -d ' ' -f1); fi
expected=$(cut -d ' ' -f1 "$checksum")
test "$actual" = "$expected"
tar -xzf "$package" -C "$stage"
test -f ${required}
${cleanupOld}${moveNew}
printf 'FE_DEPLOYER_DEPLOYED\\n'`;
}

function buildRollbackScript(targetPath: string, backupPath: string | undefined, packagePath: string, checksumPath: string): string {
  const target = shellQuote(targetPath);
  const backup = backupPath ? shellQuote(backupPath) : '';
  const cleanup = `if [ -e ${shellQuote(packagePath)} ] || [ -L ${shellQuote(packagePath)} ]; then rm -f -- ${shellQuote(packagePath)}; fi\nif [ -e ${shellQuote(checksumPath)} ] || [ -L ${shellQuote(checksumPath)} ]; then rm -f -- ${shellQuote(checksumPath)}; fi`;
  if (!backupPath) return `set -eu\n${cleanup}\nprintf 'FE_DEPLOYER_ROLLED_BACK\\n'`;
  return `set -eu
target=${target}
backup=${backup}
failed="$target.fe-deployer-failed-$(date +%s)"
if [ -e "$backup" ] || [ -L "$backup" ]; then
  if [ -e "$target" ] || [ -L "$target" ]; then mv -- "$target" "$failed"; fi
  mv -- "$backup" "$target"
fi
${cleanup}
printf 'FE_DEPLOYER_ROLLED_BACK\\n'`;
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

async function execOk(connection: SshConnection, command: string, signal?: AbortSignal): Promise<void> {
  const result = await connection.exec(command, signal);
  if (result.code !== 0) throw new Error(`远程命令执行失败：${result.stderr || result.stdout}`);
}

function throwIfCancelled(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new UserFacingError('cancelled', '操作已取消');
}

export { buildDeployScript, buildRollbackScript, shellQuote };
