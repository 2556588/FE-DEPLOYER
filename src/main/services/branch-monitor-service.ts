import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { GitService } from './git-service';
import type { BranchMonitorCheckRecord, StoredDeployConfig } from '../../shared/config-types';
import { GitCommandError, UserFacingError } from '../../shared/errors';

export interface BranchMonitorUpdate {
  configId: string;
  configName: string;
  branch: string;
  pendingCommit: string;
  commits: Array<{ sha: string; subject: string }>;
  requireDeployConfirm: boolean;
  phase: 'updateAvailable' | 'deploying' | 'error';
  lastError?: string;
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
  deploy: (config: StoredDeployConfig, releaseNotes: string) => Promise<{ status: string }>;
  onUpdate: (update: BranchMonitorUpdate) => void;
  onCheck?: (record: BranchMonitorCheckRecord) => void;
  isProjectBusy?: (config: StoredDeployConfig) => boolean;
  setInterval?: typeof globalThis.setInterval;
  clearInterval?: typeof globalThis.clearInterval;
}

export class BranchMonitorService {
  private readonly checkpoints = new Map<string, MonitorCheckpoint>();
  private readonly inFlight = new Map<string, Promise<BranchMonitorCheckRecord | undefined>>();
  private readonly lastCheckAt = new Map<string, number>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private loaded = false;
  private loadPromise: Promise<void> | undefined;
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
      return [this.toUpdate(config, state)];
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

  async checkNow(configId: string): Promise<BranchMonitorCheckRecord | undefined> {
    const existingCheck = this.inFlight.get(configId);
    if (existingCheck) return existingCheck;
    const check = this.performCheck(configId);
    this.inFlight.set(configId, check);
    try {
      return await check;
    } finally {
      if (this.inFlight.get(configId) === check) this.inFlight.delete(configId);
    }
  }

  private async performCheck(configId: string): Promise<BranchMonitorCheckRecord | undefined> {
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
    const startingCheckpoint = state.checkpointCommit;
    try {
      this.checkpoints.set(configId, state);
      if (config.source.refType !== 'branch' || !config.source.defaultRef || !config.project.directory) {
        resultRecord = this.appendCheck(state, { configId, branch: config.source.defaultRef, checkpointCommit: state.checkpointCommit, outcome: 'invalidTarget', message: '监听需要有效的目标分支和项目目录' });
        await this.saveHistoryBestEffort();
        return resultRecord;
      }
      if (this.options.isProjectBusy?.(config)) {
        resultRecord = this.appendCheck(state, { configId, branch: config.source.defaultRef, checkpointCommit: state.checkpointCommit, outcome: 'skippedBusy', message: '项目当前有发布任务，跳过本次检查' });
        await this.saveHistoryBestEffort();
        return resultRecord;
      }
      remoteCommit = await this.options.git.getRemoteBranchCommit(config.project.directory, config.source.remote || 'origin', config.source.defaultRef);
      if (!state.checkpointCommit) {
        state.checkpointCommit = remoteCommit;
        state.pendingCommit = undefined;
        state.commits = undefined;
        state.lastError = undefined;
        checkOutcome = 'baseline';
        recordMessage = '首次检查，记录远端提交作为基线';
      } else if (state.checkpointCommit !== remoteCommit) {
        const commits = await this.options.git.getCommitSummaries(config.project.directory, state.checkpointCommit, remoteCommit);
        commitCount = commits.length;
        if (commits.length) {
          const isNewPendingCommit = state.pendingCommit !== remoteCommit;
          state.pendingCommit = remoteCommit;
          state.commits = commits;
          if (isNewPendingCommit) state.ignoredPromptCommit = undefined;
          this.checkpoints.set(configId, state);
          await this.saveState();
          if (config.branchMonitor.autoDeploy && !config.deployment.requireDeployConfirm) {
            publishAttempted = true;
            await this.publish(config, state, commits.map(({ sha, subject }) => `${sha} ${subject}`).join('\n'));
            publishSucceeded = true;
            checkOutcome = 'publishSuccess';
            recordMessage = '自动发布成功';
          } else if (isNewPendingCommit && state.ignoredPromptCommit !== remoteCommit) {
            this.options.onUpdate(this.toUpdate(config, state));
            checkOutcome = 'updateAvailable';
            recordMessage = '发现新提交，等待确认发布';
          } else {
            checkOutcome = 'updateAvailable';
            recordMessage = '存在待发布提交';
          }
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
      resultRecord = this.appendCheck(state, { configId, branch: config.source.defaultRef, remoteCommit, checkpointCommit: startingCheckpoint, outcome: checkOutcome, commitCount, message: recordMessage });
      checkRecorded = true;
      this.checkpoints.set(configId, state);
      await this.saveState();
    } catch (error) {
      state.lastError = summarizeMonitorError(error);
      checkOutcome = publishAttempted && !publishSucceeded
        ? 'publishFailed'
        : isBranchMonitorTargetError(error) ? 'invalidTarget' : 'checkFailed';
      recordMessage = state.lastError;
      if (!checkRecorded) resultRecord = this.appendCheck(state, { configId, branch: config.source.defaultRef, remoteCommit, checkpointCommit: startingCheckpoint, outcome: checkOutcome, commitCount, message: recordMessage });
      this.checkpoints.set(configId, state);
      await this.saveHistoryBestEffort();
      if (state.pendingCommit) this.options.onUpdate({ ...this.toUpdate(config, state), phase: 'error', lastError: state.lastError });
    }
    return resultRecord;
  }

  async resolvePending(configId: string, outcome: 'deployed' | 'dismissed', releaseNotes?: string, confirmation?: string): Promise<void> {
    await this.loadState();
    const config = (await this.options.listConfigs()).find((item) => item.id === configId);
    const state = this.checkpoints.get(configId);
    if (!config || !state?.pendingCommit) return;
    if (outcome === 'dismissed') {
      state.ignoredPromptCommit = state.pendingCommit;
      await this.saveState();
      return;
    }
    if (config.deployment.requireDeployConfirm && confirmation !== config.displayName) {
      throw new Error('发布前必须输入完整配置名称确认');
    }
    const checkpointCommit = state.checkpointCommit;
    const targetCommit = state.pendingCommit;
    const commitCount = state.commits?.length;
    let recorded = false;
    try {
      await this.publish(config, state, releaseNotes?.trim() || (state.commits || []).map(({ sha, subject }) => `${sha} ${subject}`).join('\n'));
      this.appendCheck(state, { configId, branch: config.source.defaultRef, remoteCommit: targetCommit, checkpointCommit, outcome: 'publishSuccess', commitCount, message: '确认发布成功' });
      recorded = true;
      await this.saveHistoryBestEffort();
    } catch (error) {
      const message = summarizeMonitorError(error);
      if (!recorded) this.appendCheck(state, { configId, branch: config.source.defaultRef, remoteCommit: targetCommit, checkpointCommit, outcome: 'publishFailed', commitCount, message });
      await this.saveHistoryBestEffort();
      throw error;
    }
  }

  private async publish(config: StoredDeployConfig, state: MonitorCheckpoint, notes: string): Promise<void> {
    if (!state.pendingCommit || !notes) return;
    this.options.onUpdate(this.toUpdate(config, state, 'deploying'));
    const result = await this.options.deploy(config, notes.slice(0, 4096));
    if (result.status !== 'success') throw new Error('自动发布未成功完成');
    state.checkpointCommit = state.pendingCommit;
    state.pendingCommit = undefined;
    state.commits = undefined;
    state.lastError = undefined;
  }

  private async checkAll(): Promise<void> {
    try {
      const configs = await this.options.listConfigs();
      const now = Date.now();
      for (const config of configs) {
        if (config.branchMonitor.enabled && now - (this.lastCheckAt.get(config.id) || 0) >= config.branchMonitor.intervalMinutes * 60_000) {
          this.lastCheckAt.set(config.id, now);
          await this.checkNow(config.id);
        }
      }
    } catch { /* 某配置读取错误不应终止后台监听器 */ }
  }

  private toUpdate(config: StoredDeployConfig, state: MonitorCheckpoint, phase: BranchMonitorUpdate['phase'] = 'updateAvailable'): BranchMonitorUpdate {
    return { configId: config.id, configName: config.displayName, branch: config.source.defaultRef, pendingCommit: state.pendingCommit || '', commits: state.commits || [], requireDeployConfirm: Boolean(config.deployment.requireDeployConfirm), phase, lastError: state.lastError };
  }

  private async loadState(): Promise<void> {
    if (this.loaded) return;
    if (!this.loadPromise) {
      this.loadPromise = (async () => {
        try {
          const records = JSON.parse(await fs.readFile(this.options.stateFile, 'utf8')) as MonitorCheckpoint[];
          for (const record of records) {
            if (!record || typeof record.configId !== 'string') continue;
            if (record.history) record.history = record.history.slice(0, 50);
            this.checkpoints.set(record.configId, record);
          }
        } catch { /* missing state file is a clean first run */ }
        this.loaded = true;
      })();
    }
    await this.loadPromise;
  }

  private async saveState(): Promise<void> {
    await fs.mkdir(path.dirname(this.options.stateFile), { recursive: true });
    const temporary = `${this.options.stateFile}.${process.pid}.tmp`;
    await fs.writeFile(temporary, JSON.stringify([...this.checkpoints.values()], null, 2), { mode: 0o600 });
    await fs.rename(temporary, this.options.stateFile);
  }

  private appendCheck(state: MonitorCheckpoint, record: Omit<BranchMonitorCheckRecord, 'checkedAt'>): BranchMonitorCheckRecord {
    const logged: BranchMonitorCheckRecord = { ...record, checkedAt: new Date().toISOString(), message: record.message?.slice(0, 300) };
    state.history = [logged, ...(state.history || [])].slice(0, 50);
    try { this.options.onCheck?.(logged); } catch { /* UI notification failure must not affect the monitor */ }
    return logged;
  }

  private async saveHistoryBestEffort(): Promise<void> {
    try { await this.saveState(); } catch { /* 历史文件写入失败不应中断监听或发布 */ }
  }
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
