import { promises as fs } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type {
  DeployProgress,
  DeploymentResult,
  GitSessionState,
  RuntimeDeployConfig,
  RecoverySession,
  StoredDeployConfig,
} from '../../shared/config-types';
import { assertSafeRemotePath, resolveInside } from '../../shared/path-utils';
import { errorMessage, UserFacingError } from '../../shared/errors';
import { ArchiveService } from './archive-service';
import { BuildService, createReleaseId, removeTree, type ArtifactPreparation } from './build-service';
import { GitService } from './git-service';
import { RecoveryService } from './recovery-service';
import { RemoteDeployService, RemoteDeploymentCancelledError, type RemoteDeploymentState } from './remote-deploy-service';
import { SshService, type SshConnection } from './ssh-service';

export interface OrchestratorDependencies {
  git?: GitService;
  build?: BuildService;
  archive?: ArchiveService;
  ssh?: SshService;
  remote?: RemoteDeployService;
  recovery: RecoveryService;
  workDirectory: string;
}

export interface DeployExecutionOptions {
  runtime: RuntimeDeployConfig;
  signal?: AbortSignal;
  trustUnknownHost?: boolean;
  onProgress?: (progress: DeployProgress) => void;
}

export class DeploymentOrchestrator {
  private readonly git: GitService;
  private readonly build: BuildService;
  private readonly archive: ArchiveService;
  private readonly ssh: SshService;
  private readonly remote: RemoteDeployService;

  constructor(private readonly dependencies: OrchestratorDependencies) {
    this.git = dependencies.git || new GitService();
    this.build = dependencies.build || new BuildService();
    this.archive = dependencies.archive || new ArchiveService();
    this.ssh = dependencies.ssh || new SshService();
    this.remote = dependencies.remote || new RemoteDeployService();
  }

  async execute(options: DeployExecutionOptions): Promise<DeploymentResult> {
    const config = options.runtime.config;
    const sessionId = randomUUID();
    const releaseId = createReleaseId(config.source.defaultRef || undefined, undefined);
    const sessionDirectory = path.join(this.dependencies.workDirectory, sessionId);
    await fs.mkdir(sessionDirectory, { recursive: true });
    const progress = (phase: DeployProgress['phase'], message: string, percent?: number, details?: Record<string, unknown>): void => {
      options.onProgress?.({ sessionId, phase, message, percent, details });
    };

    let state: GitSessionState | undefined;
    let journal: RecoverySession | undefined;
    let preparation: ArtifactPreparation | undefined;
    let artifact: Awaited<ReturnType<ArchiveService['create']>> | undefined;
    let connection: SshConnection | undefined;
    let remoteState: RemoteDeploymentState | undefined;
    let localRestored = false;
    let artifactRestored = false;
    let dependenciesRestored = false;
    let remoteDeployed = false;
    let resultStatus: DeploymentResult['status'] = 'failed';
    let failureMessage = '';

    try {
      progress('validating', '校验项目、分支、产物目录和服务器参数', 3);
      validateConfig(config);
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
      if (config.source.checkoutMode === 'temporaryWorktree') {
        throw new UserFacingError('unsupported-checkout-mode', '当前版本默认使用“切换当前项目分支”模式；临时 worktree 模式将在后续版本开放');
      }
      if (status.dirty && config.source.dirtyWorkspacePolicy !== 'allow' && config.source.refType !== 'workspace' && config.source.defaultRef) {
        throw new UserFacingError('dirty-worktree', '当前项目有未提交变更，默认禁止切换分支；请先提交/清理后再发布');
      }
      state = {
        projectDirectory,
        originalBranch: status.currentBranch,
        originalCommit: status.currentCommit,
        originalDetached: status.detached,
        targetRef: config.source.defaultRef,
        phase: 'recorded',
      };
      progress('recording-state', '已记录当前分支和提交，发生异常时可恢复', 8, { originalBranch: state.originalBranch, originalCommit: state.originalCommit });
      journal = await this.dependencies.recovery.create(sessionId, state);

      throwIfCancelled(options.signal);
      if (config.source.defaultRef && config.source.refType !== 'workspace') {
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
          restoreOriginalBranch: config.source.restoreOriginalBranch,
          signal: options.signal,
        });
        state = { ...state, ...switched, phase: 'switched' };
        journal = await this.dependencies.recovery.update(journal, { state });
      }
      throwIfCancelled(options.signal);

      progress('backing-up-artifact', '暂存原有产物目录，避免不同分支产物混用', 20);
      preparation = await this.build.prepareArtifact(
        config.project,
        sessionDirectory,
        config.source.restoreDependencies,
        options.signal,
        (message) => progress('backing-up-artifact', message, 20),
      );
      state = { ...state, artifactBackupDirectory: preparation.backupDirectory, dependenciesBackupDirectory: preparation.dependenciesBackupDirectory, artifactDirectory: preparation.outputDirectory, phase: 'artifact-prepared' };
      journal = await this.dependencies.recovery.update(journal, { state });

      progress('installing', '安装项目依赖', 25);
      await this.build.installAndBuild({
        project: config.project,
        gitState: state,
        sessionDirectory,
        signal: options.signal,
        onOutput: (message) => progress('installing', message, 28),
      });
      throwIfCancelled(options.signal);
      progress('building', '构建前端项目', 42);
      const validation = await this.build.validateArtifact(config.project, config.deployment.maxArtifactBytes, options.signal);
      progress('packaging', '校验产物并生成 tar.gz 发布包', 55, { sizeBytes: validation.sizeBytes });
      const builtGitStatus = gitAvailable ? await this.git.getStatus(projectDirectory, options.signal) : undefined;
      const commit = builtGitStatus?.currentCommit || undefined;
      const branch = builtGitStatus?.currentBranch;
      const actualReleaseId = createReleaseId(branch || config.source.defaultRef || undefined, commit);
      const archiveDirectory = path.join(sessionDirectory, 'archives');
      artifact = await this.archive.create({
        outputDirectory: validation.outputDirectory,
        stagingDirectory: path.join(sessionDirectory, 'staging'),
        archiveDirectory,
        archiveName: `${actualReleaseId}.tar.gz`,
        releaseId: actualReleaseId,
        branch,
        commit,
        metadata: {
          releaseId: actualReleaseId,
          branch,
          commit,
          builtAt: new Date().toISOString(),
          projectDirectory,
          artifactDirectory: config.project.artifactDirectory,
        },
        signal: options.signal,
      });

      progress('restoring-local', '构建完成，先恢复本地项目和原有产物', 65);
      await this.build.restoreArtifact(preparation, (message) => progress('restoring-local', message, 65));
      artifactRestored = true;
      await this.build.cleanupDependencies(preparation, config.source.restoreDependencies, (message) => progress('restoring-local', message, 65));
      dependenciesRestored = true;
      if (config.source.restoreOriginalBranch && state && gitAvailable) await this.git.restore(state);
      localRestored = true;
      journal = await this.dependencies.recovery.update(journal, { status: 'active', state: { ...state, phase: 'local-restored' } });

      throwIfCancelled(options.signal);
      progress('connecting', '连接远程服务器并校验主机指纹', 70);
      connection = await this.ssh.connect(config.server, options.runtime.credentials || {}, {
        trustUnknownHost: options.trustUnknownHost,
        signal: options.signal,
      });
      progress('uploading', '通过 SSH/SFTP 上传发布包', 76);
      remoteState = await this.remote.deploy({
        connection,
        server: config.server,
        deployment: config.deployment,
        artifact,
        releaseId: actualReleaseId,
        requiredFile: config.project.requiredFiles[0] || 'index.html',
        onProgress: (transferred, total) => progress('uploading', `已上传 ${transferred}/${total} 字节`, 76 + Math.floor((transferred / Math.max(total, 1)) * 12)),
        onMessage: (message) => progress('deploying', message, 90),
        signal: options.signal,
      });
      remoteDeployed = true;
      throwIfCancelled(options.signal);
      progress('health-checking', '执行发布后健康检查', 94);
      await this.remote.healthCheck(config.deployment.healthCheck, options.signal);
      throwIfCancelled(options.signal);
      try {
        await this.remote.cleanup(connection, remoteState);
      } catch (cleanupError) {
        // Cleanup failure does not invalidate a deployment that already passed health checks.
        progress('completed', `发布已成功，但远程临时文件清理失败：${errorMessage(cleanupError)}`, 98);
      }
      resultStatus = 'success';
      progress('completed', '发布成功，本地分支和原有产物已恢复', 100, { releaseId: actualReleaseId });
      journal = await this.dependencies.recovery.update(journal, { status: 'completed', state: { ...state, phase: 'completed' } });
      return {
        sessionId,
        releaseId: actualReleaseId,
        status: resultStatus,
        message: '构建、上传、解压和健康检查均已完成',
        artifact,
        branch,
        commit,
      };
    } catch (error) {
      if (error instanceof RemoteDeploymentCancelledError) {
        remoteState = error.remoteState;
        remoteDeployed = true;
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
        if (state && !localRestored && config.source.restoreOriginalBranch && await this.git.isRepository(state.projectDirectory)) {
          progress('restoring-local', '恢复本地分支和提交', undefined);
          await this.git.restore(state);
          localRestored = true;
        }
      } catch (restoreError) {
        failureMessage += `；本地恢复失败：${errorMessage(restoreError)}`;
      }
      if (remoteDeployed && remoteState && connection) {
        try {
          progress('rolling-back', cancelled ? '任务已取消，正在远程回滚' : '健康检查失败，正在远程回滚', undefined);
          await this.remote.rollback(connection, remoteState);
          resultStatus = 'rolledBack';
        } catch (rollbackError) {
          failureMessage += `；远程回滚失败：${errorMessage(rollbackError)}`;
          resultStatus = 'partialSuccess';
        }
      }
      if (journal) {
        journal = await this.dependencies.recovery.update(journal, {
          status: localRestored ? 'completed' : 'failed',
          error: localRestored ? undefined : failureMessage,
          state: state ? { ...state, phase: localRestored ? 'cancelled' : 'failed' } : journal.state,
        });
      }
      return {
        sessionId,
        releaseId,
        status: cancelled && resultStatus !== 'partialSuccess' ? 'cancelled' : resultStatus,
        message: failureMessage,
        artifact,
      };
    } finally {
      connection?.close();
      if (state && !localRestored && journal) {
        // Leave an active/failed journal for the recovery screen if automatic restoration did not complete.
        await this.dependencies.recovery.update(journal, { status: 'failed', error: failureMessage || '本地恢复未完成', state: { ...state, phase: 'needs-recovery' } }).catch(() => undefined);
      }
      if (localRestored || !journal) {
        await removeTree(sessionDirectory).catch(() => undefined);
      }
    }
  }
}

function validateConfig(config: StoredDeployConfig): void {
  if (!config.project.directory.trim()) throw new UserFacingError('project-config', '请先选择项目目录');
  if (!config.project.artifactDirectory.trim()) throw new UserFacingError('artifact-config', '产物目录不能为空');
  resolveInside(config.project.directory, config.project.artifactDirectory, '产物目录');
  assertSafeRemotePath(config.server.remotePath);
  if (!config.server.host.trim() || !config.server.username.trim()) throw new UserFacingError('server-config', '请填写 SSH 主机和用户名');
  if ((config.source.refType === 'tag' || config.source.refType === 'commit') && !config.source.defaultRef.trim()) {
    throw new UserFacingError('branch-config', '请选择要打包的标签或提交');
  }
}

function throwIfCancelled(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new UserFacingError('cancelled', '操作已取消');
}
