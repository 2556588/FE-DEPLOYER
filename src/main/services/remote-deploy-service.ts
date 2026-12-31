import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { ArtifactInfo, DeploymentConfig, HealthCheckConfig, RemoteCurrentDeployment, RemoteReleaseInfo, RemoteReleasesResult, ServerConfig } from '../../shared/config-types';
import { UserFacingError, errorMessage } from '../../shared/errors';
import { assertSafeRelativePath, assertSafeRemotePath } from '../../shared/path-utils';
import type { SshConnection } from './ssh-service';
import {
  buildActivateScript,
  buildDeployScript,
  buildFinalizeScript,
  buildInplaceExtractScript,
  buildInplaceRetentionScript,
  buildListReleasesScript,
  buildInplaceRollbackScript,
  buildMergeActivateScript,
  buildMergePrepareScript,
  buildPreflightScript,
  buildPrepareScript,
  buildRetentionScript,
  buildRollbackScript,
  buildRollbackToReleaseScript,
  buildVersionedActivateScript,
  buildVersionedDeployScript,
  buildVersionedPrepareScript,
  RELEASE_LIST_MARKERS,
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
  releaseNotes?: string;
}

/** 远端控制目录中记录当前线上版本的指针文件内容。 */
interface CurrentDeploymentPointer {
  pointerVersion: number;
  releaseId: string;
  commit?: string;
  branch?: string;
  artifactSha256?: string;
  strategy?: string;
  releaseNotes?: string;
  deployedAt: string;
}

const CURRENT_POINTER_VERSION = 1;

/** 合并去重健康检查 URL（url + urls，按顺序去重、去空白）；URL 必须是合法 http/https。 */
export function normalizeHealthCheckUrls(config: HealthCheckConfig): string[] {
  const candidates = [config.url ?? '', ...(config.urls ?? [])].map((item) => item.trim()).filter(Boolean);
  const seen = new Set<string>();
  const urls: string[] = [];
  for (const candidate of candidates) {
    let parsed: URL;
    try {
      parsed = new URL(candidate);
    } catch {
      throw new UserFacingError('health-check-config', `健康检查 URL 无效：${candidate}`);
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new UserFacingError('health-check-config', `健康检查 URL 只允许 HTTP 或 HTTPS：${candidate}`);
    }
    if (!seen.has(candidate)) {
      seen.add(candidate);
      urls.push(candidate);
    }
  }
  return urls;
}

/** 编译健康检查响应正则（忽略首尾空白）；空值返回 undefined，非法正则抛 health-check-config。 */
export function compileHealthCheckPattern(pattern: string | undefined): RegExp | undefined {
  const source = pattern?.trim();
  if (!source) return undefined;
  try {
    return new RegExp(source, 'u');
  } catch {
    throw new UserFacingError('health-check-config', `健康检查响应正则无效：${source}`);
  }
}

/** 校验响应体关键字与正则；通过返回 undefined，失败返回描述原因的错误（含重试语义）。 */
async function checkHealthResponseBody(
  response: { text(): Promise<string> },
  config: HealthCheckConfig,
  regex: RegExp | undefined,
): Promise<Error | undefined> {
  if (!config.keywords?.length && !regex) return undefined;
  const body = await response.text();
  const missing = (config.keywords ?? []).filter((keyword) => !body.includes(keyword));
  if (missing.length) return new Error(`响应缺少关键字：${missing.join('、')}`);
  if (regex && !regex.test(body)) return new Error(`响应未匹配正则：${config.pattern}`);
  return undefined;
}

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
  /** 发布排除文件（相对产物目录根）；replace/atomic 策略在解压后从旧版本复制回这些文件。 */
  excludeFiles?: string[];
  /** 解压后的发布内容体积（字节，产物目录未压缩大小）；用于上传前磁盘空间预检，缺省按发布包大小 2 倍估算。 */
  extractedSizeBytes?: number;
  commit?: string;
  branch?: string;
  releaseNotes?: string;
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
    const excludeFiles = (options.excludeFiles ?? []).map((file) => file.trim()).filter(Boolean)
      .map((file) => assertSafeRelativePath(file, '发布排除文件'));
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
      releaseNotes: options.releaseNotes,
    };
    if (options.deployment.strategy === 'merge') state.backupPath = backupPath;
    let releaseReused = false;
    let lockAcquired = false;
    // 磁盘预检需求：上传包与解压内容会同时存在于同一文件系统，二者之和加 10% 余量。
    const extractedBytes = options.extractedSizeBytes && options.extractedSizeBytes > 0
      ? options.extractedSizeBytes
      : options.artifact.sizeBytes * 2;
    const requiredFreeBytes = Math.ceil((options.artifact.sizeBytes + extractedBytes) * 1.1);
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
        requiredFreeBytes,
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
        const diskMatch = /FE_DEPLOYER_DISK_INSUFFICIENT (\d+) (\d+)/u.exec(`${preflight.stdout}\n${preflight.stderr}`);
        if (diskMatch) {
          throw new UserFacingError('remote-disk-insufficient', `远端磁盘空间不足：发布目录所在文件系统可用约 ${formatBytes(Number(diskMatch[1]) * 1024)}，本次发布约需 ${formatBytes(Number(diskMatch[2]) * 1024)}（上传包 + 解压）。请清理控制目录中的旧版本或调低保留数量后重试`);
        }
        throw new Error(`远程临时目录检查失败：${preflight.stderr || preflight.stdout}`);
      }
      lockAcquired = true;
      state.targetExisted = preflight.stdout.includes('FE_DEPLOYER_TARGET_EXISTS');
      releaseReused = preflight.stdout.includes('FE_DEPLOYER_RELEASE_EXISTS');
      const diskFreeKb = parseDiskFreeKb(preflight.stdout);
      if (diskFreeKb !== undefined) {
        options.onMessage?.(`远端可用空间约 ${formatBytes(diskFreeKb * 1024)}，本次发布约需 ${formatBytes(requiredFreeBytes)}`);
      }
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
        const prepared = { ...state, releaseReused, phase: 'prepared' as const };
        await writeManifest(options.connection, manifestPath, manifestForPreparedState(prepared), options.signal);
        return prepared;
      }

      const script = versioned && releaseRootPath && releasePath
          ? buildVersionedPrepareScript({ packagePath, checksumPath, stagePath: stagePath || '', releasePath, releaseId: safeRelease, artifactSha256: options.artifact.sha256, requiredFile, requiredFiles, releaseReused, preserve: excludeFiles.length ? { sourcePath: targetPath, files: excludeFiles } : undefined })
            : options.deployment.strategy === 'merge'
            ? buildMergePrepareScript({ packagePath, checksumPath, stagePath: stagePath || '', targetPath, requiredFile, requiredFiles })
          : buildPrepareScript({ packagePath, checksumPath, stagePath: stagePath || '', requiredFile, requiredFiles, preserve: excludeFiles.length ? { sourcePath: targetPath, files: excludeFiles } : undefined });
      const result = await options.connection.exec(script, options.signal);
      if (result.code !== 0) throw new Error(`远程校验或解压失败：${result.stderr || result.stdout}`);
      for (const line of result.stdout.split('\n')) {
        if (line.startsWith('FE_DEPLOYER_PRESERVE_MISSING ')) {
          options.onMessage?.(`提示：远端没有旧文件「${line.slice('FE_DEPLOYER_PRESERVE_MISSING '.length)}」可保留（首次发布或此前未上传过），发布目录中将不存在该文件`);
        }
      }
      const prepared = { ...state, releaseReused, phase: 'prepared' as const };
      await writeManifest(options.connection, manifestPath, manifestForPreparedState(prepared), options.signal);
      return prepared;
    } catch (error) {
      // prepare 阶段只上传/校验/解压到 stage 或版本目录，绝不改动发布目录本身；
      // 已开始的 inplace 叠加解压由 activate 负责标记并报告部分成功。
      const cleanupPaths = [uploadPackagePath, uploadChecksumPath, packagePath, checksumPath];
      if (stagePath) cleanupPaths.push(stagePath);
      if (versioned && releasePath && !releaseReused) cleanupPaths.push(releasePath);
      if (lockAcquired) {
        await cleanupIncoming(options.connection, cleanupPaths, lockPath, lockOwner).catch(() => undefined);
      }
      const failedState = { ...state, releaseReused };
      if (options.signal?.aborted) throw new RemoteDeploymentCancelledError(failedState);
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
      ? `lock=${shellQuote(state.lockPath)}\nowner=${shellQuote(state.lockOwner)}\nif [ -f "$lock/owner" ] && [ "$(cat "$lock/owner")" = "$owner" ]; then rm -rf -- "$lock"; fi`
      : '';
    // 三段脚本必须逐行拼接：直接模板串接会把下一段开头粘到上一段末尾
    // （曾导致 `...; doneset -eu` 使 bash 报 unexpected end of file，
    // 锁释放整条未执行，每次成功的 inplace 发布都留下陈旧锁）。
    const command = [cleanup, retention, lockRelease].filter(Boolean).join('\n');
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
    const urls = normalizeHealthCheckUrls(config);
    if (!urls.length) throw new UserFacingError('health-check-config', '启用健康检查时必须填写 URL');
    const regex = compileHealthCheckPattern(config.pattern);
    for (const [index, url] of urls.entries()) {
      try {
        await this.checkHealthUrl(url, config, regex, signal);
      } catch (error) {
        const detail = errorMessage(error);
        throw new UserFacingError('health-check-failed', urls.length > 1 ? `健康检查失败（第 ${index + 1} 个 URL：${url}）：${detail}` : detail);
      }
    }
  }

  /** 单个 URL 的健康检查：在超时预算内重试，直到状态码、关键字与正则全部通过。 */
  private async checkHealthUrl(url: string, config: HealthCheckConfig, regex: RegExp | undefined, signal?: AbortSignal): Promise<void> {
    const parsedUrl = new URL(url);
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
        if (response.status === config.expectedStatus) {
          const bodyFailure = await checkHealthResponseBody(response, config, regex);
          if (!bodyFailure) return;
          lastFailure = bodyFailure;
        } else {
          lastFailure = new Error(`健康检查返回 HTTP ${response.status}，预期 ${config.expectedStatus}`);
        }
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
    info: { releaseId: string; commit?: string; branch?: string; artifactSha256?: string; strategy?: string; releaseNotes?: string },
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
      releaseNotes: info.releaseNotes,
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
        releaseNotes: typeof parsed.releaseNotes === 'string' ? parsed.releaseNotes : undefined,
      };
    } catch {
      return undefined;
    }
  }

  /**
   * 列出远端保留的历史版本（一键回滚数据源）。versioned=版本目录+符号链接；
   * inplace=保留的历史包（叠加解压回滚）；none=远端没有可回滚内容。
   * 连接或权限异常则抛出由调用方展示。
   */
  async listRemoteDeployments(connection: SshConnection, remotePath: string, signal?: AbortSignal): Promise<RemoteReleasesResult> {
    const targetPath = assertSafeRemotePath(remotePath);
    const controlRootPath = resolveControlRootPath(targetPath);
    const result = await connection.exec(buildListReleasesScript({ targetPath, controlRootPath }), signal);
    if (result.code !== 0) {
      throw new UserFacingError('remote-releases-failed', `读取远端历史版本失败：${result.stderr || result.stdout}`);
    }
    return parseReleasesOutput(result.stdout);
  }

  /**
   * 一键回滚到指定历史版本：
   * - kind=release：持锁原子切换 target 符号链接；
   * - kind=package：持锁校验历史包 SHA-256 后叠加解压回发布目录（原地解压语义）。
   * 成功后把该版本的 commit/branch 写回 current 指针。
   */
  async rollbackToRelease(
    connection: SshConnection,
    remotePath: string,
    targetReleaseId: string,
    options: { kind: 'release' | 'package'; requiredFile?: string; requiredFiles?: string[]; signal?: AbortSignal },
  ): Promise<void> {
    if (!/^[a-zA-Z0-9._-]{1,300}$/u.test(targetReleaseId)) {
      throw new UserFacingError('rollback-invalid', '目标版本标识无效，已拒绝回滚');
    }
    const targetPath = assertSafeRemotePath(remotePath);
    const controlRootPath = resolveControlRootPath(targetPath);
    if (options.kind === 'package') {
      if (!targetReleaseId.startsWith('fe-deployer-')) {
        throw new UserFacingError('rollback-invalid', '原地回滚的目标必须是保留的历史包（fe-deployer-*.tar.gz）');
      }
      const packagePath = `${controlRootPath}/packages/${targetReleaseId}.tar.gz`;
      const lockOwner = `rollback-${Date.now()}-${randomUUID().slice(0, 8)}`;
      const result = await connection.exec(buildInplaceRollbackScript({
        targetPath,
        packagePath,
        lockPath: `${controlRootPath}/lock`,
        lockOwner,
        requiredFile: options.requiredFile || 'index.html',
        requiredFiles: options.requiredFiles,
      }), options.signal);
      // 通道关闭时退出码未知：解压可能已部分生效，绝不能按失败/成功任一侧静默继续或改写指针。
      if (result.code === null) this.throwRollbackUncertain();
      if (result.code !== 0) this.throwRollbackFailure(result);
      // 历史包名 = fe-deployer-<releaseId>-<时间戳>，manifest 按剥离时间戳后的 releaseId 记录。
      const manifestId = targetReleaseId.replace(/^fe-deployer-/u, '').replace(/-\d{13}$/u, '');
      await this.writePointerFromManifest(connection, remotePath, manifestId, options.signal);
      return;
    }
    const releasePath = `${controlRootPath}/releases/${targetReleaseId}`;
    const lockOwner = `rollback-${Date.now()}-${randomUUID().slice(0, 8)}`;
    const result = await connection.exec(buildRollbackToReleaseScript({
      targetPath,
      releasePath,
      lockPath: `${controlRootPath}/lock`,
      lockOwner,
      requiredFile: options.requiredFile || 'index.html',
      requiredFiles: options.requiredFiles,
    }), options.signal);
    if (result.code === null) this.throwRollbackUncertain();
    if (result.code !== 0) this.throwRollbackFailure(result);
    await this.writePointerFromManifest(connection, remotePath, targetReleaseId, options.signal);
  }

  private throwRollbackUncertain(): never {
    throw new UserFacingError('rollback-uncertain', '远程回滚命令通道在切换过程中关闭，远端当前版本无法确认；未改写线上版本指针，请重新打开发布历史核对远端状态后再操作');
  }

  private throwRollbackFailure(result: { code: number | null; stdout: string; stderr: string }): never {
  const output = `${result.stdout}\n${result.stderr}`;
  if (output.includes('REMOTE_LOCK_HELD')) {
    throw new UserFacingError('remote-lock-held', '远端发布锁被占用，可能有另一个发布任务正在进行，请稍后再试回滚');
  }
  if (output.includes('REMOTE_TARGET_NOT_SYMLINK')) {
    throw new UserFacingError('rollback-not-versioned', '远程发布目录不是版本化符号链接，无法按版本目录方式回滚');
  }
  if (output.includes('REMOTE_ALREADY_ACTIVE')) {
    throw new UserFacingError('rollback-already-active', '该版本已经是当前线上版本，无需回滚');
  }
  throw new UserFacingError('rollback-failed', `远程回滚失败：${result.stderr || result.stdout}`);
}

  /** 回滚切换成功后，从该版本的 manifest 读回 commit/branch/说明并写入 current 指针；manifest 缺失则只写 releaseId。 */
  private async writePointerFromManifest(connection: SshConnection, remotePath: string, targetReleaseId: string, signal?: AbortSignal): Promise<void> {
    const controlRootPath = resolveControlRootPath(assertSafeRemotePath(remotePath));
    let commit: string | undefined;
    let branch: string | undefined;
    let releaseNotes: string | undefined;
    try {
      const manifest = await connection.exec(`cat -- ${shellQuote(`${controlRootPath}/manifests/${targetReleaseId}.json`)}`, signal);
      const parsed = JSON.parse(manifest.stdout) as { commit?: unknown; branch?: unknown; releaseNotes?: unknown };
      if (typeof parsed.commit === 'string') commit = parsed.commit;
      if (typeof parsed.branch === 'string') branch = parsed.branch;
      if (typeof parsed.releaseNotes === 'string') releaseNotes = parsed.releaseNotes;
    } catch {
      // manifest 缺失或损坏时不阻塞回滚，指针只记录 releaseId。
    }
    await this.writeCurrentDeployment(connection, remotePath, {
      releaseId: targetReleaseId,
      commit,
      branch,
      releaseNotes,
    }, signal);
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
    releaseNotes: state.releaseNotes,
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
    releaseNotes: state.releaseNotes,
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

/** 从 preflight 输出解析远端可用空间（KB）；标记缺失或数值非法返回 undefined。 */
export function parseDiskFreeKb(stdout: string): number | undefined {
  const match = /^FE_DEPLOYER_DISK_FREE (\d+)$/mu.exec(stdout);
  if (!match) return undefined;
  const value = Number(match[1]);
  return Number.isFinite(value) ? value : undefined;
}

/** 字节的人可读格式：不足 1 MB 用 KB 展示，其余用 MB/GB，保留一位小数。 */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 KB';
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  const mb = bytes / (1024 * 1024);
  if (mb < 1024) return `${mb.toFixed(1)} MB`;
  return `${(mb / 1024).toFixed(2)} GB`;
}

/** 解析 listReleases 脚本输出：模式、激活版本、current 指针、各版本 manifest、版本/历史包行。 */
function parseReleasesOutput(stdout: string): RemoteReleasesResult {
  const markers = RELEASE_LIST_MARKERS;
  let mode: 'versioned' | 'inplace' | 'none' = 'none';
  let activeReleaseId: string | undefined;
  let current: RemoteCurrentDeployment | undefined;
  const manifests = new Map<string, { commit?: string; branch?: string; releaseNotes?: string }>();
  const releases: RemoteReleaseInfo[] = [];
  let section: 'none' | 'current' | 'manifest' = 'none';
  let manifestId = '';
  let buffer = '';
  let inRows = false;
  for (const line of stdout.split('\n')) {
    if (line.startsWith(`${markers.mode} `)) {
      const parsedMode = line.slice(markers.mode.length + 1).trim();
      mode = parsedMode === 'versioned' || parsedMode === 'inplace' ? parsedMode : 'none';
      continue;
    }
    if (line.startsWith(`${markers.active} `)) {
      activeReleaseId = line.slice(markers.active.length + 1).trim() || undefined;
      continue;
    }
    if (line.startsWith(markers.currentBegin)) {
      section = 'current';
      buffer = '';
      continue;
    }
    if (line.startsWith(markers.manifestBegin)) {
      manifestId = line.slice(markers.manifestBegin.length + 1).trim();
      section = 'manifest';
      buffer = '';
      continue;
    }
    if (line.startsWith(markers.currentEnd)) {
      const parsed = tryParsePointer(buffer);
      if (parsed) current = parsed;
      section = 'none';
      buffer = '';
      continue;
    }
    if (line.startsWith(markers.manifestEnd)) {
      try {
        const parsed = JSON.parse(buffer) as { commit?: unknown; branch?: unknown; releaseNotes?: unknown };
        manifests.set(manifestId, {
          commit: typeof parsed.commit === 'string' ? parsed.commit : undefined,
          branch: typeof parsed.branch === 'string' ? parsed.branch : undefined,
          releaseNotes: typeof parsed.releaseNotes === 'string' ? parsed.releaseNotes : undefined,
        });
      } catch {
        // 单个 manifest 损坏不影响其它版本展示。
      }
      section = 'none';
      buffer = '';
      continue;
    }
    if (line.startsWith(markers.rowsBegin)) {
      inRows = true;
      continue;
    }
    if (line.startsWith(markers.rowsEnd)) {
      inRows = false;
      continue;
    }
    if (section === 'current' || section === 'manifest') {
      buffer += `${line}\n`;
      continue;
    }
    if (inRows) {
      const [name, mtime, sha] = line.split('\t');
      if (!name) continue;
      const meta = manifests.get(name) ?? manifests.get(stripPackageTimestamp(name));
      releases.push({
        releaseId: name,
        kind: mode === 'inplace' ? 'package' : 'release',
        active: activeReleaseId === name || (mode === 'inplace' && current?.releaseId === stripPackageTimestamp(name)),
        mtime: Number(mtime) > 0 ? Number(mtime) : undefined,
        sha256: sha || undefined,
        commit: meta?.commit,
        branch: meta?.branch,
        releaseNotes: meta?.releaseNotes,
      });
    }
  }
  releases.sort((a, b) => (b.mtime ?? 0) - (a.mtime ?? 0));
  return {
    mode,
    versioned: mode !== 'none',
    activeReleaseId,
    current,
    releases,
  };
}

/** 原地历史包名 fe-deployer-<releaseId>-<13位时间戳> → manifest 使用的 releaseId。 */
function stripPackageTimestamp(packageStem: string): string {
  return packageStem.replace(/^fe-deployer-/u, '').replace(/-\d{13}$/u, '');
}

function tryParsePointer(content: string): RemoteCurrentDeployment | undefined {
  try {
    const parsed = JSON.parse(content) as Partial<CurrentDeploymentPointer>;
    if (typeof parsed.releaseId !== 'string' || !parsed.releaseId) return undefined;
    return {
      releaseId: parsed.releaseId,
      commit: typeof parsed.commit === 'string' ? parsed.commit : undefined,
      branch: typeof parsed.branch === 'string' ? parsed.branch : undefined,
      deployedAt: typeof parsed.deployedAt === 'string' ? parsed.deployedAt : undefined,
      releaseNotes: typeof parsed.releaseNotes === 'string' ? parsed.releaseNotes : undefined,
    };
  } catch {
    return undefined;
  }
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
