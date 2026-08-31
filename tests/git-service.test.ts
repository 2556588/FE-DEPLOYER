import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CommandRunner } from '../src/main/services/command-runner';
import { GitService } from '../src/main/services/git-service';

describe('GitService', () => {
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
});
