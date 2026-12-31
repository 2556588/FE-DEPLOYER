import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { isFullCommitHash, type GitService } from './git-service';
import type {
  BranchMonitorCheckRecord,
  BranchMonitorTargetEnvironment,
  StoredDeployConfig,
} from '../../shared/config-types';
import { DEFAULT_ENVIRONMENT_ID, isInPublishWindow, listMonitorEnvironmentOptions } from '../../shared/deploy-environments';
import { GitCommandError, UserFacingError } from '../../shared/errors';

export interface BranchMonitorUpdate {
  configId: string;
  configName: string;
  branch: string;
  pendingCommit: string;
  commits: Array<{ sha: string; subject: string }>;
  requireDeployConfirm: boolean;
  environments?: BranchMonitorTargetEnvironment[];
  phase: 'updateAvailable' | 'deploying' | 'error';
  lastError?: string;
}

export interface BranchMonitorDeployRequest {
  config: StoredDeployConfig;
  environmentIds: string[];
  releaseNotes: string;
}

export interface BranchMonitorDeployOutcome {
  status: string;
  message?: string;
  environments?: Array<{
    environmentId?: string;
    environmentName?: string;
    status?: string;
    message?: string;
    /** 该环境实际构建/发布的完整 40 位提交 SHA。 */
    commit?: string;
  }>;
}

/** 手动发布流程（deploy:start）回传的单环境结果，用于在发布成功后同步监听检查点。 */
export interface BranchMonitorManualDeployResult {
  environmentId?: string;
  status: string;
  commit?: string;
}

export interface BranchMonitorNotificationEvent {
  kind: 'updateAvailable' | 'deploySuccess' | 'deployFailed';
  trigger: 'auto' | 'confirm';
  configId: string;
  configName: string;
  branch: string;
  pendingCommit: string;
  commits: Array<{ sha: string; subject: string }>;
  /** 当次发现的提交总数（commits 可能按历史上限截断到 20 条）。 */
  commitCount?: number;
  environments: BranchMonitorTargetEnvironment[];
  message?: string;
}

interface MonitorCheckpoint {
  configId: string;
  identity: string;
  checkpointCommit?: string;
  pendingCommit?: string;
  commits?: Array<{ sha: string; subject: string }>;
  lastError?: string;
  lastCheckedAt?: number;
  ignoredPromptCommit?: string;
  history?: BranchMonitorCheckRecord[];
}

export interface BranchMonitorServiceOptions {
  stateFile: string;
  listConfigs: () => Promise<StoredDeployConfig[]>;
  git: GitService;
  deploy: (request: BranchMonitorDeployRequest) => Promise<BranchMonitorDeployOutcome>;
  onUpdate: (update: BranchMonitorUpdate) => void;
  onCheck?: (record: BranchMonitorCheckRecord) => void;
  onNotify?: (event: BranchMonitorNotificationEvent) => void;
  isProjectBusy?: (config: StoredDeployConfig) => boolean;
  /** 返回 false 时仍 fetch 并提示新提交，仅暂缓 autoDeploy（不记 skippedBusy）；缺省视为可自动发布。 */
  canAutoDeploy?: (config: StoredDeployConfig) => boolean;
  setInterval?: typeof globalThis.setInterval;
  clearInterval?: typeof globalThis.clearInterval;
}

const MAX_HISTORY_COMMITS = 20;

export class BranchMonitorService {
  private readonly checkpoints = new Map<string, MonitorCheckpoint>();
  private readonly inFlight = new Map<string, Promise<BranchMonitorCheckRecord | undefined>>();
  private readonly lastCheckAt = new Map<string, number>();
  /** 同一 configId + pendingCommit 的发布失败结果通知只发一次，避免自动重试反复轰炸。 */
  private readonly notifiedDeployFailures = new Set<string>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private loaded = false;
  private loadPromise: Promise<void> | undefined;
  private checkAllRunning = false;
  private saveQueue: Promise<void> = Promise.resolve();
  private readonly setTimer: typeof globalThis.setInterval;
  private readonly clearTimer: typeof globalThis.clearInterval;

  constructor(private readonly options: BranchMonitorServiceOptions) {
    this.setTimer = options.setInterval || globalThis.setInterval;
    this.clearTimer = options.clearInterval || globalThis.clearInterval;
  }

  start(): void {
    if (this.timer) return;
    void this.checkAll();
    this.timer = this.setTimer(() => void this.checkAll(), 60_000);
  }

  stop(): void {
    if (this.timer) this.clearTimer(this.timer);
    this.timer = undefined;
  }

  async getStatus(): Promise<BranchMonitorUpdate[]> {
    await this.loadState();
    const configs = await this.options.listConfigs();
    return configs.flatMap((config) => {
      const state = this.checkpoints.get(config.id);
      const identity = `${config.source.remote}\0${config.source.defaultRef}`;
      if (!config.branchMonitor.enabled || !state?.pendingCommit || state.identity !== identity) return [];
      // 已选择「稍后」的提交不因应用重启重新进入待处理列表。
      if (state.ignoredPromptCommit === state.pendingCommit) return [];
      const { targets } = selectMonitorTargets(config);
      return [this.toUpdate(config, state, 'updateAvailable', targets)];
    });
  }

  async getHistory(configId: string): Promise<BranchMonitorCheckRecord[]> {
    await this.loadState();
    return [...(this.checkpoints.get(configId)?.history || [])];
  }

  async removeConfig(configId: string): Promise<void> {
    await this.loadState();
    this.checkpoints.delete(configId);
    await this.saveState();
  }

  async checkNow(configId: string, options: { manual?: boolean } = {}): Promise<BranchMonitorCheckRecord | undefined> {
    const existingCheck = this.inFlight.get(configId);
    if (existingCheck) {
      if (!options.manual) return existingCheck;
      // 手动检查需要真正执行一次（例如解除「稍后」忽略），等待进行中的后台检查结束后重新检查。
      await existingCheck.catch(() => undefined);
      return this.checkNow(configId, options);
    }
    const check = this.performCheck(configId, options);
    this.inFlight.set(configId, check);
    try {
      return await check;
    } finally {
      if (this.inFlight.get(configId) === check) this.inFlight.delete(configId);
    }
  }

  private async performCheck(configId: string, options: { manual?: boolean } = {}): Promise<BranchMonitorCheckRecord | undefined> {
    const config = (await this.options.listConfigs()).find((item) => item.id === configId);
    if (!config?.branchMonitor.enabled) return;
    await this.loadState();
    const identity = `${config.source.remote}\0${config.source.defaultRef}`;
    const previousState = this.checkpoints.get(configId);
    const state = previousState?.identity === identity
      ? previousState
      : { configId, identity, history: previousState?.history };
    let remoteCommit: string | undefined;
    let checkOutcome: BranchMonitorCheckRecord['outcome'] = 'checkFailed';
    let commitCount: number | undefined;
    let recordMessage: string | undefined;
    let publishAttempted = false;
    let publishSucceeded = false;
    let checkRecorded = false;
    let resultRecord: BranchMonitorCheckRecord | undefined;
    let checkCommits: Array<{ sha: string; subject: string }> | undefined;
    let pendingCommitForNotify: string | undefined;
    let targets: BranchMonitorTargetEnvironment[] = [];
    const startingCheckpoint = normalizeCommitHash(state.checkpointCommit) ?? state.checkpointCommit;
    try {
      this.checkpoints.set(configId, state);
      if (config.source.refType !== 'branch' || !config.source.defaultRef || !config.project.directory) {
        resultRecord = this.appendCheck(state, { configId, branch: config.source.defaultRef, checkpointCommit: state.checkpointCommit, outcome: 'invalidTarget', message: '监听需要有效的目标分支和项目目录' });
        await this.saveHistoryBestEffort();
        return resultRecord;
      }
      const selection = selectMonitorTargets(config);
      targets = selection.targets;
      if (!targets.length || selection.invalid.length) {
        const options = listMonitorEnvironmentOptions(config);
        const invalidNames = selection.invalid.map((id) => {
          const option = options.find((item) => item.id === id);
          return option ? `「${option.name}」` : `「${id}」`;
        });
        const message = invalidNames.length
          ? `监听目标环境无效：${invalidNames.join('、')}；请重新保存配置的监听环境勾选`
          : '监听没有可用的目标环境，请保存配置的监听环境勾选';
        resultRecord = this.appendCheck(state, { configId, branch: config.source.defaultRef, checkpointCommit: state.checkpointCommit, outcome: 'invalidTarget', message });
        await this.saveHistoryBestEffort();
        return resultRecord;
      }
      if (this.options.isProjectBusy?.(config)) {
        resultRecord = this.appendCheck(state, { configId, branch: config.source.defaultRef, checkpointCommit: state.checkpointCommit, outcome: 'skippedBusy', message: '项目当前有发布任务，跳过本次检查' });
        await this.saveHistoryBestEffort();
        return resultRecord;
      }
      // 对比基准只认完整 40 位提交 SHA：统一小写并丢弃非完整/损坏的旧检查点，避免短 hash 或内容字符串参与判断。
      const normalizedCheckpoint = normalizeCommitHash(state.checkpointCommit);
      const hasInvalidCheckpoint = Boolean(state.checkpointCommit) && !normalizedCheckpoint;
      state.checkpointCommit = hasInvalidCheckpoint ? undefined : normalizedCheckpoint;
      state.pendingCommit = normalizeCommitHash(state.pendingCommit);
      if (hasInvalidCheckpoint) {
        state.pendingCommit = undefined;
        state.commits = undefined;
        state.ignoredPromptCommit = undefined;
      } else if (!state.pendingCommit) {
        state.commits = undefined;
      }
      state.ignoredPromptCommit = normalizeCommitHash(state.ignoredPromptCommit);
      const remoteResult = await this.options.git.getRemoteBranchCommit(config.project.directory, config.source.remote || 'origin', config.source.defaultRef);
      remoteCommit = normalizeCommitHash(remoteResult);
      if (!remoteCommit) {
        throw new UserFacingError('branch-monitor-invalid-ref', `远端分支 ${config.source.defaultRef} 未解析为完整 40 位提交 SHA`);
      }
      if (!state.checkpointCommit) {
        state.checkpointCommit = remoteCommit;
        state.pendingCommit = undefined;
        state.commits = undefined;
        state.lastError = undefined;
        checkOutcome = 'baseline';
        recordMessage = hasInvalidCheckpoint ? '检查点不是完整提交 SHA，已按当前远端提交重置基线' : '首次检查，记录远端提交作为基线';
      } else if (state.checkpointCommit !== remoteCommit) {
        const commits = await this.options.git.getCommitSummaries(config.project.directory, state.checkpointCommit, remoteCommit);
        commitCount = commits.length;
        // 提交说明前缀过滤（触发门槛）：新提交命中任一前缀、或已有待发布提交时才进入发布流程；
        // 全部不匹配且无待发布时直接前移检查点，避免每轮重复提示同一批不相关提交。
        const prefixes = (config.branchMonitor.subjectPrefixes ?? []).map((item) => item.trim()).filter(Boolean);
        const hasMatchingCommit = !prefixes.length || commits.some((commit) => prefixes.some((prefix) => commit.subject.startsWith(prefix)));
        if (commits.length && (hasMatchingCommit || state.pendingCommit)) {
          checkCommits = capHistoryCommits(commits);
          const isNewPendingCommit = state.pendingCommit !== remoteCommit;
          const wasIgnoredCommit = state.ignoredPromptCommit === remoteCommit;
          state.pendingCommit = remoteCommit;
          state.commits = commits;
          // 同一提交点过「稍后」后默认不再提示；用户手动点「检查一次」时重新提示并解除忽略。
          const shouldPrompt = isNewPendingCommit || options.manual === true;
          if (isNewPendingCommit || (options.manual && wasIgnoredCommit)) state.ignoredPromptCommit = undefined;
          this.checkpoints.set(configId, state);
          await this.saveState();
          const requireDeployConfirm = targets.some((target) => target.requiresDeployConfirm);
          // Dev Server 托管中（canAutoDeploy=false）与发布窗口外同构：保留待发布与通知，仅暂缓自动发布。
          const autoDeployable = config.branchMonitor.autoDeploy && !requireDeployConfirm && this.options.canAutoDeploy?.(config) !== false;
          const publishWindow = config.branchMonitor.publishWindow;
          if (autoDeployable && publishWindow && !isInPublishWindow(publishWindow, new Date())) {
            // 窗口外自动发布：保留待发布状态，窗口起点后的下一轮检查（60 秒轮询）自动接续。
            checkOutcome = 'windowDeferred';
            recordMessage = `存在待发布提交，当前不在自动发布窗口（${publishWindow.start}–${publishWindow.end}），窗口起点自动发布`;
            if (isNewPendingCommit) {
              try {
                this.options.onNotify?.({
                  kind: 'updateAvailable',
                  trigger: 'auto',
                  configId: config.id,
                  configName: config.displayName,
                  branch: config.source.defaultRef,
                  pendingCommit: remoteCommit,
                  commits: checkCommits,
                  commitCount: commitCount ?? commits.length,
                  environments: targets,
                });
              } catch { /* 系统通知失败不应影响监听检查 */ }
            }
          } else if (autoDeployable) {
            publishAttempted = true;
            pendingCommitForNotify = remoteCommit;
            try {
              await this.publish(config, state, formatCommitNotes(commits), targets);
              publishSucceeded = true;
              checkOutcome = 'publishSuccess';
              recordMessage = deploySuccessMessage('自动发布成功', targets);
              this.notifyDeployResult('deploySuccess', 'auto', config, remoteCommit, checkCommits, targets, `${config.displayName}：${recordMessage}`);
            } catch (error) {
              if (isResourceBusyError(error)) {
                // 资源锁被其他发布任务占用不算发布失败：保留待发布，下轮自动重试。
                publishAttempted = false;
                pendingCommitForNotify = undefined;
                state.lastError = undefined;
                checkOutcome = 'skippedBusy';
                recordMessage = `发布目标资源被占用，本轮跳过自动发布（目标：${targetNames(targets)}），下轮重试`;
              } else {
                throw error;
              }
            }
          } else if (shouldPrompt && state.ignoredPromptCommit !== remoteCommit) {
            const update = this.toUpdate(config, state, 'updateAvailable', targets);
            this.options.onUpdate(update);
            if (isNewPendingCommit) {
              try {
                this.options.onNotify?.({
                  kind: 'updateAvailable',
                  trigger: 'auto',
                  configId: config.id,
                  configName: config.displayName,
                  branch: config.source.defaultRef,
                  pendingCommit: remoteCommit,
                  commits: checkCommits,
                  commitCount: commitCount ?? commits.length,
                  environments: targets,
                });
              } catch { /* 系统通知失败不应影响监听检查 */ }
            }
            checkOutcome = 'updateAvailable';
            recordMessage = isNewPendingCommit ? '发现新提交，等待确认发布' : '存在待发布提交，已重新提示';
          } else {
            checkOutcome = 'updateAvailable';
            recordMessage = '存在待发布提交';
          }
        } else if (commits.length) {
          // 全部新提交都不匹配前缀且没有待发布：前移检查点，不进入发布流程。
          state.checkpointCommit = remoteCommit;
          state.pendingCommit = undefined;
          state.commits = undefined;
          checkOutcome = 'unchanged';
          recordMessage = `发现 ${commits.length} 条新提交，但都不匹配监听前缀过滤（${prefixes.join('、')}），不触发发布`;
        } else {
          state.checkpointCommit = remoteCommit;
          state.pendingCommit = undefined;
          state.commits = undefined;
          checkOutcome = 'unchanged';
          recordMessage = '远端提交变化，但没有可发布的新提交';
        }
      } else {
        checkOutcome = 'unchanged';
        recordMessage = '远端与检查点一致，无需发布';
      }
      state.lastCheckedAt = Date.now();
      state.lastError = undefined;
      resultRecord = this.appendCheck(state, {
        configId,
        branch: config.source.defaultRef,
        remoteCommit,
        checkpointCommit: startingCheckpoint,
        outcome: checkOutcome,
        commitCount,
        commits: checkCommits,
        message: recordMessage,
      });
      checkRecorded = true;
      this.checkpoints.set(configId, state);
      await this.saveState();
    } catch (error) {
      const failureMessage = publishAttempted && !publishSucceeded
        ? publishFailureMessage(error, targets)
        : summarizeMonitorError(error);
      state.lastError = failureMessage;
      checkOutcome = publishAttempted && !publishSucceeded
        ? 'publishFailed'
        : isBranchMonitorTargetError(error) ? 'invalidTarget' : 'checkFailed';
      recordMessage = state.lastError;
      if (!checkRecorded) {
        resultRecord = this.appendCheck(state, {
          configId,
          branch: config.source.defaultRef,
          remoteCommit,
          checkpointCommit: startingCheckpoint,
          outcome: checkOutcome,
          commitCount,
          commits: checkCommits,
          message: recordMessage,
        });
      }
      this.checkpoints.set(configId, state);
      await this.saveHistoryBestEffort();
      if (state.pendingCommit) this.options.onUpdate({ ...this.toUpdate(config, state, 'error', targets), lastError: state.lastError });
      if (publishAttempted && !publishSucceeded && pendingCommitForNotify) {
        this.notifyDeployResult('deployFailed', 'auto', config, pendingCommitForNotify, checkCommits ?? [], targets, `${config.displayName}：${state.lastError}`);
      }
    }
    return resultRecord;
  }

  async resolvePending(configId: string, outcome: 'deployed' | 'dismissed', releaseNotes?: string, confirmation?: string): Promise<void> {
    await this.loadState();
    const config = (await this.options.listConfigs()).find((item) => item.id === configId);
    const state = this.checkpoints.get(configId);
    if (!config || !state?.pendingCommit) return;
    const pendingCommit = normalizeCommitHash(state.pendingCommit);
    if (!pendingCommit) {
      throw new UserFacingError('branch-monitor-invalid-checkpoint', '待发布提交不是完整 40 位提交 SHA，请重新检查远端更新');
    }
    state.pendingCommit = pendingCommit;
    if (outcome === 'dismissed') {
      state.ignoredPromptCommit = pendingCommit;
      await this.saveState();
      return;
    }
    const selection = selectMonitorTargets(config);
    if (!selection.targets.length || selection.invalid.length) {
      throw new UserFacingError('branch-monitor-env-invalid', '监听目标环境无效，请重新保存配置的监听环境勾选后再发布');
    }
    const targets = selection.targets;
    if (targets.some((target) => target.requiresDeployConfirm) && confirmation !== config.displayName) {
      throw new Error('发布前必须输入完整配置名称确认');
    }
    const checkpointCommit = normalizeCommitHash(state.checkpointCommit) ?? state.checkpointCommit;
    const targetCommit = pendingCommit;
    const pendingCommits = capHistoryCommits(state.commits ?? []);
    const commitCount = state.commits?.length;
    let recorded = false;
    try {
      const deployOutcome = await this.publish(config, state, releaseNotes?.trim() || formatCommitNotes(state.commits || []), targets);
      const detail = deployOutcome.message && (deployOutcome.environments?.length ?? 0) > 1 ? `（${deployOutcome.message}）` : '';
      const message = `${deploySuccessMessage('确认发布成功', targets)}${detail}`;
      this.appendCheck(state, {
        configId,
        branch: config.source.defaultRef,
        remoteCommit: targetCommit,
        checkpointCommit,
        outcome: 'publishSuccess',
        commitCount,
        commits: pendingCommits,
        message,
      });
      recorded = true;
      this.notifiedDeployFailures.delete(notifiedKey(configId, targetCommit));
      await this.saveHistoryBestEffort();
      this.notifyDeployResult('deploySuccess', 'confirm', config, targetCommit, pendingCommits, targets, `${config.displayName}：${message}`);
    } catch (error) {
      const message = publishFailureMessage(error, targets);
      if (!recorded) {
        this.appendCheck(state, {
          configId,
          branch: config.source.defaultRef,
          remoteCommit: targetCommit,
          checkpointCommit,
          outcome: 'publishFailed',
          commitCount,
          commits: pendingCommits,
          message,
        });
      }
      await this.saveHistoryBestEffort();
      this.notifyDeployResult('deployFailed', 'confirm', config, targetCommit, pendingCommits, targets, `${config.displayName}：${message}`);
      throw error;
    }
  }

  /**
   * 手动发布（主界面“发布”按钮走 deploy:start）成功后同步监听检查点：
   * 仅当所有监听目标环境均在本次发布成功且实际部署提交一致（完整 40 位 SHA）时，
   * 前移 checkpoint 并清除待发布/忽略状态，写入一条 publishSuccess 检查记录，
   * 避免远端已发布但监听仍按旧检查点反复提示旧提交。
   */
  async recordManualDeployment(configId: string, results: BranchMonitorManualDeployResult[]): Promise<void> {
    // 串行化：若后台检查正在进行，先等它结束，避免旧检查稍后覆盖本次同步。
    const inFlight = this.inFlight.get(configId);
    if (inFlight) await inFlight.catch(() => undefined);
    await this.loadState();
    const config = (await this.options.listConfigs()).find((item) => item.id === configId);
    if (!config || (config.source.refType !== 'branch' || !config.source.defaultRef)) return;
    const previousState = this.checkpoints.get(configId);
    // 未启用监听且从未有过状态时无需记录；已有状态（曾启用过）则继续同步，避免重新开启后提示旧提交。
    if (!config.branchMonitor.enabled && !previousState) return;
    const selection = selectMonitorTargets(config);
    if (!selection.targets.length || selection.invalid.length) return;
    const targets = selection.targets;
    const resultsByEnvironment = new Map<string, BranchMonitorManualDeployResult>();
    for (const result of results) resultsByEnvironment.set(result.environmentId || DEFAULT_ENVIRONMENT_ID, result);
    let deployedCommit: string | undefined;
    for (const target of targets) {
      const result = resultsByEnvironment.get(target.id);
      if (!result || result.status !== 'success') return;
      const commit = normalizeCommitHash(result.commit);
      if (!commit) return;
      if (deployedCommit && deployedCommit !== commit) return;
      deployedCommit = commit;
    }
    if (!deployedCommit) return;
    const identity = `${config.source.remote}\0${config.source.defaultRef}`;
    const state: MonitorCheckpoint = previousState?.identity === identity
      ? previousState
      : { configId, identity, history: previousState?.history };
    const alreadySynced = state.checkpointCommit === deployedCommit
      && !state.pendingCommit
      && !state.ignoredPromptCommit
      && !state.lastError;
    if (alreadySynced) return;
    const previousCheckpoint = normalizeCommitHash(state.checkpointCommit) ?? state.checkpointCommit;
    const pendingCommits = state.commits?.length ? capHistoryCommits(state.commits) : undefined;
    const commitCount = state.commits?.length;
    state.checkpointCommit = deployedCommit;
    state.pendingCommit = undefined;
    state.commits = undefined;
    state.ignoredPromptCommit = undefined;
    state.lastError = undefined;
    state.lastCheckedAt = Date.now();
    this.checkpoints.set(configId, state);
    this.appendCheck(state, {
      configId,
      branch: config.source.defaultRef,
      remoteCommit: deployedCommit,
      checkpointCommit: previousCheckpoint,
      outcome: 'publishSuccess',
      ...(commitCount !== undefined ? { commitCount } : {}),
      ...(pendingCommits ? { commits: pendingCommits } : {}),
      message: `手动发布成功：${targetNames(targets)}；监听检查点已同步`,
    });
    await this.saveHistoryBestEffort();
  }

  private async publish(
    config: StoredDeployConfig,
    state: MonitorCheckpoint,
    notes: string,
    targets: BranchMonitorTargetEnvironment[],
  ): Promise<BranchMonitorDeployOutcome> {
    const targetCommit = normalizeCommitHash(state.pendingCommit);
    if (!targetCommit) throw new UserFacingError('branch-monitor-invalid-checkpoint', '待发布提交不是完整 40 位提交 SHA，无法发布');
    if (!notes) throw new BranchMonitorDeployError('缺少发布说明');
    this.options.onUpdate(this.toUpdate(config, state, 'deploying', targets));
    const outcome = await this.options.deploy({
      config,
      environmentIds: targets.map((target) => target.id),
      releaseNotes: notes.slice(0, 4096),
    });
    if (outcome.status !== 'success') {
      throw new BranchMonitorDeployError(outcome.message?.trim() || '发布未成功完成');
    }
    // 检查点记录本次实际部署出去的完整提交 SHA（部署期间远端分支可能已前进）：
    // 下轮检查仍只按 40 位 SHA 与远端比较，避免刚发布成功又提示「发现更新」。
    state.checkpointCommit = resolveDeployedCommit(outcome, targets.length, targetCommit);
    state.pendingCommit = undefined;
    state.commits = undefined;
    state.lastError = undefined;
    return outcome;
  }

  private notifyDeployResult(
    kind: 'deploySuccess' | 'deployFailed',
    trigger: 'auto' | 'confirm',
    config: StoredDeployConfig,
    pendingCommit: string,
    commits: Array<{ sha: string; subject: string }>,
    environments: BranchMonitorTargetEnvironment[],
    message: string,
  ): void {
    const key = notifiedKey(config.id, pendingCommit);
    if (kind === 'deployFailed') {
      if (this.notifiedDeployFailures.has(key)) return;
      this.notifiedDeployFailures.add(key);
    } else {
      this.notifiedDeployFailures.delete(key);
    }
    try {
      this.options.onNotify?.({
        kind,
        trigger,
        configId: config.id,
        configName: config.displayName,
        branch: config.source.defaultRef,
        pendingCommit,
        commits,
        environments,
        message,
      });
    } catch { /* 通知失败不得影响监听检查与发布结果落盘 */ }
  }

  private async checkAll(): Promise<void> {
    if (this.checkAllRunning) return;
    this.checkAllRunning = true;
    try {
      const configs = await this.options.listConfigs();
      const now = Date.now();
      for (const config of configs) {
        if (config.branchMonitor.enabled && now - (this.lastCheckAt.get(config.id) || 0) >= config.branchMonitor.intervalMinutes * 60_000) {
          this.lastCheckAt.set(config.id, now);
          await this.checkNow(config.id);
        }
      }
    } catch { /* 某配置读取错误不应终止后台监听器 */ } finally {
      this.checkAllRunning = false;
    }
  }

  private toUpdate(
    config: StoredDeployConfig,
    state: MonitorCheckpoint,
    phase: BranchMonitorUpdate['phase'] = 'updateAvailable',
    targets: BranchMonitorTargetEnvironment[] = [],
  ): BranchMonitorUpdate {
    return {
      configId: config.id,
      configName: config.displayName,
      branch: config.source.defaultRef,
      pendingCommit: state.pendingCommit || '',
      commits: state.commits || [],
      requireDeployConfirm: targets.some((target) => target.requiresDeployConfirm),
      environments: targets,
      phase,
      lastError: state.lastError,
    };
  }

  private async loadState(): Promise<void> {
    if (this.loaded) return;
    if (!this.loadPromise) {
      this.loadPromise = (async () => {
        try {
          const raw = await fs.readFile(this.options.stateFile, 'utf8');
          let parsed: unknown;
          try {
            parsed = JSON.parse(raw) as unknown;
            if (!Array.isArray(parsed)) throw new Error('branch-monitor state root is not an array');
          } catch {
            // 状态文件整份损坏：先备份现场再按首次运行重置，避免下次保存永久覆盖原文件。
            await fs.copyFile(this.options.stateFile, `${this.options.stateFile}.corrupt-${Date.now()}.bak`).catch(() => undefined);
            parsed = [];
          }
          for (const record of parsed as unknown[]) {
            if (!record || typeof record !== 'object' || Array.isArray(record)) continue;
            const checkpoint = record as MonitorCheckpoint;
            if (typeof checkpoint.configId !== 'string' || !checkpoint.configId) continue;
            if (Array.isArray(checkpoint.history)) {
              checkpoint.history = checkpoint.history
                .filter((item): item is BranchMonitorCheckRecord => Boolean(item) && typeof item === 'object' && typeof (item as BranchMonitorCheckRecord).outcome === 'string')
                .slice(0, 50);
            } else {
              delete checkpoint.history;
            }
            const checkpointCommit = normalizeCommitHash(checkpoint.checkpointCommit);
            if (checkpointCommit) checkpoint.checkpointCommit = checkpointCommit;
            checkpoint.pendingCommit = normalizeCommitHash(checkpoint.pendingCommit);
            checkpoint.ignoredPromptCommit = normalizeCommitHash(checkpoint.ignoredPromptCommit);
            this.checkpoints.set(checkpoint.configId, checkpoint);
          }
        } catch { /* missing state file is a clean first run */ }
        this.loaded = true;
      })();
    }
    await this.loadPromise;
  }

  private saveState(): Promise<void> {
    const snapshot = JSON.stringify([...this.checkpoints.values()], null, 2);
    const run = this.saveQueue
      .catch(() => undefined)
      .then(async () => {
        await fs.mkdir(path.dirname(this.options.stateFile), { recursive: true });
        const temporary = `${this.options.stateFile}.${process.pid}.${randomUUID()}.tmp`;
        await fs.writeFile(temporary, snapshot, { mode: 0o600 });
        await fs.rename(temporary, this.options.stateFile);
      });
    // 队列本身吞掉错误继续执行后续写入；调用方仍拿到本次写入的真实结果。
    this.saveQueue = run.catch(() => undefined);
    return run;
  }

  private appendCheck(state: MonitorCheckpoint, record: Omit<BranchMonitorCheckRecord, 'checkedAt'>): BranchMonitorCheckRecord {
    const commits = record.commits?.length ? capHistoryCommits(record.commits) : undefined;
    const logged: BranchMonitorCheckRecord = {
      ...record,
      ...(commits ? { commits } : {}),
      checkedAt: new Date().toISOString(),
      message: record.message?.slice(0, 300),
    };
    if (!commits) delete logged.commits;
    state.history = [logged, ...(state.history || [])].slice(0, 50);
    try { this.options.onCheck?.(logged); } catch { /* UI notification failure must not affect the monitor */ }
    return logged;
  }

  private async saveHistoryBestEffort(): Promise<void> {
    try { await this.saveState(); } catch { /* 历史文件写入失败不应中断监听或发布 */ }
  }
}

class BranchMonitorDeployError extends Error {}

function selectMonitorTargets(config: StoredDeployConfig): {
  targets: BranchMonitorTargetEnvironment[];
  invalid: string[];
} {
  const options = listMonitorEnvironmentOptions(config);
  const byId = new Map(options.map((option) => [option.id, option]));
  const raw = config.branchMonitor.environmentIds?.length
    ? config.branchMonitor.environmentIds
    : [DEFAULT_ENVIRONMENT_ID];
  const selected = [...new Set(raw)];
  const targets = options
    .filter((option) => selected.includes(option.id) && option.monitorable)
    .map(({ id, name, requiresDeployConfirm }) => ({ id, name, requiresDeployConfirm }));
  const invalid = selected.filter((id) => {
    const option = byId.get(id);
    return !option || !option.monitorable;
  });
  return { targets, invalid };
}

function targetNames(targets: BranchMonitorTargetEnvironment[]): string {
  return targets.map((target) => target.name).join('、') || '未指定环境';
}

function capHistoryCommits(commits: Array<{ sha: string; subject: string }>): Array<{ sha: string; subject: string }> {
  return commits.slice(0, MAX_HISTORY_COMMITS).map(({ sha, subject }) => ({ sha, subject: String(subject ?? '').slice(0, 300) }));
}

function deploySuccessMessage(prefix: string, targets: BranchMonitorTargetEnvironment[]): string {
  return `${prefix}：${targetNames(targets)}`;
}

function publishFailureMessage(error: unknown, targets: BranchMonitorTargetEnvironment[]): string {
  return `发布到 ${targetNames(targets)} 未全部成功：${summarizeMonitorError(error)}`.slice(0, 300);
}

function notifiedKey(configId: string, pendingCommit: string): string {
  return `${configId}\0${pendingCommit}`;
}

/** 监听对比只认完整 40 位十六进制提交 SHA；统一小写，非法值返回 undefined。 */
function normalizeCommitHash(value: string | undefined): string | undefined {
  const normalized = value?.trim().toLowerCase();
  return normalized && isFullCommitHash(normalized) ? normalized : undefined;
}

function formatCommitNotes(commits: Array<{ sha: string; subject: string }>): string {
  return commits.map(({ sha, subject }) => `${normalizeCommitHash(sha)?.slice(0, 7) || sha} ${subject}`).join('\n');
}

/** 多环境全部成功且部署结果都报告同一个完整 SHA 时，以实际部署提交作为新检查点；否则保守回退到待发布提交。 */
function resolveDeployedCommit(outcome: BranchMonitorDeployOutcome, targetCount: number, fallback: string): string {
  const environments = outcome.environments;
  if (!environments || targetCount <= 0 || environments.length !== targetCount) return fallback;
  let deployed: string | undefined;
  for (const environment of environments) {
    const commit = normalizeCommitHash(environment.commit);
    if (!commit) return fallback;
    if (deployed && deployed !== commit) return fallback;
    deployed = commit;
  }
  return deployed || fallback;
}

function isResourceBusyError(error: unknown): boolean {
  return error instanceof UserFacingError && error.code === 'resource-busy';
}

function isBranchMonitorTargetError(error: unknown): boolean {
  return error instanceof UserFacingError && ['branch-monitor-diverged', 'branch-monitor-invalid-ref', 'branch-monitor-invalid-checkpoint'].includes(error.code);
}

function summarizeMonitorError(error: unknown): string {
  if (error instanceof GitCommandError) return `Git 检查命令失败（退出码 ${error.exitCode}）`;
  if (isBranchMonitorTargetError(error) && error instanceof UserFacingError) return redactSensitiveText(error.message).slice(0, 300);
  if (error instanceof Error) {
    const firstLine = error.message.split(/\r?\n/u, 1)[0]?.trim();
    return firstLine ? redactSensitiveText(firstLine).slice(0, 300) : '监听检查或发布失败';
  }
  return '监听检查或发布失败';
}

function redactSensitiveText(value: string): string {
  return value
    .replace(/([a-z][a-z\d+.-]*:\/\/)[^/@\s]+@/giu, '$1[redacted]@')
    .replace(/\b(password|token|secret|private[_ -]?key)\s*[:=]\s*[^\s,;]+/giu, '$1=[redacted]');
}
