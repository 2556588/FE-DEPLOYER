import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { ArtifactInfo, DeploymentConfig, HealthCheckConfig, RemoteCurrentDeployment, ServerConfig } from '../../shared/config-types';
import { UserFacingError } from '../../shared/errors';
import { assertSafeRelativePath, assertSafeRemotePath } from '../../shared/path-utils';
import type { SshConnection } from './ssh-service';
import {
  buildActivateScript,
  buildDeployScript,
  buildFinalizeScript,
  buildInplaceExtractScript,
  buildInplaceRetentionScript,
  buildMergeActivateScript,
  buildMergePrepareScript,
  buildPreflightScript,
  buildPrepareScript,
  buildRetentionScript,
  buildRollbackScript,
  buildVersionedActivateScript,
  buildVersionedDeployScript,
  buildVersionedPrepareScript,
  shellQuote,
} from './remote-deploy-scripts';

export type RemoteDeploymentPhase = 'preparing' | 'prepared' | 'activating' | 'activated' | 'verified' | 'cleaned' | 'rolledBack' | 'partial' | 'uncertain';

export interface RemoteDeploymentState {
  targetPath: string;
  controlRootPath?: string;
  lockPath?: string;
  lockOwner?: string;
  manifestPath?: string;
  backupPath?: string;
  packagePath: string;
  checksumPath: string;
  packageRootPath?: string;
  stagePath?: string;
  releaseRootPath?: string;
  releasePath?: string;
  versioned?: boolean;
  releaseReused?: boolean;
  keepReleases?: number;
  strategy?: DeploymentConfig['strategy'];
  requiredFile?: string;
  requiredFiles?: string[];
  targetExisted?: boolean;
  targetMutationStarted?: boolean;
  activated?: boolean;
  phase?: RemoteDeploymentPhase;
  artifactSha256?: string;
  releaseId: string;
  commit?: string;
  branch?: string;
}

/** 远端控制目录中记录当前线上版本的指针文件内容。 */
interface CurrentDeploymentPointer {
  pointerVersion: number;
  releaseId: string;
  commit?: string;
  branch?: string;
  artifactSha256?: string;
  strategy?: string;
  deployedAt: string;
}

const CURRENT_POINTER_VERSION = 1;

/** 由发布目录推导控制目录：发布与预览必须使用同一约定。 */
export function resolveControlRootPath(targetPath: string): string {
  const parent = path.posix.dirname(targetPath);
  const baseName = path.posix.basename(targetPath);
  return `${parent}/.${baseName}.fe-deployer`;
}

export interface RemoteDeployOptions {
  connection: SshConnection;
  server: ServerConfig;
  deployment: DeploymentConfig;
  artifact: ArtifactInfo;
  releaseId: string;
  requiredFile?: string;
  requiredFiles?: string[];
  commit?: string;
  branch?: string;
  onProgress?: (transferred: number, total: number) => void;
  onMessage?: (message: string) => void;
  signal?: AbortSignal;
}

export class RemoteDeploymentCancelledError extends UserFacingError {
  constructor(readonly remoteState: RemoteDeploymentState) {
    super('cancelled', '操作已取消');
  }
}

export class RemoteInplaceDeploymentError extends UserFacingError {
  constructor(readonly remoteState: RemoteDeploymentState, cause: unknown) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    super('inplace-deploy-partial', `原地解压已开始，远程发布目录可能包含新旧文件混合状态：${detail}`);
  }
}

export class RemoteDeploymentUncertainError extends UserFacingError {
  constructor(readonly remoteState: RemoteDeploymentState, cause: unknown) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    super('remote-uncertain', `远程连接在可能发生目录切换后中断，当前状态无法确认：${detail}`, {
      phase: remoteState.phase,
      targetPath: remoteState.targetPath,
      releaseId: remoteState.releaseId,
      manifestPath: remoteState.manifestPath,
    });
  }
}

export class RemoteDeployService {
  async deploy(options: RemoteDeployOptions): Promise<RemoteDeploymentState> {
    const prepared = await this.prepare(options);
    return this.activate(options.connection, prepared, options.signal, options.onMessage);
  }

  async prepare(options: RemoteDeployOptions): Promise<RemoteDeploymentState> {
    throwIfCancelled(options.signal);
    const targetPath = assertSafeRemotePath(options.server.remotePath);
    const requiredFiles = (options.requiredFiles?.length ? options.requiredFiles : [options.requiredFile || 'index.html'])
      .map((file) => assertSafeRelativePath(file, '远程必需文件'));
    const requiredFile = requiredFiles[0] || 'index.html';
    const safeRelease = options.releaseId.replace(/[^a-zA-Z0-9._-]/g, '-');
    const inplace = options.deployment.strategy === 'inplace';
    const controlRootPath = resolveControlRootPath(targetPath);
    const incomingDirectory = `${controlRootPath}/incoming`;
    const packageRootPath = inplace ? `${controlRootPath}/packages` : undefined;
    const packageId = inplace ? `${safeRelease}-${Date.now()}` : safeRelease;
    const packagePath = inplace
      ? `${packageRootPath}/fe-deployer-${packageId}.tar.gz`
      : `${incomingDirectory}/${safeRelease}.tar.gz`;
    const checksumPath = `${packagePath}.sha256`;
    const uploadPackagePath = `${packagePath}.part`;
    const uploadChecksumPath = `${checksumPath}.part`;
    const versioned = !inplace && options.deployment.keepReleases > 0 && options.deployment.strategy !== 'merge';
    const releaseRootPath = versioned ? `${controlRootPath}/releases` : undefined;
    const releasePath = versioned ? `${releaseRootPath}/${safeRelease}` : undefined;
    const stagePath = inplace ? undefined : `${controlRootPath}/stages/${safeRelease}`;
    const backupPath = `${controlRootPath}/backups/${safeRelease}`;
    const lockPath = `${controlRootPath}/lock`;
    const lockOwner = `${safeRelease}-${Date.now()}-${randomUUID().slice(0, 8)}`;
    const manifestPath = `${controlRootPath}/manifests/${safeRelease}.json`;

    options.onMessage?.(inplace ? '上传发布包到发布目录，叠加解压并保留压缩包' : '创建远程临时目录');
    const state: RemoteDeploymentState = {
      targetPath,
      controlRootPath,
      lockPath,
      lockOwner,
      manifestPath,
      backupPath: inplace || options.deployment.strategy === 'merge' ? undefined : backupPath,
      packagePath,
      checksumPath,
      packageRootPath,
      // The legacy activation path moves this directory into targetPath;
      // versioned releases move it into releasePath before activation.
      stagePath,
      releaseRootPath,
      releasePath,
      versioned,
      keepReleases: inplace ? Math.max(2, options.deployment.keepReleases) : versioned ? options.deployment.keepReleases : undefined,
      strategy: options.deployment.strategy,
      requiredFile,
      requiredFiles,
      phase: 'preparing',
      artifactSha256: options.artifact.sha256,
      releaseId: safeRelease,
      commit: options.commit,
      branch: options.branch,
    };
    if (options.deployment.strategy === 'merge') state.backupPath = backupPath;
    let releaseReused = false;
    const targetMutationStarted = false;
    let lockAcquired = false;
    try {
      const preflight = await options.connection.exec(buildPreflightScript({
        targetPath,
        controlRootPath,
        incomingDirectory,
        packageRootPath,
        releaseRootPath,
        releasePath,
        lockPath,
        lockOwner,
        artifactSha256: options.artifact.sha256,
        requiredFile,
        requiredFiles,
        strategy: options.deployment.strategy,
      }), options.signal);
      // The preflight script emits this marker immediately after creating the
      // owner lock. If a later check fails, cleanup may release/delete only
      // resources owned by this attempt. If the SSH boundary closes before
      // the marker is observed, leave the remote state untouched for manual
      // inspection instead of deleting another deployment's files.
      lockAcquired = preflight.stdout.includes('FE_DEPLOYER_LOCK_ACQUIRED');
      if (preflight.code !== 0) {
        if (`${preflight.stdout}\n${preflight.stderr}`.includes('REMOTE_TARGET_IS_SYMLINK')) {
          throw new UserFacingError('remote-target-symlink', '远程发布目录或工具控制目录是符号链接，请先完成迁移后重试');
        }
        if (`${preflight.stdout}\n${preflight.stderr}`.includes('REMOTE_LOCK_HELD')) {
          throw new UserFacingError('remote-lock-held', buildLockHeldMessage(`${preflight.stdout}\n${preflight.stderr}`, controlRootPath));
        }
        throw new Error(`远程临时目录检查失败：${preflight.stderr || preflight.stdout}`);
      }
      lockAcquired = true;
      state.targetExisted = preflight.stdout.includes('FE_DEPLOYER_TARGET_EXISTS');
      releaseReused = preflight.stdout.includes('FE_DEPLOYER_RELEASE_EXISTS');
      throwIfCancelled(options.signal);
      if (!releaseReused) {
        await options.connection.upload(options.artifact.archivePath, uploadPackagePath, options.onProgress, options.signal);
        throwIfCancelled(options.signal);
        await options.connection.writeFile(uploadChecksumPath, `${options.artifact.sha256}  ${uploadPackagePath}\n`, options.signal);
      }
      options.onMessage?.(releaseReused ? '远端已有相同版本，跳过上传并准备切换' : '上传完成，校验远程产物');

      if (!releaseReused) {
        const finalized = await options.connection.exec(buildFinalizeScript({
          uploadPackagePath,
          uploadChecksumPath,
          packagePath,
          checksumPath,
        }), options.signal);
        if (finalized.code !== 0) throw new Error(`远程发布包校验失败：${finalized.stderr || finalized.stdout}`);
      }

      if (inplace) {
        const prepared = { ...state, releaseReused, targetMutationStarted, phase: 'prepared' as const };
        await writeManifest(options.connection, manifestPath, manifestForPreparedState(prepared), options.signal);
        return prepared;
      }

      const script = versioned && releaseRootPath && releasePath
          ? buildVersionedPrepareScript({ packagePath, checksumPath, stagePath: stagePath || '', releasePath, releaseId: safeRelease, artifactSha256: options.artifact.sha256, requiredFile, requiredFiles, releaseReused })
            : options.deployment.strategy === 'merge'
            ? buildMergePrepareScript({ packagePath, checksumPath, stagePath: stagePath || '', targetPath, requiredFile, requiredFiles })
          : buildPrepareScript({ packagePath, checksumPath, stagePath: stagePath || '', requiredFile, requiredFiles });
      const result = await options.connection.exec(script, options.signal);
      if (result.code !== 0) throw new Error(`远程校验或解压失败：${result.stderr || result.stdout}`);
      const prepared = { ...state, releaseReused, phase: 'prepared' as const };
      await writeManifest(options.connection, manifestPath, manifestForPreparedState(prepared), options.signal);
      return prepared;
    } catch (error) {
      const cleanupPaths = inplace
        ? targetMutationStarted
          ? [uploadPackagePath, uploadChecksumPath]
          : [uploadPackagePath, uploadChecksumPath, packagePath, checksumPath]
        : [uploadPackagePath, uploadChecksumPath, packagePath, checksumPath];
      if (stagePath) cleanupPaths.push(stagePath);
      if (versioned && releasePath && !releaseReused) cleanupPaths.push(releasePath);
      if (lockAcquired) {
        await cleanupIncoming(options.connection, cleanupPaths, lockPath, lockOwner).catch(() => undefined);
      }
      const failedState = { ...state, releaseReused, targetMutationStarted };
      if (options.signal?.aborted) throw new RemoteDeploymentCancelledError(failedState);
      if (inplace && targetMutationStarted) throw new RemoteInplaceDeploymentError(failedState, error);
      throw error;
    }
  }

  async activate(
    connection: SshConnection,
    state: RemoteDeploymentState,
    signal?: AbortSignal,
    onMessage?: (message: string) => void,
  ): Promise<RemoteDeploymentState> {
    throwIfCancelled(signal);
    if (state.strategy === 'inplace') {
      onMessage?.('校验完成，正在叠加解压到发布目录');
      const mutationState = { ...state, targetMutationStarted: true, phase: 'activating' as const };
      try {
        const extracted = await connection.exec(buildInplaceExtractScript({
          packagePath: state.packagePath,
          targetPath: state.targetPath,
          requiredFile: state.requiredFile || 'index.html',
          requiredFiles: state.requiredFiles,
        }), signal);
        if (extracted.code === null) throw new RemoteDeploymentUncertainError({ ...mutationState, phase: 'uncertain' }, new Error('远程解压通道关闭，退出码未知'));
        if (extracted.code !== 0) throw new UserFacingError('remote-command-failed', `远程解压失败：${extracted.stderr || extracted.stdout}`);
        onMessage?.('远程产物已解压到发布目录');
        const activated = { ...mutationState, activated: true, phase: 'activated' as const };
        await writeStateManifest(connection, activated);
        return activated;
      } catch (error) {
        if (signal?.aborted) throw new RemoteDeploymentCancelledError(mutationState);
        if (error instanceof UserFacingError && error.code === 'cancelled') throw new RemoteDeploymentCancelledError(mutationState);
        if (error instanceof RemoteDeploymentUncertainError) throw error;
        if (isTransportError(error)) throw new RemoteDeploymentUncertainError({ ...mutationState, phase: 'uncertain' }, error);
        const partialState = { ...mutationState, phase: 'partial' as const };
        await writeStateManifest(connection, partialState).catch(() => undefined);
        throw new RemoteInplaceDeploymentError(partialState, error);
      }
    }
    const mutationState = { ...state, targetMutationStarted: true, phase: 'activating' as const };
    const script = state.versioned && state.releaseRootPath && state.releasePath
      ? buildVersionedActivateScript({ targetPath: state.targetPath, backupPath: state.backupPath || '', releasePath: state.releasePath })
      : state.strategy === 'merge'
        ? buildMergeActivateScript({ targetPath: state.targetPath, stagePath: state.stagePath || '', backupPath: state.backupPath || '' })
        : buildActivateScript({ targetPath: state.targetPath, stagePath: state.stagePath || '', backupPath: state.backupPath, strategy: state.strategy || 'replace' });
    try {
      const result = await connection.exec(script, signal);
      if (result.code === null) throw new RemoteDeploymentUncertainError({ ...mutationState, phase: 'uncertain', activated: false }, new Error('远程目录切换通道关闭，退出码未知'));
      if (result.code !== 0) throw new UserFacingError('remote-command-failed', `远程目录切换失败：${result.stderr || result.stdout}`);
      onMessage?.('远程目录已切换到新版本');
      const activated = { ...mutationState, activated: true, phase: 'activated' as const };
      await writeStateManifest(connection, activated);
      return activated;
    } catch (error) {
      if (signal?.aborted) throw new RemoteDeploymentCancelledError({ ...mutationState, activated: false });
      if (error instanceof UserFacingError && error.code === 'cancelled') throw new RemoteDeploymentCancelledError({ ...mutationState, activated: false });
      if (error instanceof RemoteDeploymentUncertainError) throw error;
      if (isTransportError(error)) throw new RemoteDeploymentUncertainError({ ...mutationState, phase: 'uncertain', activated: false }, error);
      throw error;
    }
  }

  async rollback(connection: SshConnection, state: RemoteDeploymentState): Promise<void> {
    if (state.strategy === 'inplace') {
      throw new UserFacingError('inplace-rollback-unsupported', '原地解压策略不支持自动回滚；请确认目录状态后手工重新解压保留的发布包');
    }
    const script = buildRollbackScript(
      state.targetPath,
      state.backupPath,
      state.packagePath,
      state.checksumPath,
      state.releasePath && !state.releaseReused ? state.releasePath : undefined,
      state.stagePath,
      state.targetExisted,
    );
    const result = await connection.exec(script);
    if (result.code === null) {
      throw new RemoteDeploymentUncertainError(
        { ...state, phase: 'uncertain' },
        new Error('远程回滚通道关闭，退出码未知'),
      );
    }
    if (result.code !== 0) throw new Error(`远程回滚失败：${result.stderr || result.stdout}`);
    if (state.lockPath && state.lockOwner) {
      try {
        await releaseRemoteLock(connection, state.lockPath, state.lockOwner);
      } catch (error) {
        if (isTransportError(error)) {
          throw new RemoteDeploymentUncertainError(
            { ...state, phase: 'uncertain', activated: false },
            error,
          );
        }
        throw error;
      }
    }
    state.phase = 'rolledBack';
    await writeStateManifest(connection, state).catch(() => undefined);
  }

  async cleanup(connection: SshConnection, state: RemoteDeploymentState): Promise<void> {
    const paths: string[] = [];
    paths.push(`${state.packagePath}.part`, `${state.checksumPath}.part`);
    if (state.strategy !== 'inplace') paths.push(state.packagePath, state.checksumPath);
    if (state.stagePath) paths.push(state.stagePath);
    if (state.backupPath) paths.push(state.backupPath);
    if (state.releasePath && state.versioned && !state.activated && !state.releaseReused) paths.push(state.releasePath);
    const cleanup = paths.length > 0 ? `for p in ${paths.map(shellQuote).join(' ')}; do if [ -e "$p" ] || [ -L "$p" ]; then rm -rf -- "$p"; fi; done` : '';
    const retention = state.strategy === 'inplace' && state.activated && state.packageRootPath && state.keepReleases !== undefined
      ? buildInplaceRetentionScript(state.packageRootPath, state.keepReleases)
      : state.versioned && state.releaseRootPath && state.keepReleases !== undefined
        ? buildRetentionScript(state.targetPath, state.releaseRootPath, state.keepReleases)
        : '';
    const lockRelease = state.lockPath && state.lockOwner
      ? `\nlock=${shellQuote(state.lockPath)}\nowner=${shellQuote(state.lockOwner)}\nif [ -f "$lock/owner" ] && [ "$(cat "$lock/owner")" = "$owner" ]; then rm -rf -- "$lock"; fi`
      : '';
    const command = `${cleanup}${retention}${lockRelease}`;
    if (!command.trim()) return;
    const result = await connection.exec(command);
    if (result.code !== 0) throw new Error(`远程临时文件清理失败：${result.stderr || result.stdout}`);
    state.phase = 'cleaned';
    await writeStateManifest(connection, state);
  }

  /**
   * 发布目录切换完成后通过 SSH 执行用户配置的重启命令（例如 pm2/systemd），
   * 用于 Next.js standalone 等以 Node 进程常驻的项目。
   */
  async restartService(connection: SshConnection, command: string, signal?: AbortSignal): Promise<void> {
    throwIfCancelled(signal);
    const trimmed = command.trim();
    if (!trimmed) return;
    const result = await connection.exec(trimmed, signal);
    if (signal?.aborted) throwIfCancelled(signal);
    if (result.code !== 0) {
      throw new Error(`远程服务重启命令执行失败：${result.stderr || result.stdout}`);
    }
  }

  async healthCheck(config: HealthCheckConfig, signal?: AbortSignal): Promise<void> {
    throwIfCancelled(signal);
    if (!config.enabled) return;
    if (!config.url?.trim()) throw new UserFacingError('health-check-config', '启用健康检查时必须填写 URL');
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(config.url);
    } catch {
      throw new UserFacingError('health-check-config', '健康检查 URL 无效');
    }
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      throw new UserFacingError('health-check-config', '健康检查 URL 只允许 HTTP 或 HTTPS');
    }
    const timeoutMs = Math.max(1, config.timeoutMs);
    const deadline = Date.now() + timeoutMs;
    let lastFailure: Error | undefined;
    while (Date.now() < deadline) {
      throwIfCancelled(signal);
      const remaining = Math.max(1, deadline - Date.now());
      const controller = new AbortController();
      const abort = (): void => controller.abort();
      const timeout = setTimeout(() => controller.abort(), remaining);
      signal?.addEventListener('abort', abort, { once: true });
      try {
        const response = await fetch(parsedUrl, { signal: controller.signal, redirect: 'manual' });
        throwIfCancelled(signal);
        if (response.status === config.expectedStatus) return;
        lastFailure = new Error(`健康检查返回 HTTP ${response.status}，预期 ${config.expectedStatus}`);
      } catch (error) {
        if (signal?.aborted) throwIfCancelled(signal);
        if (error instanceof Error && error.name === 'AbortError') {
          lastFailure = new Error(`健康检查超时（${timeoutMs}ms）`);
        } else if (error instanceof Error) {
          lastFailure = error;
        } else {
          lastFailure = new Error(String(error));
        }
      } finally {
        clearTimeout(timeout);
        signal?.removeEventListener('abort', abort);
      }
      if (Date.now() >= deadline) break;
      await waitForRetry(Math.min(250, Math.max(1, deadline - Date.now())), signal);
    }
    throw lastFailure || new Error(`健康检查超时（${timeoutMs}ms）`);
  }

  /**
   * 发布成功（健康检查通过）后写入 current 指针：所有策略统一记录当前线上版本，
   * 供「发布内容预览」读取。原子写（.part → mv），失败由调用方决定是否忽略。
   */
  async writeCurrentDeployment(
    connection: SshConnection,
    remotePath: string,
    info: { releaseId: string; commit?: string; branch?: string; artifactSha256?: string; strategy?: string },
    signal?: AbortSignal,
  ): Promise<void> {
    const pointerPath = `${resolveControlRootPath(assertSafeRemotePath(remotePath))}/manifests/current.json`;
    const payload: CurrentDeploymentPointer = {
      pointerVersion: CURRENT_POINTER_VERSION,
      releaseId: info.releaseId,
      commit: info.commit,
      branch: info.branch,
      artifactSha256: info.artifactSha256,
      strategy: info.strategy,
      deployedAt: new Date().toISOString(),
    };
    const partPath = `${pointerPath}.part`;
    await connection.writeFile(partPath, `${JSON.stringify(payload, null, 2)}\n`, signal);
    const result = await connection.exec(`mv -f -- ${shellQuote(partPath)} ${shellQuote(pointerPath)}`, signal);
    if (result.code !== 0) throw new Error(result.stderr || result.stdout || '当前版本指针重命名失败');
  }

  /** 读取 current 指针；文件缺失或内容无效时返回 undefined，供预览降级展示，绝不抛错。 */
  async readCurrentDeployment(connection: SshConnection, remotePath: string, signal?: AbortSignal): Promise<RemoteCurrentDeployment | undefined> {
    const pointerPath = `${resolveControlRootPath(assertSafeRemotePath(remotePath))}/manifests/current.json`;
    const result = await connection.exec(`cat -- ${shellQuote(pointerPath)}`, signal);
    if (result.code !== 0) return undefined;
    try {
      const parsed = JSON.parse(result.stdout) as Partial<CurrentDeploymentPointer>;
      if (typeof parsed.releaseId !== 'string' || !parsed.releaseId) return undefined;
      return {
        releaseId: parsed.releaseId,
        commit: typeof parsed.commit === 'string' ? parsed.commit : undefined,
        branch: typeof parsed.branch === 'string' ? parsed.branch : undefined,
        deployedAt: typeof parsed.deployedAt === 'string' ? parsed.deployedAt : undefined,
      };
    } catch {
      return undefined;
    }
  }
}

async function cleanupIncoming(connection: SshConnection, paths: string[], lockPath?: string, lockOwner?: string): Promise<void> {
  const command = `for p in ${paths.map(shellQuote).join(' ')}; do if [ -e "$p" ] || [ -L "$p" ]; then rm -rf -- "$p"; fi; done`
    + (lockPath && lockOwner
      ? `\nlock=${shellQuote(lockPath)}\nowner=${shellQuote(lockOwner)}\nif [ -f "$lock/owner" ] && [ "$(cat "$lock/owner")" = "$owner" ]; then rm -rf -- "$lock"; fi`
      : '');
  const result = await connection.exec(command);
  if (result.code !== 0) throw new Error(result.stderr || result.stdout || 'remote cleanup failed');
}

async function writeManifest(
  connection: SshConnection,
  manifestPath: string,
  manifest: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<void> {
  await connection.writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, signal);
}

async function writeStateManifest(connection: SshConnection, state: RemoteDeploymentState): Promise<void> {
  if (!state.manifestPath) return;
  await writeManifest(connection, state.manifestPath, {
    manifestVersion: 1,
    releaseId: state.releaseId,
    artifactSha256: state.artifactSha256,
    strategy: state.strategy,
    commit: state.commit,
    branch: state.branch,
    targetPath: state.targetPath,
    packagePath: state.packagePath,
    checksumPath: state.checksumPath,
    packageRootPath: state.packageRootPath,
    stagePath: state.stagePath,
    backupPath: state.backupPath,
    releasePath: state.releasePath,
    lockPath: state.lockPath,
    lockOwner: state.lockOwner,
    phase: state.phase,
    activated: Boolean(state.activated),
    targetMutationStarted: Boolean(state.targetMutationStarted),
    targetExisted: state.targetExisted,
    requiredFile: state.requiredFile,
    requiredFiles: state.requiredFiles,
    releaseReused: Boolean(state.releaseReused),
  });
}

function manifestForPreparedState(state: RemoteDeploymentState): Record<string, unknown> {
  return {
    manifestVersion: 1,
    releaseId: state.releaseId,
    artifactSha256: state.artifactSha256,
    strategy: state.strategy,
    commit: state.commit,
    branch: state.branch,
    targetPath: state.targetPath,
    packagePath: state.packagePath,
    checksumPath: state.checksumPath,
    packageRootPath: state.packageRootPath,
    stagePath: state.stagePath,
    backupPath: state.backupPath,
    releasePath: state.releasePath,
    lockPath: state.lockPath,
    lockOwner: state.lockOwner,
    phase: state.phase,
    targetExisted: state.targetExisted,
    requiredFile: state.requiredFile,
    requiredFiles: state.requiredFiles,
    releaseReused: Boolean(state.releaseReused),
  };
}

async function releaseRemoteLock(connection: SshConnection, lockPath: string, lockOwner: string): Promise<void> {
  const lock = shellQuote(lockPath);
  const owner = shellQuote(lockOwner);
  const result = await connection.exec(`set -eu
lock=${lock}
owner=${owner}
if [ -f "$lock/owner" ] && [ "$(cat "$lock/owner")" = "$owner" ]; then rm -rf -- "$lock"; fi
printf 'FE_DEPLOYER_LOCK_RELEASED\\n'`);
  if (result.code !== 0) throw new Error(`远程锁释放失败：${result.stderr || result.stdout}`);
}

function throwIfCancelled(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new UserFacingError('cancelled', '操作已取消');
}

/**
 * 锁占用超过该时长且没有活跃发布流程时，视为疑似陈旧锁：
 * 正常发布从拿锁到释放通常远小于 30 分钟（包含上传和构建产物传输）。
 */
const STALE_LOCK_AGE_SECONDS = 30 * 60;

export function buildLockHeldMessage(preflightOutput: string, controlRootPath: string): string {
  const holder = /^FE_DEPLOYER_LOCK_OWNER (.+)$/m.exec(preflightOutput)?.[1]?.trim();
  const ageLine = /^FE_DEPLOYER_LOCK_AGE (-?\d+)$/m.exec(preflightOutput)?.[1];
  const ageSeconds = ageLine !== undefined ? Number(ageLine) : undefined;
  const details: string[] = [];
  if (holder) details.push(`锁持有者：${holder}`);
  if (ageSeconds !== undefined && Number.isFinite(ageSeconds) && ageSeconds >= 0) details.push(`已占用 ${formatLockAge(ageSeconds)}`);
  const staleHint = ageSeconds !== undefined && ageSeconds >= STALE_LOCK_AGE_SECONDS
    ? `占用时长已超过 ${Math.round(STALE_LOCK_AGE_SECONDS / 60)} 分钟，很可能是上次发布中断留下的陈旧锁；请先确认没有其他发布正在进行（可查看 ${controlRootPath}/manifests 中的 phase），再手动删除锁目录 ${controlRootPath}/lock 后重试`
    : '请确认没有另一个 FE Deployer 正在向同一目标发布，稍后重试';
  return ['远程发布目标已有另一个 FE Deployer 发布任务占用', ...details, staleHint].join('，');
}

function formatLockAge(seconds: number): string {
  if (seconds < 60) return `${seconds} 秒`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`;
  return `${Math.floor(seconds / 3600)} 小时 ${Math.floor((seconds % 3600) / 60)} 分`;
}

function isTransportError(error: unknown): boolean {
  return !(error instanceof UserFacingError) || error.code === 'ssh-connection' || error.code === 'ssh-channel';
}

function waitForRetry(delayMs: number, signal?: AbortSignal): Promise<void> {
  throwIfCancelled(signal);
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => finish(resolve), delayMs);
    const abort = (): void => finish(() => reject(new UserFacingError('cancelled', '操作已取消')));
    const finish = (callback: () => void): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      callback();
    };
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
  });
}

export {
  buildDeployScript,
  buildPrepareScript,
  buildPreflightScript,
  buildFinalizeScript,
  buildMergePrepareScript,
  buildMergeActivateScript,
  buildRollbackScript,
  buildVersionedDeployScript,
  buildRetentionScript,
  shellQuote,
};
