import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CommandRunner, type CommandResult } from '../src/main/services/command-runner';
import { GitService } from '../src/main/services/git-service';
import type { CommandSpec } from '../src/shared/config-types';

class ScriptedRunner extends CommandRunner {
  readonly calls: CommandSpec[] = [];

  constructor(private readonly respond: (spec: CommandSpec) => CommandResult) {
    super();
  }

  override async run(spec: CommandSpec): Promise<CommandResult> {
    this.calls.push({ program: spec.program, args: [...spec.args] });
    return this.respond(spec);
  }
}

describe('GitService', () => {
  it('returns commit summaries oldest first with full 40-character hashes', async () => {
    const first = 'b'.repeat(40);
    const second = 'c'.repeat(40);
    const runner = new ScriptedRunner((spec) => spec.args[0] === 'log'
      ? { code: 0, stdout: `${first}\u001fadd page\n${second}\u001ffix menu\n`, stderr: '' }
      : { code: 0, stdout: '', stderr: '' });
    const summaries = await new GitService(runner).getCommitSummaries('C:\\project', 'a'.repeat(40), 'd'.repeat(40));
    expect(summaries).toEqual([{ sha: first, subject: 'add page' }, { sha: second, subject: 'fix menu' }]);
    expect(runner.calls.find((call) => call.args[0] === 'log')?.args).toContain(`${'a'.repeat(40)}..${'d'.repeat(40)}`);
    expect(runner.calls.find((call) => call.args[0] === 'log')?.args).toContain('--pretty=format:%H%x1f%s');
  });

  it('drops commit summary lines whose hash is not a full commit hash', async () => {
    const full = 'e'.repeat(40);
    const runner = new ScriptedRunner((spec) => spec.args[0] === 'log'
      ? { code: 0, stdout: `shortsha\u001flegacy line\n${full}\u001freal commit\n`, stderr: '' }
      : { code: 0, stdout: '', stderr: '' });
    const summaries = await new GitService(runner).getCommitSummaries('C:\\project', 'a'.repeat(40), 'd'.repeat(40));
    expect(summaries).toEqual([{ sha: full, subject: 'real commit' }]);
  });

  it('fetches and resolves a named remote branch to a full commit hash', async () => {
    const commit = 'd'.repeat(40);
    const runner = new ScriptedRunner((spec) => spec.args[0] === 'rev-parse'
      ? { code: 0, stdout: `${commit}\n`, stderr: '' }
      : { code: 0, stdout: '', stderr: '' });
    await expect(new GitService(runner).getRemoteBranchCommit('C:\\project', 'origin', 'release/2026')).resolves.toBe(commit);
    expect(runner.calls.map((call) => call.args[0])).toEqual(['fetch', 'check-ref-format', 'rev-parse']);
  });

  it('switches a clean local branch and restores the original branch', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'fe-deployer-git-'));
    const runner = new CommandRunner();
    const run = (args: string[]) => runner.run({ program: 'git', args }, { cwd: directory });
    try {
      await run(['init', '-b', 'main']);
      await run(['config', 'user.email', 'fe-deployer@example.invalid']);
      await run(['config', 'user.name', 'FE Deployer Test']);
      await fs.writeFile(path.join(directory, 'package.json'), '{}');
      await run(['add', '.']);
      await run(['commit', '-m', 'initial']);
      await run(['switch', '-c', 'release']);
      await fs.writeFile(path.join(directory, 'branch.txt'), 'release');
      await run(['add', '.']);
      await run(['commit', '-m', 'release']);
      await run(['switch', 'main']);

      const service = new GitService(runner);
      const state = await service.switchAndRecord(directory, {
        targetRef: 'release',
        refType: 'branch',
        fetchBeforeBuild: false,
        updateStrategy: 'fastForwardOnly',
        dirtyWorkspacePolicy: 'block',
      });
      expect((await service.getStatus(directory)).currentBranch).toBe('release');
      expect(state.originalBranch).toBe('main');
      await service.restore(state);
      expect((await service.getStatus(directory)).currentBranch).toBe('main');
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  it('blocks a dirty worktree by default', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'fe-deployer-git-dirty-'));
    const runner = new CommandRunner();
    const run = (args: string[]) => runner.run({ program: 'git', args }, { cwd: directory });
    try {
      await run(['init', '-b', 'main']);
      await run(['config', 'user.email', 'fe-deployer@example.invalid']);
      await run(['config', 'user.name', 'FE Deployer Test']);
      await fs.writeFile(path.join(directory, 'file.txt'), 'one');
      await run(['add', '.']);
      await run(['commit', '-m', 'initial']);
      await run(['switch', '-c', 'release']);
      await run(['switch', 'main']);
      await fs.writeFile(path.join(directory, 'file.txt'), 'local-change');
      await expect(new GitService(runner).switchAndRecord(directory, {
        targetRef: 'release',
        refType: 'branch',
        fetchBeforeBuild: false,
        updateStrategy: 'fastForwardOnly',
        dirtyWorkspacePolicy: 'block',
      })).rejects.toThrow('未提交变更');
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  it('rejects a failed fetch instead of treating a non-zero exit as success', async () => {
    const runner = new ScriptedRunner((spec) => spec.args[0] === 'fetch'
      ? { code: 128, stdout: '', stderr: 'fatal: unable to access remote' }
      : { code: 0, stdout: '', stderr: '' });
    const service = new GitService(runner);

    await expect(service.fetch('C:\\projects\\demo')).rejects.toMatchObject({
      code: 'git-command-failed',
      command: 'git fetch --prune --tags origin',
      cwd: 'C:\\projects\\demo',
      exitCode: 128,
      stderr: 'fatal: unable to access remote',
    });
  });

  it('maps only the known missing-ref probe to ref-not-found', async () => {
    const runner = new ScriptedRunner((spec) => spec.args[0] === 'rev-parse'
      ? { code: 128, stdout: '', stderr: "fatal: ambiguous argument 'missing'" }
      : { code: 0, stdout: '', stderr: '' });
    const service = new GitService(runner);

    await expect(service.resolveRef('C:\\projects\\demo', 'missing', 'branch')).rejects.toMatchObject({
      code: 'ref-not-found',
    });
    expect(runner.calls).toHaveLength(2);
  });

  it('does not hide an unexpected Git failure while probing refs', async () => {
    const runner = new ScriptedRunner((spec) => spec.args[0] === 'rev-parse'
      ? { code: 129, stdout: '', stderr: 'fatal: invalid option' }
      : { code: 0, stdout: '', stderr: '' });

    await expect(new GitService(runner).resolveRef('C:\\projects\\demo', 'broken', 'branch'))
      .rejects.toMatchObject({ code: 'git-command-failed', exitCode: 129 });
  });

  it('treats the Git outside-repository probe as false but propagates other failures', async () => {
    const outside = new GitService(new ScriptedRunner(() => ({
      code: 128,
      stdout: '',
      stderr: 'fatal: not a git repository',
    })));
    await expect(outside.isRepository('C:\\projects\\plain')).resolves.toBe(false);

    const broken = new GitService(new ScriptedRunner(() => ({
      code: 129,
      stdout: '',
      stderr: 'fatal: invalid option',
    })));
    await expect(broken.isRepository('C:\\projects\\plain'))
      .rejects.toMatchObject({ code: 'git-command-failed', exitCode: 129 });
  });
});

describe('GitService listCommits (deploy preview)', () => {
  it('lists commits between two hashes and rejects invalid hashes', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'fe-deployer-git-log-'));
    const runner = new CommandRunner();
    const run = (args: string[]) => runner.run({ program: 'git', args }, { cwd: directory });
    try {
      await run(['init', '-b', 'main']);
      await run(['config', 'user.email', 'fe-deployer@example.invalid']);
      await run(['config', 'user.name', 'FE Deployer Test']);
      await fs.writeFile(path.join(directory, 'a.txt'), 'a');
      await run(['add', '.']);
      await run(['commit', '-m', 'first']);
      const first = (await run(['rev-parse', 'HEAD'])).stdout.trim();
      await fs.writeFile(path.join(directory, 'b.txt'), 'b');
      await run(['add', '.']);
      await run(['commit', '-m', 'second change']);
      const second = (await run(['rev-parse', 'HEAD'])).stdout.trim();

      const service = new GitService(runner);
      const commits = await service.listCommits(directory, first, second);
      expect(commits).toHaveLength(1);
      expect(commits[0]).toMatchObject({ fullHash: second, author: 'FE Deployer Test', subject: 'second change' });
      expect(commits[0]!.shortHash.length).toBeGreaterThan(3);
      expect(commits[0]!.date).toContain(String(new Date().getFullYear()));

      expect(await service.listCommits(directory, second, second)).toEqual([]);
      await expect(service.listCommits(directory, 'not-a-hash', second)).rejects.toMatchObject({ code: 'deploy-preview-invalid' });
      await expect(service.listCommits(directory, first, '../escape')).rejects.toMatchObject({ code: 'deploy-preview-invalid' });
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }
  });
});
