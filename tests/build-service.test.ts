import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { CommandResult } from '../src/main/services/command-runner';
import { CommandRunner } from '../src/main/services/command-runner';
import { BuildService } from '../src/main/services/build-service';
import type { CommandSpec, ProjectConfig } from '../src/shared/config-types';

class RecordingRunner extends CommandRunner {
  readonly calls: Array<{ program: string; args: string[] }> = [];

  override async run(spec: CommandSpec): Promise<CommandResult> {
    this.calls.push({ program: spec.program, args: [...spec.args] });
    return { code: 0, stdout: '', stderr: '' };
  }
}

describe('BuildService', () => {
  it('uses Yarn classic lockfile mode when a project has yarn.lock only', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'fe-deployer-build-'));
    try {
      await fs.writeFile(path.join(directory, 'package.json'), JSON.stringify({ scripts: { build: 'webpack' } }));
      await fs.writeFile(path.join(directory, 'yarn.lock'), '# yarn lockfile v1\n');
      const runner = new RecordingRunner();
      const project: ProjectConfig = {
        directory,
        packageManager: 'auto',
        install: { program: 'npm', args: ['ci'] },
        build: { program: 'npm', args: ['run', 'build'] },
        artifactDirectory: 'build',
        requiredFiles: ['index.html'],
      };

      await new BuildService(runner).installAndBuild({
        project,
        gitState: {
          projectDirectory: directory,
          originalCommit: '',
          originalDetached: false,
          targetRef: '',
          phase: 'switched',
        },
        sessionDirectory: directory,
      });

      expect(runner.calls).toEqual([
        { program: 'yarn', args: ['install', '--frozen-lockfile'] },
        { program: 'yarn', args: ['run', 'build'] },
      ]);
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  it('uses Yarn Berry immutable mode when the project declares Yarn 2+', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'fe-deployer-build-berry-'));
    try {
      await fs.writeFile(path.join(directory, 'package.json'), JSON.stringify({ packageManager: 'yarn@4.10.3', scripts: { build: 'webpack' } }));
      await fs.writeFile(path.join(directory, 'yarn.lock'), '# yarn lockfile v1\n');
      const runner = new RecordingRunner();
      await new BuildService(runner).installAndBuild({
        project: {
          directory,
          packageManager: 'auto',
          install: { program: 'npm', args: ['ci'] },
          build: { program: 'npm', args: ['run', 'build'] },
          artifactDirectory: 'build',
          requiredFiles: ['index.html'],
        },
        gitState: {
          projectDirectory: directory,
          originalCommit: '',
          originalDetached: false,
          targetRef: '',
          phase: 'switched',
        },
        sessionDirectory: directory,
      });

      expect(runner.calls[0]).toEqual({ program: 'yarn', args: ['install', '--immutable'] });
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }
  });
});
