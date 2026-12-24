import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { CommandSpec, DeployCommit, GitRef, GitSessionState, GitStatus } from '../../shared/config-types';
import { GitCommandError, UserFacingError } from '../../shared/errors';
import { CommandRunner, formatCommand, type CommandResult } from './command-runner';

export interface GitRunOptions {
  /** Exit codes that are documented as probe results for this invocation. */
  acceptExitCodes?: readonly number[];
}

export interface GitSwitchOptions {
  targetRef: string;
  refType: 'branch' | 'tag' | 'commit' | 'workspace';
  remote?: string;
  fetchBeforeBuild?: boolean;
  updateStrategy?: 'fastForwardOnly' | 'none';
  dirtyWorkspacePolicy?: 'block' | 'allow';
  restoreOriginalBranch?: boolean;
  submodules?: boolean;
  signal?: AbortSignal;
}

export class GitService {
  constructor(private readonly runner: CommandRunner = new CommandRunner()) {}

  async isRepository(directory: string, signal?: AbortSignal): Promise<boolean> {
    try {
      const result = await this.run(directory, ['rev-parse', '--is-inside-work-tree'], signal);
      return result.stdout.trim() === 'true';
    } catch (error) {
      rethrowIfCancelled(error);
      if (isGitExitCode(error, 128)) return false;
      throw error;
    }
  }

  async tryGetStatus(directory: string, signal?: AbortSignal): Promise<GitStatus | undefined> {
    try {
      return await this.getStatus(directory, signal);
    } catch (error) {
      rethrowIfCancelled(error);
      if (isGitExitCode(error, 128)) return undefined;
      throw error;
    }
  }

  async getStatus(directory: string, signal?: AbortSignal): Promise<GitStatus> {
    const [branchResult, commitResult, porcelainResult] = await Promise.all([
      this.run(directory, ['branch', '--show-current'], signal),
      this.run(directory, ['rev-parse', 'HEAD'], signal),
      this.run(directory, ['status', '--porcelain=v1', '-z'], signal),
    ]);
    const currentBranch = branchResult.stdout.trim() || undefined;
    const entries = porcelainResult.stdout.split('\0').filter(Boolean);
    const modifiedFiles: string[] = [];
    const untrackedFiles: string[] = [];
    const stagedFiles: string[] = [];
    for (const entry of entries) {
      const status = entry.slice(0, 2);
      const file = entry.slice(3).trim();
      if (!file) continue;
      if (status === '??') untrackedFiles.push(file);
      else {
        modifiedFiles.push(file);
        if (status[0] && status[0] !== ' ') stagedFiles.push(file);
      }
    }
    const operation = await this.detectOperation(directory, signal);
    return {
      currentBranch,
      currentCommit: commitResult.stdout.trim(),
      detached: !currentBranch,
      dirty: modifiedFiles.length > 0 || untrackedFiles.length > 0,
      modifiedFiles,
      untrackedFiles,
      stagedFiles,
      operation,
    };
  }

  async tryGetRemote(directory: string, remote = 'origin'): Promise<string | undefined> {
    try {
      const result = await this.run(directory, ['remote', 'get-url', remote]);
      return result.stdout.trim() || undefined;
    } catch (error) {
      if (isGitExitCode(error, 2)) return undefined;
      throw error;
    }
  }

  async fetch(directory: string, remote = 'origin', includeSubmodules = false, signal?: AbortSignal): Promise<void> {
    await this.run(directory, ['fetch', '--prune', '--tags', remote], signal);
    if (includeSubmodules) {
      await this.run(directory, ['submodule', 'update', '--init', '--recursive'], signal);
    }
  }

  async getRemoteBranchCommit(directory: string, remote: string, branch: string, signal?: AbortSignal): Promise<string> {
    if (!remote.trim() || !branch.trim() || remote.startsWith('-') || branch.startsWith('-')) {
      throw new UserFacingError('branch-monitor-invalid-ref', '远程名称和目标分支必须是有效值');
    }
    await this.fetch(directory, remote, false, signal);
    const ref = `refs/remotes/${remote}/${branch}`;
    await this.run(directory, ['check-ref-format', ref], signal);
    const result = await this.run(directory, ['rev-parse', '--verify', `${ref}^{commit}`], signal);
    const commit = result.stdout.trim();
    if (!isFullCommitHash(commit)) throw new UserFacingError('branch-monitor-invalid-ref', `远端分支 ${branch} 未解析为有效提交`);
    return commit.toLowerCase();
  }

  async getCommitSummaries(directory: string, fromCommit: string, toCommit: string, signal?: AbortSignal): Promise<Array<{ sha: string; subject: string }>> {
    if (!isFullCommitHash(fromCommit) || !isFullCommitHash(toCommit)) {
      throw new UserFacingError('branch-monitor-invalid-checkpoint', '分支监听检查点不是有效的完整提交 hash');
    }
    const ancestry = await this.run(directory, ['merge-base', '--is-ancestor', fromCommit, toCommit], signal, { acceptExitCodes: [1] });
    if (ancestry.code !== 0) throw new UserFacingError('branch-monitor-diverged', '远端分支已不再包含上次成功发布的提交，请检查分支是否被强制回退');
    const result = await this.run(directory, [
      'log', '--reverse', '--no-decorate', '--pretty=format:%H%x1f%s', `${fromCommit}..${toCommit}`,
    ], signal);
    return result.stdout.split(/\r?\n/u).filter(Boolean).map((line) => {
      const [sha, ...subjectParts] = line.split('\x1f');
      const normalized = sha?.trim().toLowerCase() || '';
      return { sha: isFullCommitHash(normalized) ? normalized : '', subject: subjectParts.join('\x1f') };
    }).filter((item) => item.sha && item.subject);
  }

  /**
   * 列出 fromCommit..toCommit 之间的提交（不含 fromCommit）。
   * fromCommit 来自远端指针文件，必须校验为完整 40 位十六进制 hash 后才允许进入 git 参数。
   */
  async listCommits(directory: string, fromCommit: string, toCommit: string, signal?: AbortSignal): Promise<DeployCommit[]> {
    if (!isFullCommitHash(fromCommit)) throw new UserFacingError('deploy-preview-invalid', '当前线上版本不是有效的完整提交 hash，已拒绝对比');
    if (!isFullCommitHash(toCommit)) throw new UserFacingError('deploy-preview-invalid', '目标版本不是有效的完整提交 hash，已拒绝对比');
    const result = await this.run(directory, [
      'log',
      '--max-count=50',
      '--no-decorate',
      '--date=iso-strict',
      '--pretty=format:%H%x1f%h%x1f%an%x1f%ad%x1f%s',
      `${fromCommit}..${toCommit}`,
    ], signal);
    return result.stdout.split('\n').map((line) => line.split('\x1f')).filter((parts): parts is [string, string, string, string, string] =>
      parts.length === 5 && parts.every((part) => part.length > 0),
    ).map(([fullHash, shortHash, author, date, subject]) => ({ fullHash, shortHash, author, date, subject }));
  }

  /**
   * 最近一次提交的 epoch 秒；仓库无提交或命令失败时返回 undefined。
   * 仅用于“跳过构建”模式下提示产物可能过期，不参与任何分支操作。
   */
  async lastCommitTime(directory: string, signal?: AbortSignal): Promise<number | undefined> {
    try {
      const result = await this.run(directory, ['log', '-1', '--format=%ct'], signal);
      const value = Number.parseInt(result.stdout.trim(), 10);
      return Number.isFinite(value) ? value : undefined;
    } catch (error) {
      rethrowIfCancelled(error);
      return undefined;
    }
  }

  async listRefs(directory: string, remote = 'origin', signal?: AbortSignal): Promise<GitRef[]> {
    const format = '%(refname)%09%(objectname)%09%(subject)%09%(authordate:iso-strict)%09%(upstream:short)';
    const result = await this.run(directory, [
      'for-each-ref',
      `--format=${format}`,
      'refs/heads',
      `refs/remotes/${remote}`,
      'refs/tags',
    ], signal);
    const refs: GitRef[] = [];
    for (const line of result.stdout.split(/\r?\n/u).filter(Boolean)) {
      const [name, commit, subject, authorDate, upstream] = line.split('\t');
      if (!name || !commit) continue;
      let type: GitRef['type'];
      let displayName: string;
      if (name.startsWith(`refs/remotes/${remote}/`)) {
        type = 'remoteBranch';
        displayName = name.slice(`refs/remotes/${remote}/`.length);
        if (displayName === 'HEAD') continue;
      } else if (name.startsWith('refs/tags/')) {
        type = 'tag';
        displayName = name.slice('refs/tags/'.length);
      } else if (name.startsWith('refs/heads/')) {
        type = 'localBranch';
        displayName = name.slice('refs/heads/'.length);
      } else {
        continue;
      }
      refs.push({ type, name, displayName, commit, subject, authorDate, upstream: upstream || undefined });
    }
    return refs;
  }

  async switchAndRecord(directory: string, options: GitSwitchOptions): Promise<GitSessionState> {
    const status = await this.getStatus(directory, options.signal);
    if (status.operation) {
      throw new UserFacingError('git-operation-in-progress', '项目当前处于 Git 合并、变基或拣选处理中，请先完成或取消该操作');
    }
    const state: GitSessionState = {
      projectDirectory: path.resolve(directory),
      originalBranch: status.currentBranch,
      originalCommit: status.currentCommit,
      originalDetached: status.detached,
      targetRef: options.targetRef,
      phase: 'recorded',
    };
    if (options.refType === 'workspace' || !options.targetRef.trim()) {
      if (options.submodules) await this.updateSubmodules(directory, options.signal);
      state.targetCommit = status.currentCommit;
      return state;
    }
    if (status.dirty && options.dirtyWorkspacePolicy !== 'allow') {
      throw new UserFacingError('dirty-worktree', '当前项目有未提交变更，默认禁止切换分支以避免覆盖本地修改');
    }
    if (options.fetchBeforeBuild) await this.fetch(directory, options.remote || 'origin', options.submodules === true, options.signal);
    else if (options.submodules) await this.updateSubmodules(directory, options.signal);
    const target = await this.resolveRef(directory, options.targetRef, options.refType, options.remote || 'origin', options.signal);
    state.targetCommit = target.commit;
    if (options.refType === 'branch') {
      await this.switchBranch(directory, options.targetRef, options.remote || 'origin', target.commit, options.updateStrategy || 'fastForwardOnly', options.signal);
    } else if (options.refType === 'tag') {
      await this.run(directory, ['switch', '--detach', `refs/tags/${options.targetRef}`], options.signal);
    } else {
      await this.run(directory, ['switch', '--detach', target.commit], options.signal);
    }
    state.phase = 'switched';
    return state;
  }

  private async updateSubmodules(directory: string, signal?: AbortSignal): Promise<void> {
    await this.run(directory, ['submodule', 'update', '--init', '--recursive'], signal);
  }

  async restore(state: GitSessionState): Promise<void> {
    const directory = state.projectDirectory;
    const current = await this.getStatus(directory);
    if (current.dirty) {
      throw new UserFacingError('restore-dirty-worktree', '构建期间产生了未提交变更，已停止自动恢复，请人工检查项目目录');
    }
    if (state.originalDetached) {
      await this.run(directory, ['switch', '--detach', state.originalCommit]);
    } else if (state.originalBranch) {
      await this.run(directory, ['switch', state.originalBranch]);
    }
  }

  async resolveRef(directory: string, ref: string, refType: GitSwitchOptions['refType'], remote = 'origin', signal?: AbortSignal): Promise<{ commit: string; name: string }> {
    throwIfCancelled(signal);
    const trimmed = ref.trim();
    if (!trimmed) throw new UserFacingError('missing-ref', '未选择要打包的分支或提交');
    if (refType === 'commit') {
      try {
        const commit = (await this.run(directory, ['rev-parse', '--verify', `${trimmed}^{commit}`], signal)).stdout.trim();
        return { commit, name: commit };
      } catch (error) {
        rethrowIfCancelled(error);
        if (isGitExitCode(error, 128)) throw new UserFacingError('ref-not-found', `找不到 Git 引用：${trimmed}`);
        throw error;
      }
    }
    const candidates = refType === 'tag'
      ? [`refs/tags/${trimmed}`]
      : [`refs/remotes/${remote}/${trimmed}`, `refs/heads/${trimmed}`];
    for (const candidate of candidates) {
      try {
        const commit = (await this.run(directory, ['rev-parse', '--verify', `${candidate}^{commit}`], signal)).stdout.trim();
        if (commit) return { commit, name: candidate };
      } catch (error) {
        rethrowIfCancelled(error);
        if (isGitExitCode(error, 128)) continue;
        throw error;
      }
    }
    throw new UserFacingError('ref-not-found', `找不到 Git 引用：${trimmed}`);
  }

  private async switchBranch(directory: string, branch: string, remote: string, targetCommit: string, updateStrategy: 'fastForwardOnly' | 'none', signal?: AbortSignal): Promise<void> {
    const localExists = await this.refExists(directory, `refs/heads/${branch}`, signal);
    if (!localExists) {
      const remoteExists = await this.refExists(directory, `refs/remotes/${remote}/${branch}`, signal);
      if (!remoteExists) throw new UserFacingError('branch-not-found', `本地或远端都找不到分支：${branch}`);
      await this.run(directory, ['switch', '--track', '-c', branch, `${remote}/${branch}`], signal);
      return;
    }
    await this.run(directory, ['switch', branch], signal);
    if (updateStrategy === 'fastForwardOnly') {
      const current = (await this.run(directory, ['rev-parse', 'HEAD'], signal)).stdout.trim();
      if (current !== targetCommit) {
        await this.run(directory, ['merge', '--ff-only', targetCommit], signal);
        const afterMerge = (await this.run(directory, ['rev-parse', 'HEAD'], signal)).stdout.trim();
        if (afterMerge.toLowerCase() !== targetCommit.toLowerCase()) {
          throw new UserFacingError(
            'git-fast-forward-failed',
            `本地分支未能 fast-forward 到目标提交：期望 ${targetCommit}，实际 ${afterMerge || '未知'}`,
            { targetCommit, actualCommit: afterMerge, branch },
          );
        }
      }
    }
  }

  private async refExists(directory: string, ref: string, signal?: AbortSignal): Promise<boolean> {
    try {
      const result = await this.run(directory, ['show-ref', '--verify', '--quiet', ref], signal, { acceptExitCodes: [1] });
      return result.code === 0;
    } catch (error) {
      rethrowIfCancelled(error);
      if (isGitExitCode(error, 1)) return false;
      throw error;
    }
  }

  private async detectOperation(directory: string, signal?: AbortSignal): Promise<GitStatus['operation']> {
    const gitDirResult = await this.run(directory, ['rev-parse', '--git-dir'], signal);
    const gitDir = path.resolve(directory, gitDirResult.stdout.trim());
    const checks: Array<[string, GitStatus['operation']]> = [
      ['MERGE_HEAD', 'merge'],
      ['rebase-merge', 'rebase'],
      ['rebase-apply', 'rebase'],
      ['CHERRY_PICK_HEAD', 'cherry-pick'],
    ];
    for (const [marker, operation] of checks) {
      throwIfCancelled(signal);
      try {
        await fs.stat(path.join(gitDir, marker));
        return operation;
      } catch {
        // Marker absent.
      }
    }
    return undefined;
  }

  private async run(directory: string, args: string[], signal?: AbortSignal, options: GitRunOptions = {}): Promise<CommandResult> {
    const spec: CommandSpec = { program: 'git', args };
    const result = await this.runner.run(spec, { cwd: directory, timeoutMs: 120000, env: { GIT_TERMINAL_PROMPT: '0' }, signal });
    throwIfCancelled(signal);
    const acceptedExitCodes = new Set([0, ...(options.acceptExitCodes || [])]);
    if (!acceptedExitCodes.has(result.code) || result.termination || result.terminationFailure) {
      throw new GitCommandError({
        command: formatCommand(spec),
        cwd: directory,
        exitCode: result.code,
        stdout: result.stdout,
        stderr: result.stderr,
        termination: result.termination,
        terminationFailure: result.terminationFailure,
        diagnostics: result.diagnostics,
      });
    }
    return result;
  }
}

function throwIfCancelled(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new UserFacingError('cancelled', '操作已取消');
}

function rethrowIfCancelled(error: unknown): void {
  if (error instanceof UserFacingError && error.code === 'cancelled') throw error;
}

function isGitExitCode(error: unknown, exitCode: number): boolean {
  return error instanceof GitCommandError && error.exitCode === exitCode;
}

/** 完整 40 位十六进制提交 hash；远端指针内容必须通过该校验才允许进入 git 参数。 */
export function isFullCommitHash(value: string): boolean {
  return /^[0-9a-f]{40}$/iu.test(value);
}
