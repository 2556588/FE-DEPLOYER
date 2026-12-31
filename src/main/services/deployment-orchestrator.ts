import { promises as fs } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type {
  DeployProgress,
  DeployPhase,
  DeploymentMetrics,
  DeploymentResult,
  GitSessionState,
  RuntimeDeployConfig,
  RecoverySession,
  StoredDeployConfig,
} from '../../shared/config-types';
import { assertSafeRelativePath, assertSafeRemotePath, resolveInside } from '../../shared/path-utils';
import { errorMessage, UserFacingError } from '../../shared/errors';
import { resolveNextjsOutputMode } from '../../shared/config-schema';
import { validateExcludeFiles } from '../../shared/deploy-environments';
import { ArchiveService } from './archive-service';
import { BuildService, createArtifactReleaseId, createReleaseId, removeTree, type ArtifactPreparation } from './build-service';
import { GitService } from './git-service';
import { RecoveryService } from './recovery-service';
import { defaultResourceLockService, type ResourceLockService } from './resource-lock';
import { DeploymentHistoryService } from './deployment-history';
import {
  RemoteDeployService,
  RemoteDeploymentCancelledError,
  RemoteInplaceDeploymentError,
  RemoteDeploymentUncertainError,
  type RemoteDeploymentState,
} from './remote-deploy-service';
import { SshService, type SshConnection } from './ssh-service';

export interface OrchestratorDependencies {
  git?: GitService;
  build?: BuildService;
  archive?: ArchiveService;
  ssh?: SshService;
  remote?: RemoteDeployService;
  recovery: RecoveryService;
  workDirectory: string;
  resourceLocks?: ResourceLockService;
  history?: DeploymentHistoryService;
}

export interface DeployExecutionOptions {
  runtime: RuntimeDeployConfig;
  signal?: AbortSignal;
  trustUnknownHost?: boolean;
  /** 用户手填的更新说明，写入远端 manifest 与本地发布历史。 */
  releaseNotes?: string;
  /** 本次发布使用的配置；写入发布结果与本地历史，供历史面板按配置回查。 */
  config?: { id: string; name: string };
  /** 本次发布使用的环境（单配置多环境）；缺省为默认环境，仅随结果与历史记录展示。 */
  environment?: { id?: string; name?: string };
  /**
   * 一次性跳过构建：不切分支、不装依赖、不执行构建命令，
   * 直接校验并打包项目里现有的构建产物发布；仅在本次任务生效，不写入配置。
   */
  skipBuild?: boolean;
  /** 批次复用：直接使用本批次已构建的发布包，跳过本地构建阶段（仅 executeBatch 内部使用）。 */
  preparedArtifact?: PreparedBatchArtifact;
  /** 批次模式下的会话目录覆盖（默认按项目/工作目录推导）。 */
  sessionDirectory?: string;
  /** 保留会话目录（批次模式下组内首个环境的归档需存活到批次结束，由批次统一清理）。 */
  preserveSessionDirectory?: boolean;
  onProgress?: (progress: DeployProgress) => void;
}

type BatchArchive = Awaited<ReturnType<ArchiveService['create']>>;

/** 同源组内首个环境构建产出的发布包上下文，供组内后续环境复用。 */
export interface PreparedBatchArtifact {
  archive: BatchArchive;
  releaseId: string;
  branch?: string;
  commit?: string;
}

/** 批次发布中的单个环境执行项。 */
export interface BatchDeployItem {
  runtime: RuntimeDeployConfig;
  trustUnknownHost?: boolean;
  releaseNotes?: string;
  environment?: { id?: string; name?: string };
  onProgress?: (progress: DeployProgress) => void;
}

export interface BatchDeployOptions {
  signal?: AbortSignal;
  configId: string;
  configName: string;
  skipBuild?: boolean;
}

interface ExecuteOutcome {
  result: DeploymentResult;
  /** 本批次产生的归档（同源复用的判断依据）：本地打包阶段完成后存在。 */
  archive?: BatchArchive;
}

interface BuildOutcome {
  artifact: BatchArchive;
  actualReleaseId: string;
  branch?: string;
  commit?: string;
  artifactBytes: number;
  dependencyCacheHit?: boolean;
  gitAvailable: boolean;
  excludeFiles: string[];
  state?: GitSessionState;
  journal?: RecoverySession;
  preparation?: ArtifactPreparation;
  branchSwitched: boolean;
}

/** 本地构建阶段的失败：携带阶段内已产生的部分恢复状态，交由外层统一回滚与恢复。 */
class BuildPhaseFailure extends Error {
  constructor(
    readonly partial: Pick<BuildOutcome, 'state' | 'journal' | 'preparation' | 'branchSwitched'>,
    readonly underlying: unknown,
  ) {
    super('build phase failed');
  }
}

/** 事件日志截断采集（沿用 execute 的 300 条 / 256KB 上限），供发布历史展示过程日志。 */
function captureEvents(onProgress?: (progress: DeployProgress) => void): { events: string[]; onProgress: (progress: DeployProgress) => void } {
  const events: string[] = [];
  let eventBytes = 0;
  return {
    events,
    onProgress: (progress) => {
      const event = `[${progress.phase}] ${progress.message}`.slice(-4096);
      events.push(event);
      eventBytes += Buffer.byteLength(event);
      while (events.length > 300 || eventBytes > 256 * 1024) {
        const removed = events.shift();
        if (removed === undefined) break;
        eventBytes -= Buffer.byteLength(removed);
      }
      onProgress?.(progress);
    },
  };
}

/** 稳定的 JSON 序列化（键排序、忽略 undefined 值），用于同源分组比较。 */
function stableStringify(value: unknown): string {
  if (value === undefined) return 'null';
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableStringify(item)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export class DeploymentOrchestrator {
  private readonly git: GitService;
  private readonly build: BuildService;
  private readonly archive: ArchiveService;
  private readonly ssh: SshService;
  private readonly remote: RemoteDeployService;
  private readonly resourceLocks: ResourceLockService;

  constructor(private readonly dependencies: OrchestratorDependencies) {
    this.git = dependencies.git || new GitService();
    this.build = dependencies.build || new BuildService();
    this.archive = dependencies.archive || new ArchiveService();
    this.ssh = dependencies.ssh || new SshService();
    this.remote = dependencies.remote || new RemoteDeployService();
    this.resourceLocks = dependencies.resourceLocks || defaultResourceLockService;
  }

  async execute(options: DeployExecutionOptions): Promise<DeploymentResult> {
    const config = options.runtime.config;
    const projectKey = `project:${path.resolve(config.project.directory)}`;
    const remoteKey = `remote:${config.server.host.trim().toLowerCase()}:${config.server.port}:${config.server.remotePath}`;
    const resourceLock = this.resourceLocks.acquire([projectKey, remoteKey]);
    try {
      const captured = captureEvents(options.onProgress);
      const { result } = await this.executeUnlocked({ ...options, onProgress: captured.onProgress });
      if (this.dependencies.history) await this.dependencies.history.record(result, new Date(), captured.events).catch(() => undefined);
      return result;
    } finally {
      resourceLock.release();
    }
  }

  /**
   * 批次发布：多个环境串行执行，生效源码配置相同的环境共享一次构建
   * （组内首个环境完整构建，其余环境复用同一份发布包直接远端部署）。
   * 组内首个环境在归档产生前失败（如编译错误）时，同源后续环境直接记为失败并继续下一组。
   */
  async executeBatch(items: BatchDeployItem[], options: BatchDeployOptions): Promise<DeploymentResult[]> {
    if (!items.length) return [];
    const firstConfig = items[0]!.runtime.config;
    const projectKey = `project:${path.resolve(firstConfig.project.directory)}`;
    const remoteKeys = [...new Set(items.map((item) => `remote:${item.runtime.config.server.host.trim().toLowerCase()}:${item.runtime.config.server.port}:${item.runtime.config.server.remotePath}`))];
    const resourceLock = this.resourceLocks.acquire([projectKey, ...remoteKeys]);
    const batchDirectory = path.join(resolveSessionRoot(firstConfig.project.directory, this.dependencies.workDirectory), randomUUID());
    try {
      await fs.mkdir(batchDirectory, { recursive: true });
    } catch (error) {
      resourceLock.release();
      throw error;
    }
    const results: DeploymentResult[] = [];
    let groupKey: string | undefined;
    let groupArtifact: PreparedBatchArtifact | undefined;
    let groupFailureMessage: string | undefined;
    try {
      for (const [index, item] of items.entries()) {
        if (options.signal?.aborted) break;
        const key = stableStringify(item.runtime.config.source);
        const sameGroup = groupKey !== undefined && key === groupKey;
        if (sameGroup && !groupArtifact && groupFailureMessage) {
          results.push({
            sessionId: '',
            releaseId: '',
            status: 'failed',
            message: `同源环境构建失败，已跳过：${groupFailureMessage.slice(0, 200)}`,
            configId: options.configId,
            configName: options.configName,
            environmentId: item.environment?.id,
            environmentName: item.environment?.name,
          });
          continue;
        }
        const captured = captureEvents(item.onProgress);
        const { result, archive } = await this.executeUnlocked({
          runtime: item.runtime,
          signal: options.signal,
          trustUnknownHost: item.trustUnknownHost,
          releaseNotes: item.releaseNotes,
          config: { id: options.configId, name: options.configName },
          environment: item.environment,
          skipBuild: options.skipBuild,
          preparedArtifact: sameGroup ? groupArtifact : undefined,
          sessionDirectory: path.join(batchDirectory, `env-${index}`),
          // 组内首个环境的会话目录（含归档）需存活到批次结束，供后续环境复用。
          preserveSessionDirectory: !sameGroup,
          onProgress: captured.onProgress,
        });
        if (this.dependencies.history) await this.dependencies.history.record(result, new Date(), captured.events).catch(() => undefined);
        results.push(result);
        if (result.status === 'cancelled') break;
        if (!sameGroup) groupKey = key;
        if (archive) {
          // 归档已产生（无论该环境最终成功与否），组内后续环境可复用。
          groupArtifact = { archive, releaseId: archive.releaseId, branch: archive.branch, commit: archive.commit };
          groupFailureMessage = undefined;
        } else if (!sameGroup || !groupArtifact) {
          groupArtifact = undefined;
          groupFailureMessage = result.message;
        }
      }
    } finally {
      resourceLock.release();
      await removeTree(batchDirectory).catch(() => undefined);
    }
    return results;
  }

  private async executeUnlocked(options: DeployExecutionOptions): Promise<ExecuteOutcome> {
    const config = options.runtime.config;
    const skipBuild = options.skipBuild === true;
    const prepared = options.preparedArtifact;
    const sessionId = randomUUID();
    const releaseId = createReleaseId(config.source.defaultRef || undefined, undefined);
    const sessionRoot = resolveSessionRoot(config.project.directory, this.dependencies.workDirectory);
    const sessionDirectory = options.sessionDirectory || path.join(sessionRoot, sessionId);
    await fs.mkdir(sessionDirectory, { recursive: true });
    const phaseMs: Partial<Record<DeployPhase, number>> = {};
    let activePhase: DeployPhase | undefined;
    let activePhaseStartedAt = Date.now();
    let artifactBytes: number | undefined;
    let dependencyCacheHit: boolean | undefined;
    let remoteReleaseReused: boolean | undefined;
    const metrics = (): DeploymentMetrics => {
      const snapshot = { ...phaseMs };
      if (activePhase) snapshot[activePhase] = (snapshot[activePhase] || 0) + Math.max(0, Date.now() - activePhaseStartedAt);
      return { phaseMs: snapshot, artifactBytes, dependencyCacheHit, remoteReleaseReused };
    };
    const progress = (phase: DeployProgress['phase'], message: string, percent?: number, details?: Record<string, unknown>): void => {
      const now = Date.now();
      if (activePhase !== phase) {
        if (activePhase) phaseMs[activePhase] = (phaseMs[activePhase] || 0) + Math.max(0, now - activePhaseStartedAt);
        activePhase = phase;
        activePhaseStartedAt = now;
      }
      options.onProgress?.({ sessionId, phase, message, percent, details });
    };

    let state: GitSessionState | undefined;
    let journal: RecoverySession | undefined;
    let preparation: ArtifactPreparation | undefined;
    let branchSwitched = false;
    let artifact: BatchArchive | undefined;
    let connection: SshConnection | undefined;
    let remoteState: RemoteDeploymentState | undefined;
    let localRestored = false;
    let artifactRestored = false;
    let dependenciesRestored = false;
    let remoteDeployed = false;
    let remoteOutcomeUncertain = false;
    let remotePreparePromise: Promise<RemoteDeploymentState> | undefined;
    let resultStatus: DeploymentResult['status'] = 'failed';
    let failureMessage = '';
    let actualReleaseId = '';
    let branch: string | undefined;
    let commit: string | undefined;
    let excludeFiles: string[];
    let gitAvailable: boolean;
    const restartCommand = config.deployment.remoteRestartCommand?.trim() || undefined;

    try {
      progress('validating', '校验项目、分支、产物目录和服务器参数', 3);
      validateConfig(config);
      if (prepared) {
        // 批次复用路径：本地无任何改动，直接使用同组首个环境构建出的发布包进入远端部署。
        progress('packaging', `复用本批次已构建的发布包（${prepared.archive.sha256.slice(0, 12)}…），跳过本地构建与打包`, 55);
        artifact = prepared.archive;
        actualReleaseId = prepared.releaseId;
        branch = prepared.branch;
        commit = prepared.commit;
        artifactBytes = prepared.archive.sizeBytes;
        gitAvailable = false;
        excludeFiles = (config.project.excludeFiles ?? []).map((file) => file.trim()).filter(Boolean);
      } else {
        if (skipBuild && config.source.refType !== 'workspace' && config.source.defaultRef.trim()) {
          throw new UserFacingError('skip-build-ref', '跳过构建只支持“工作区当前状态”（或目标分支留空）模式；请把打包引用类型切换为工作区当前状态，或清空目标分支');
        }
        let outcome: BuildOutcome;
        try {
          outcome = await this.buildAndPackage(options, config, sessionId, sessionDirectory, skipBuild, progress);
        } catch (buildError) {
          // 构建阶段失败要带回阶段内已产生的恢复状态（产物/依赖暂存、分支切换），否则外层无法回滚。
          if (buildError instanceof BuildPhaseFailure) {
            state = buildError.partial.state;
            journal = buildError.partial.journal;
            preparation = buildError.partial.preparation;
            branchSwitched = buildError.partial.branchSwitched;
            throw buildError.underlying;
          }
          throw buildError;
        }
        artifact = outcome.artifact;
        actualReleaseId = outcome.actualReleaseId;
        branch = outcome.branch;
        commit = outcome.commit;
        artifactBytes = outcome.artifactBytes;
        dependencyCacheHit = outcome.dependencyCacheHit;
        excludeFiles = outcome.excludeFiles;
        gitAvailable = outcome.gitAvailable;
        state = outcome.state;
        journal = outcome.journal;
        preparation = outcome.preparation;
        branchSwitched = outcome.branchSwitched;
      }

      progress('connecting', '连接远程服务器并校验主机指纹', 70);
      connection = await this.ssh.connect(config.server, options.runtime.credentials || {}, {
        trustUnknownHost: options.trustUnknownHost,
        signal: options.signal,
      });
      progress('uploading', '通过 SSH/SFTP 上传发布包', 76);
      const remoteOptions = {
        connection,
        server: config.server,
        deployment: config.deployment,
        artifact,
        releaseId: actualReleaseId,
        requiredFile: config.project.requiredFiles[0] || 'index.html',
        requiredFiles: config.project.requiredFiles,
        excludeFiles,
        extractedSizeBytes: artifactBytes ?? 0,
        commit,
        branch,
        releaseNotes: options.releaseNotes?.trim() || undefined,
        onProgress: (transferred: number, total: number) => progress('uploading', `已上传 ${transferred}/${total} 字节`, 76 + Math.floor((transferred / Math.max(total, 1)) * 12)),
        onMessage: (message: string) => progress('deploying', message, 90),
        signal: options.signal,
      };
      const restoreLocal = async (): Promise<void> => {
        if (preparation) {
          progress('restoring-local', config.source.artifactPolicy === 'clean'
            ? '构建完成，清理本地临时状态'
            : '构建完成，先恢复本地项目和原有产物', 65);
          await this.build.restoreArtifact(preparation, (message) => progress('restoring-local', message, 65));
          artifactRestored = true;
          await this.build.cleanupDependencies(preparation, config.source.restoreDependencies, (message) => progress('restoring-local', message, 65));
          dependenciesRestored = true;
        } else {
          progress('restoring-local', '跳过构建模式：本地产物和依赖未做暂存，无需恢复', 65);
        }
        // 只有真正切换过分支才需要恢复；跳过构建/工作区模式下不触碰分支，
        // 避免 restore() 的脏工作区检查误伤允许脏工作区的发布。
        if (branchSwitched && config.source.restoreOriginalBranch && state && gitAvailable) await this.git.restore(state);
        localRestored = true;
        if (journal && state) journal = await this.dependencies.recovery.update(journal, { status: 'active', state: { ...state, phase: 'local-restored' } });
      };

      const supportsPrepareActivate = typeof (this.remote as Partial<RemoteDeployService>).prepare === 'function'
        && typeof (this.remote as Partial<RemoteDeployService>).activate === 'function';
      if (supportsPrepareActivate) {
        remotePreparePromise = this.remote.prepare(remoteOptions);
        const localRestorePromise = restoreLocal();
        const [remotePrepared, localRestoredResult] = await Promise.allSettled([remotePreparePromise, localRestorePromise]);
        if (remotePrepared.status === 'fulfilled') remoteState = remotePrepared.value;
        if (localRestoredResult.status === 'rejected') throw localRestoredResult.reason;
        if (remotePrepared.status === 'rejected') throw remotePrepared.reason;
        const prepared = remotePrepared.value;
        throwIfCancelled(options.signal);
        remoteState = await this.remote.activate(connection, prepared, options.signal, (message) => progress('deploying', message, 90));
        // 仅激活成功后才标记远端已切换：激活脚本在改动前失败（如 REMOTE_BACKUP_EXISTS）
        // 不应触发回滚，否则会把「切目录失败」误报成 partialSuccess 并尝试恢复未动过的目录。
        remoteDeployed = true;
      } else {
        await restoreLocal();
        remoteDeployed = true;
        remoteState = await this.remote.deploy(remoteOptions);
      }
      remoteReleaseReused = remoteState.releaseReused;
      throwIfCancelled(options.signal);
      if (restartCommand && supportsRestartService(this.remote)) {
        progress('deploying', '执行远程服务重启命令', 91);
        await this.remote.restartService(connection, restartCommand, options.signal);
      }
      progress('health-checking', '执行发布后健康检查', 94);
      await this.remote.healthCheck(config.deployment.healthCheck, options.signal);
      throwIfCancelled(options.signal);
      if (remoteState) remoteState = { ...remoteState, phase: 'verified' };
      // 健康检查通过后记录 current 指针，供下次发布前预览 diff；失败不影响本次发布。
      if (typeof (this.remote as Partial<RemoteDeployService>).writeCurrentDeployment === 'function') {
        try {
          await this.remote.writeCurrentDeployment(connection, config.server.remotePath, {
            releaseId: actualReleaseId,
            commit,
            branch,
            artifactSha256: artifact.sha256,
            strategy: config.deployment.strategy,
            releaseNotes: options.releaseNotes?.trim() || undefined,
          }, options.signal);
        } catch (pointerError) {
          progress('health-checking', `当前版本指针写入失败（不影响本次发布）：${errorMessage(pointerError)}`);
        }
      }
      try {
        await this.remote.cleanup(connection, remoteState);
      } catch (cleanupError) {
        // Cleanup failure does not invalidate a deployment that already passed health checks.
        progress('completed', `发布已成功，但远程临时文件清理失败：${errorMessage(cleanupError)}`, 98);
      }
      resultStatus = 'success';
      progress('completed', prepared
        ? '发布成功（复用本批次发布包），远端部署与健康检查已完成'
        : skipBuild
          ? '发布成功（跳过构建，使用现有产物），本地分支和产物未被改动'
          : config.source.artifactPolicy === 'clean'
            ? '发布成功，本地分支已恢复，旧生成产物未暂存'
            : '发布成功，本地分支和原有产物已恢复', 100, { releaseId: actualReleaseId });
      if (journal && state) journal = await this.dependencies.recovery.update(journal, { status: 'completed', state: { ...state, phase: 'completed' } });
      return {
        result: {
          sessionId,
          releaseId: actualReleaseId,
          status: resultStatus,
          message: prepared
            ? '复用本批次发布包，上传、解压和健康检查均已完成'
            : skipBuild
              ? '已跳过构建，将现有产物打包上传并完成部署和健康检查'
              : config.source.artifactPolicy === 'clean'
                ? '构建、上传、解压和健康检查均已完成（未暂存旧本地产物）'
                : '构建、上传、解压和健康检查均已完成',
          releaseNotes: options.releaseNotes?.trim() || undefined,
          configId: options.config?.id,
          configName: options.config?.name,
          environmentId: options.environment?.id,
          environmentName: options.environment?.name,
          artifact,
          branch,
          commit,
          metrics: metrics(),
        },
        archive: artifact,
      };
    } catch (error) {
      if (error instanceof RemoteDeploymentCancelledError || error instanceof RemoteInplaceDeploymentError || error instanceof RemoteDeploymentUncertainError) {
        remoteState = error.remoteState;
        // 取消/原地解压部分完成/结果未知都按远端状态标记判断是否需要回滚或清理；
        // 激活前失败（targetMutationStarted/activated 均为假）不再视为已部署。
        remoteDeployed = Boolean(error.remoteState.activated) || Boolean(error.remoteState.targetMutationStarted);
        remoteOutcomeUncertain = error instanceof RemoteDeploymentUncertainError;
      }
      const cancelled = options.signal?.aborted || (error instanceof UserFacingError && error.code === 'cancelled');
      failureMessage = cancelled ? '操作已取消' : errorMessage(error);
      progress(cancelled ? 'cancelled' : 'failed', cancelled ? '操作已取消，正在尝试恢复本地状态' : failureMessage, undefined);
      try {
        if (preparation && !artifactRestored) {
          await this.build.restoreArtifact(preparation, (message) => progress('restoring-local', message));
          artifactRestored = true;
        }
        if (preparation && !dependenciesRestored) {
          await this.build.cleanupDependencies(preparation, config.source.restoreDependencies, (message) => progress('restoring-local', message));
          dependenciesRestored = true;
        }
        if (branchSwitched && state && !localRestored && config.source.restoreOriginalBranch && await this.git.isRepository(state.projectDirectory)) {
          progress('restoring-local', '恢复本地分支和提交', undefined);
          await this.git.restore(state);
          localRestored = true;
        }
      } catch (restoreError) {
        failureMessage += `；本地恢复失败：${errorMessage(restoreError)}`;
      }
      if (remotePreparePromise && !remoteState) {
        try {
          remoteState = await remotePreparePromise;
        } catch {
          // The prepare operation already reported its own error and cleanup.
        }
      }
      if (remoteState && connection && !remoteDeployed) {
        try {
          await this.remote.cleanup(connection, remoteState);
        } catch (cleanupError) {
          failureMessage += `；远程临时文件清理失败：${errorMessage(cleanupError)}`;
        }
      }
      if (remoteDeployed && remoteState && connection && !remoteOutcomeUncertain) {
        if (remoteState.strategy === 'inplace') {
          failureMessage += '；原地解压策略不会替换整个发布目录，无法自动回滚已覆盖的文件，请确认目录状态后手工重新解压保留的发布包';
          resultStatus = 'partialSuccess';
        } else {
          try {
            progress('rolling-back', cancelled ? '任务已取消，正在远程回滚' : '健康检查失败，正在远程回滚', undefined);
            await this.remote.rollback(connection, remoteState);
            if (restartCommand && supportsRestartService(this.remote)) {
              // 回滚后旧版本文件已恢复，重启一次让旧进程加载回滚后的内容。
              await this.remote.restartService(connection, restartCommand).catch((restartError) => {
                failureMessage += `；重启旧版本服务失败：${errorMessage(restartError)}`;
              });
            }
            resultStatus = 'rolledBack';
          } catch (rollbackError) {
            failureMessage += `；远程回滚失败：${errorMessage(rollbackError)}`;
            if (rollbackError instanceof RemoteDeploymentUncertainError) {
              remoteState = rollbackError.remoteState;
              remoteOutcomeUncertain = true;
            } else {
              resultStatus = 'partialSuccess';
            }
          }
        }
      }
      // 本地是否还需要恢复：跳过构建且未切分支/未暂存任何内容时，本地无需任何恢复动作。
      const localSettled = localRestored || !(branchSwitched || preparation);
      if (journal) {
        journal = await this.dependencies.recovery.update(journal, {
          status: localSettled && !remoteOutcomeUncertain ? 'completed' : 'failed',
          error: localSettled && !remoteOutcomeUncertain ? undefined : failureMessage,
          state: state ? { ...state, phase: remoteOutcomeUncertain ? 'remote-uncertain' : localSettled ? 'cancelled' : 'failed' } : journal.state,
        });
      }
      return {
        result: {
          sessionId,
          releaseId,
          status: remoteOutcomeUncertain ? 'uncertain' : cancelled && resultStatus !== 'partialSuccess' ? 'cancelled' : resultStatus,
          message: failureMessage,
          configId: options.config?.id,
          configName: options.config?.name,
          environmentId: options.environment?.id,
          environmentName: options.environment?.name,
          artifact,
          metrics: metrics(),
        },
        archive: artifact,
      };
    } finally {
      connection?.close();
      // 只有本地状态真的被改动过（切分支/产物或依赖暂存）才需要留恢复任务；
      // 跳过构建模式本地未被触碰，失败时不显示误导性的“未完成恢复任务”。
      if (state && !localRestored && journal && (branchSwitched || preparation)) {
        // Leave an active/failed journal for the recovery screen if automatic restoration did not complete.
        await this.dependencies.recovery.update(journal, { status: 'failed', error: failureMessage || '本地恢复未完成', state: { ...state, phase: 'needs-recovery' } }).catch(() => undefined);
      }
      // 批次模式下组内首个环境的会话目录（含可复用归档）由 executeBatch 统一清理。
      if (!options.preserveSessionDirectory && (((localRestored || !(branchSwitched || preparation)) && !remoteOutcomeUncertain) || !journal)) {
        await removeTree(sessionDirectory).catch(() => undefined);
      }
    }
  }

  /**
   * 本地构建阶段：git 切换、产物/依赖暂存、依赖安装与构建、校验与打包。
   * 失败时以 BuildPhaseFailure 抛出并携带阶段内已产生的恢复状态，供 executeUnlocked 统一回滚与恢复。
   */
  private async buildAndPackage(
    options: DeployExecutionOptions,
    config: StoredDeployConfig,
    sessionId: string,
    sessionDirectory: string,
    skipBuild: boolean,
    progress: (phase: DeployProgress['phase'], message: string, percent?: number, details?: Record<string, unknown>) => void,
  ): Promise<BuildOutcome> {
    let state: GitSessionState | undefined;
    let journal: RecoverySession | undefined;
    let preparation: ArtifactPreparation | undefined;
    let branchSwitched = false;
    let artifact: BatchArchive | undefined;
    let artifactBytes = 0;
    let dependencyCacheHit: boolean | undefined;
    let branch: string | undefined;
    let commit: string | undefined;
    let actualReleaseId = '';
    try {
      throwIfCancelled(options.signal);
      const projectDirectory = path.resolve(config.project.directory);
      const gitAvailable = await this.git.isRepository(projectDirectory, options.signal);
      const status = gitAvailable
        ? await this.git.getStatus(projectDirectory, options.signal)
        : {
          currentBranch: undefined,
          currentCommit: '',
          detached: false,
          dirty: false,
          modifiedFiles: [],
          untrackedFiles: [],
          stagedFiles: [],
        };
      const usesCurrentWorkspace = config.source.refType === 'workspace' || !config.source.defaultRef.trim();
      // 跳过构建模式不消费源码、不切换分支，脏工作区不构成发布风险，只做提示不阻断。
      if (!skipBuild && status.dirty && usesCurrentWorkspace && !config.source.includeUncommittedChanges) {
        throw new UserFacingError('dirty-worktree', '当前配置禁止把未提交内容带入当前工作区发布，请提交变更或启用 includeUncommittedChanges');
      }
      if (!skipBuild && status.dirty && config.source.defaultRef && config.source.dirtyWorkspacePolicy === 'allow' && !config.source.includeUncommittedChanges) {
        throw new UserFacingError('dirty-worktree', '允许切换脏工作区时必须明确启用 includeUncommittedChanges');
      }
      if (!skipBuild && status.dirty && config.source.dirtyWorkspacePolicy !== 'allow' && config.source.refType !== 'workspace' && config.source.defaultRef) {
        throw new UserFacingError('dirty-worktree', '当前项目有未提交变更，默认禁止切换分支；请先提交/清理后再发布');
      }
      state = {
        projectDirectory,
        sessionDirectory,
        originalBranch: status.currentBranch,
        originalCommit: status.currentCommit,
        originalDetached: status.detached,
        targetRef: config.source.defaultRef,
        phase: 'recorded',
      };
      progress('recording-state', '已记录当前分支和提交，发生异常时可恢复', 8, { originalBranch: state.originalBranch, originalCommit: state.originalCommit });
      journal = await this.dependencies.recovery.create(sessionId, state);

      throwIfCancelled(options.signal);
      if (!skipBuild && config.source.defaultRef && config.source.refType !== 'workspace') {
        if (!gitAvailable) throw new UserFacingError('git-required', '选择了分支/标签/提交，但项目目录不是 Git 仓库');
        if (config.source.fetchBeforeBuild) progress('fetching', `从 ${config.source.remote || 'origin'} 获取分支和标签更新`, 10);
        progress('switching-branch', `准备切换到 ${config.source.defaultRef}`, 12);
        const switched = await this.git.switchAndRecord(projectDirectory, {
          targetRef: config.source.defaultRef,
          refType: config.source.refType,
          remote: config.source.remote,
          fetchBeforeBuild: config.source.fetchBeforeBuild,
          updateStrategy: config.source.updateStrategy,
          dirtyWorkspacePolicy: config.source.dirtyWorkspacePolicy,
          submodules: config.source.submodules,
          restoreOriginalBranch: config.source.restoreOriginalBranch,
          signal: options.signal,
        });
        state = { ...state, ...switched, phase: 'switched' };
        branchSwitched = true;
        journal = await this.dependencies.recovery.update(journal, { state });
      }
      throwIfCancelled(options.signal);

      // 跳过构建模式的安全提示：不重算产物，只发布现有产物，因此提醒产物可能过期。
      if (skipBuild && status.dirty) {
        progress('backing-up-artifact', '提示：当前工作区有未提交变更，且本次跳过构建现有产物；请确认产物已包含需要的变更', 20);
      } else if (skipBuild && gitAvailable) {
        try {
          const artifactDirectory = resolveInside(projectDirectory, config.project.artifactDirectory, '产物目录');
          const [artifactStat, headTime] = await Promise.all([
            fs.stat(artifactDirectory).catch(() => undefined),
            this.git.lastCommitTime(projectDirectory, options.signal),
          ]);
          if (artifactStat?.isDirectory() && headTime && artifactStat.mtimeMs < headTime * 1000) {
            progress('backing-up-artifact', '提示：最后一次提交晚于产物目录的修改时间，产物可能不是最新代码构建的结果；如需发布最新代码请先重新构建', 20);
          }
        } catch {
          // 提示失败不影响发布流程。
        }
      }

      // Next.js standalone 的发布 payload 在会话目录内单独组装，项目里的 .next 只是可再生的构建输出，
      // 没有必要整体暂存/恢复，统一按“清理旧产物”处理；
      // 静态导出（out/）与 Web 类型一致，走常规产物备份流程。
      const nextjsAssembly = (config.project.type || 'web') === 'nextjs'
        && resolveNextjsOutputMode(config.project) === 'standalone';
      if (skipBuild) {
        // 跳过构建时产物目录就是要发布的内容，绝不暂存/清理（clean 策略会删掉它），
        // 也不做依赖暂存——后续没有安装和构建步骤。
        progress('backing-up-artifact', '跳过构建：保留现有产物目录，直接用于打包发布', 30);
      } else if (!(await fileExists(path.join(projectDirectory, 'package.json')))) {
        // 无 package.json 的静态项目没有安装/构建步骤：产物目录既是输入也是发布内容，
        // 不暂存/清理（否则打包校验时目录已不存在），直接打包现有产物。
        progress('backing-up-artifact', '未找到 package.json：现有产物目录将原样打包，不暂存也不清理', 30);
      } else {
        progress('backing-up-artifact', config.source.artifactPolicy === 'clean'
          ? '清理旧产物目录，避免不同分支产物混用'
          : '暂存原有产物目录，避免不同分支产物混用', 20);
        preparation = await this.build.prepareArtifact(
          config.project,
          sessionDirectory,
          config.source.restoreDependencies,
          options.signal,
          (message) => progress('backing-up-artifact', message, 20),
          nextjsAssembly ? 'clean' : config.source.artifactPolicy,
          config.source.dependencyInstallPolicy,
        );
        dependencyCacheHit = preparation.dependenciesReused;
        state = { ...state, artifactBackupDirectory: preparation.backupDirectory, dependenciesBackupDirectory: preparation.dependenciesBackupDirectory, artifactDirectory: preparation.outputDirectory, phase: 'artifact-prepared' };
        journal = await this.dependencies.recovery.update(journal, { state });
      }

      if (skipBuild) {
        progress('building', '跳过依赖安装与构建命令，直接使用现有构建产物', 45);
      } else {
        progress('installing',
          config.project.installDependencies === false
            ? '跳过依赖安装（已配置为不安装项目依赖）'
            : config.source.dependencyInstallPolicy === 'never' ? '跳过依赖安装（策略为从不安装）' : '安装项目依赖',
          25);
        let buildStarted = false;
        await this.build.installAndBuild({
          project: config.project,
          gitState: state,
          sessionDirectory,
          signal: options.signal,
          dependencyInstallPolicy: config.source.dependencyInstallPolicy,
          dependencyRuntime: preparation?.dependencyRuntime,
          onBuildStart: () => {
            buildStarted = true;
            progress('building', '构建前端项目', 42);
          },
          onOutput: (message) => progress(buildStarted ? 'building' : 'installing', message, buildStarted ? 42 : 28),
        });
      }
      throwIfCancelled(options.signal);
      // Next.js 不预校验 .next（必需文件在组装后的 payload 里，且 .next 体积大、无需统计大小），
      // 组装 standalone payload 时会自行校验 standalone/static 目录存在。
      const validation = nextjsAssembly
        ? await (async (): Promise<{ outputDirectory: string; sizeBytes: number }> => {
          progress('building', '组装 Next.js standalone 发布目录', 48);
          const payloadDirectory = await this.build.assembleNextjsStandalone(config.project, sessionDirectory, options.signal, (message) => progress('building', message, 48));
          return this.build.validateArtifactDirectory(
            payloadDirectory,
            config.project.requiredFiles,
            config.deployment.maxArtifactBytes,
            options.signal,
            { allowSymlinks: true, excludeFiles: config.project.excludeFiles },
          );
        })()
        : await this.build.validateArtifact(config.project, config.deployment.maxArtifactBytes, options.signal);
      artifactBytes = validation.sizeBytes;
      if (gitAvailable && state?.targetCommit) {
        await this.build.assertSourceCommit(this.git, state, options.signal);
      }
      progress('packaging', '校验产物并生成 tar.gz 发布包', 55, { sizeBytes: validation.sizeBytes });
      const builtGitStatus = gitAvailable ? await this.git.getStatus(projectDirectory, options.signal) : undefined;
      commit = builtGitStatus?.currentCommit || undefined;
      branch = builtGitStatus?.currentBranch;
      if (gitAvailable && builtGitStatus && !config.source.allowTemporaryChange && state) {
        assertNoUnexpectedSourceChanges(status, builtGitStatus, config.project.artifactDirectory);
      }
      const archiveSourceId = createReleaseId(
        branch || config.source.defaultRef || undefined,
        commit,
        builtGitStatus?.dirty === true,
      );
      const archiveDirectory = path.join(sessionDirectory, 'archives');
      const excludeFiles = (config.project.excludeFiles ?? []).map((file) => file.trim()).filter(Boolean);
      if (excludeFiles.length) {
        progress('packaging', `打包排除 ${excludeFiles.length} 个文件：${excludeFiles.join(', ')}`, 55);
      }
      artifact = await this.archive.create({
        outputDirectory: validation.outputDirectory,
        archiveDirectory,
        archiveName: `${archiveSourceId}.tar.gz`,
        releaseId: archiveSourceId,
        branch,
        commit,
        excludeFiles,
        metadata: {
           releaseId: archiveSourceId,
          branch,
          commit,
          builtAt: new Date().toISOString(),
          projectDirectory,
          artifactDirectory: config.project.artifactDirectory,
        },
        signal: options.signal,
      });
      actualReleaseId = createArtifactReleaseId(artifact.sha256);
      artifact = { ...artifact, releaseId: actualReleaseId };
      return {
        artifact,
        actualReleaseId,
        branch,
        commit,
        artifactBytes,
        dependencyCacheHit,
        gitAvailable,
        excludeFiles,
        state,
        journal,
        preparation,
        branchSwitched,
      };
    } catch (error) {
      throw new BuildPhaseFailure({ state, journal, preparation, branchSwitched }, error);
    }
  }
}

/**
 * Large temporary trees should stay on the project's volume. When the
 * configured application work directory is on another volume (common on
 * Windows with projects on D: and userData on C:), fs.rename() would fall
 * back to a full copy/delete cycle.
 */
export function resolveSessionRoot(projectDirectory: string, fallbackWorkDirectory: string): string {
  const projectPath = path.resolve(projectDirectory);
  const fallbackPath = path.resolve(fallbackWorkDirectory);
  const projectRoot = path.parse(projectPath).root;
  const fallbackRoot = path.parse(fallbackPath).root;
  if (projectRoot.toLowerCase() === fallbackRoot.toLowerCase()) return fallbackPath;
  return path.join(path.dirname(projectPath), '.fe-deployer-sessions');
}

function supportsRestartService(remote: RemoteDeployService): boolean {
  return typeof (remote as Partial<RemoteDeployService>).restartService === 'function';
}

export function validateConfig(config: StoredDeployConfig): void {
  if (!config.project.directory.trim()) throw new UserFacingError('project-config', '请先选择项目目录');
  if (!config.project.artifactDirectory.trim()) throw new UserFacingError('artifact-config', '产物目录不能为空');
  resolveInside(config.project.directory, config.project.artifactDirectory, '产物目录');
  if (!config.project.requiredFiles.length) throw new UserFacingError('artifact-config', '至少需要配置一个产物必需文件');
  config.project.requiredFiles.forEach((file) => assertSafeRelativePath(file, '产物必需文件'));
  validateExcludeFiles(config.project);
  assertSafeRemotePath(config.server.remotePath);
  if (!config.server.host.trim() || !config.server.username.trim()) throw new UserFacingError('server-config', '请填写 SSH 主机和用户名');
  if ((config.source.refType === 'tag' || config.source.refType === 'commit') && !config.source.defaultRef.trim()) {
    throw new UserFacingError('branch-config', '请选择要打包的标签或提交');
  }
  if (config.source.allowedRefs?.length && config.source.defaultRef.trim()
    && !config.source.allowedRefs.some((pattern) => matchesAllowedRef(config.source.defaultRef, pattern))) {
    throw new UserFacingError('ref-not-allowed', `目标引用不在 allowedRefs 白名单中：${config.source.defaultRef}`);
  }
  if (config.project.nodeVersion && !nodeVersionMatchesRuntime(config.project.nodeVersion, process.version)) {
    throw new UserFacingError('node-version-mismatch', `配置要求 Node ${config.project.nodeVersion}，当前运行时为 ${process.version}；应用不会在发布过程中自动切换 Node 版本`);
  }
  if (config.source.includeUncommittedChanges && config.source.dirtyWorkspacePolicy === 'block' && config.source.refType !== 'workspace') {
    throw new UserFacingError('dirty-policy-config', 'includeUncommittedChanges=true 时，dirtyWorkspacePolicy 不能为 block');
  }
  if (config.source.checkoutMode === 'temporaryWorktree') {
    throw new UserFacingError('unsupported-checkout-mode', '当前版本默认使用“切换当前项目分支”模式；临时 worktree 模式将在后续版本开放');
  }
  if (config.source.checkoutMode === 'currentWorkspace'
    && config.source.defaultRef.trim()) {
    throw new UserFacingError('invalid-checkout-mode', 'currentWorkspace 不能与明确的目标分支、标签或提交一起使用');
  }
  if (config.source.autoStash) {
    throw new UserFacingError('unsupported-auto-stash', 'autoStash 尚未开放；请先提交或手工暂存工作区变更后再发布');
  }
  if (config.deployment.healthCheck.enabled) {
    if (!config.deployment.healthCheck.url?.trim()) throw new UserFacingError('health-check-config', '启用健康检查时必须填写 URL');
    let healthUrl: URL;
    try {
      healthUrl = new URL(config.deployment.healthCheck.url);
    } catch {
      throw new UserFacingError('health-check-config', '健康检查 URL 无效');
    }
    if (healthUrl.protocol !== 'http:' && healthUrl.protocol !== 'https:') throw new UserFacingError('health-check-config', '健康检查 URL 只允许 HTTP 或 HTTPS');
  }
}

export function matchesAllowedRef(value: string, pattern: string): boolean {
  const escaped = pattern.trim().replace(/[.+^${}()|[\]\\]/gu, '\\$&').replace(/\*/gu, '.*');
  return new RegExp(`^${escaped}$`, 'u').test(value.trim());
}

export function nodeVersionMatchesRuntime(expected: string, actual: string): boolean {
  const normalizedExpected = expected.trim().replace(/^v/iu, '');
  const normalizedActual = actual.trim().replace(/^v/iu, '');
  if (!normalizedExpected) return true;
  return normalizedExpected === normalizedActual
    || (/^\d+$/u.test(normalizedExpected) && normalizedActual.startsWith(`${normalizedExpected}.`))
    || (/^\d+\.\d+$/u.test(normalizedExpected) && normalizedActual.startsWith(`${normalizedExpected}.`));
}

function assertNoUnexpectedSourceChanges(before: import('../../shared/config-types').GitStatus, after: import('../../shared/config-types').GitStatus, artifactDirectory: string): void {
  const baseline = new Set([...before.modifiedFiles, ...before.untrackedFiles, ...before.stagedFiles].map(normalizeGitPath));
  const changed = [...after.modifiedFiles, ...after.untrackedFiles, ...after.stagedFiles]
    .map(normalizeGitPath)
    .filter((file) => !baseline.has(file))
    .filter((file) => file !== normalizeGitPath(artifactDirectory) && !file.startsWith(`${normalizeGitPath(artifactDirectory)}/`) && !file.startsWith('node_modules/'));
  if (changed.length) {
    throw new UserFacingError('source-mutated', `构建命令修改了不允许的源文件：${changed.slice(0, 10).join(', ')}`);
  }
}

function normalizeGitPath(value: string): string {
  return value.replaceAll('\\', '/').replace(/^\.\//u, '').replace(/\/+$/u, '');
}

function throwIfCancelled(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new UserFacingError('cancelled', '操作已取消');
}

async function fileExists(filePath: string): Promise<boolean> {
  return fs.stat(filePath).then((stat) => stat.isFile()).catch(() => false);
}
