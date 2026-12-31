import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { CommandResult } from '../src/main/services/command-runner';
import { CommandRunner } from '../src/main/services/command-runner';
import { BuildService, calculateDependencyFingerprint, createArtifactReleaseId, createReleaseId, type DependencyRuntime } from '../src/main/services/build-service';
import type { CommandSpec, ProjectConfig } from '../src/shared/config-types';
import type { GitService } from '../src/main/services/git-service';

class RecordingRunner extends CommandRunner {
  readonly calls: Array<{ program: string; args: string[] }> = [];

  override async run(spec: CommandSpec): Promise<CommandResult> {
    this.calls.push({ program: spec.program, args: [...spec.args] });
    return { code: 0, stdout: '', stderr: '' };
  }
}

describe('BuildService', () => {
  it('keeps release ids stable for clean commits and unique for volatile workspaces', () => {
    const stable = createReleaseId('main', '0123456789abcdef');
    expect(stable).toBe('main-0123456789ab');
    expect(createReleaseId('main', '0123456789abcdef')).toBe(stable);
    expect(createReleaseId('main', '0123456789abcdef', true)).not.toBe(stable);
    expect(createReleaseId('main', undefined)).toMatch(/^main-no-commit-\d+$/u);
    expect(createArtifactReleaseId('ABCDEF0123456789'.repeat(4))).toBe(`sha256-${'abcdef0123456789'.repeat(4)}`);
    expect(() => createArtifactReleaseId('not-a-digest')).not.toThrow();
  });

  it('rejects a build when the selected source commit changed', async () => {
    const git = {
      getStatus: async () => ({
        currentCommit: 'actual-commit',
        detached: true,
        dirty: false,
        modifiedFiles: [],
        untrackedFiles: [],
        stagedFiles: [],
      }),
    } as unknown as GitService;

    await expect(new BuildService().assertSourceCommit(git, {
      projectDirectory: 'C:\\projects\\demo',
      originalCommit: 'original-commit',
      originalDetached: false,
      targetRef: 'release',
      targetCommit: 'expected-commit',
      phase: 'switched',
    })).rejects.toMatchObject({
      code: 'source-mismatch',
      details: { expectedCommit: 'expected-commit', actualCommit: 'actual-commit' },
    });
  });

  it('makes artifact restoration idempotent and preserves output when the backup is missing', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fe-deployer-build-restore-idempotent-'));
    const outputDirectory = path.join(root, 'build');
    const backupDirectory = path.join(root, 'sessions', 'artifact-original');
    try {
      await fs.mkdir(outputDirectory, { recursive: true });
      await fs.mkdir(path.dirname(backupDirectory), { recursive: true });
      await fs.mkdir(backupDirectory, { recursive: true });
      await fs.writeFile(path.join(outputDirectory, 'index.html'), 'generated');
      await fs.writeFile(path.join(backupDirectory, 'index.html'), 'original');
      const preparation = {
        outputDirectory,
        backupDirectory,
        hadOutput: true,
        nodeModulesDirectory: path.join(root, 'node_modules'),
        hadNodeModules: false,
        dependenciesReused: false,
      };
      const service = new BuildService();
      await service.restoreArtifact(preparation);
      expect(await fs.readFile(path.join(outputDirectory, 'index.html'), 'utf8')).toBe('original');
      await service.restoreArtifact(preparation);
      expect(await fs.readFile(path.join(outputDirectory, 'index.html'), 'utf8')).toBe('original');

      await fs.rm(outputDirectory, { recursive: true, force: true });
      await fs.mkdir(outputDirectory, { recursive: true });
      await fs.writeFile(path.join(outputDirectory, 'index.html'), 'must-survive');
      await service.restoreArtifact({ ...preparation, backupDirectory: path.join(root, 'missing-backup') });
      expect(await fs.readFile(path.join(outputDirectory, 'index.html'), 'utf8')).toBe('must-survive');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('cleans an existing output directory for a package-less static project under clean policy', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fe-deployer-build-static-clean-'));
    try {
      const output = path.join(root, 'build');
      await fs.mkdir(output, { recursive: true });
      await fs.writeFile(path.join(output, 'old.txt'), 'old');
      const preparation = await new BuildService().prepareArtifact(
        {
          directory: root,
          packageManager: 'auto',
          installDependencies: true,
          install: { program: 'npm', args: ['ci'] },
          build: { program: 'npm', args: ['run', 'build'] },
          artifactDirectory: 'build',
          requiredFiles: ['index.html'],
        },
        path.join(root, 'sessions'),
        true,
        undefined,
        undefined,
        'clean',
      );

      expect(preparation.hadOutput).toBe(true);
      expect(preparation.backupDirectory).toBeUndefined();
      expect(await fs.stat(output).catch(() => undefined)).toBeUndefined();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('stages and restores an existing output directory for a package-less static project under preserve policy', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fe-deployer-build-static-preserve-'));
    try {
      const output = path.join(root, 'build');
      await fs.mkdir(output, { recursive: true });
      await fs.writeFile(path.join(output, 'index.html'), 'original');
      await fs.mkdir(path.join(root, 'sessions'), { recursive: true });
      const service = new BuildService();
      const preparation = await service.prepareArtifact(
        {
          directory: root,
          packageManager: 'auto',
          installDependencies: true,
          install: { program: 'npm', args: ['ci'] },
          build: { program: 'npm', args: ['run', 'build'] },
          artifactDirectory: 'build',
          requiredFiles: ['index.html'],
        },
        path.join(root, 'sessions'),
        true,
        undefined,
        undefined,
        'preserve',
      );

      expect(preparation.backupDirectory).toBeDefined();
      expect(await fs.stat(output).catch(() => undefined)).toBeUndefined();
      await service.restoreArtifact(preparation);
      expect(await fs.readFile(path.join(output, 'index.html'), 'utf8')).toBe('original');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('accepts an unchanged selected source commit', async () => {
    const git = {
      getStatus: async () => ({
        currentCommit: 'ABCDEF',
        detached: true,
        dirty: false,
        modifiedFiles: [],
        untrackedFiles: [],
        stagedFiles: [],
      }),
    } as unknown as GitService;

    await expect(new BuildService().assertSourceCommit(git, {
      projectDirectory: 'C:\\projects\\demo',
      originalCommit: 'original-commit',
      originalDetached: false,
      targetRef: 'release',
      targetCommit: 'abcdef',
      phase: 'switched',
    })).resolves.toBeUndefined();
  });

  it('cleans generated artifacts without staging the previous output', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fe-deployer-build-clean-artifact-'));
    try {
      const output = path.join(root, 'build');
      await fs.mkdir(output, { recursive: true });
      await fs.writeFile(path.join(output, 'old.txt'), 'old');
      await fs.writeFile(path.join(root, 'package.json'), JSON.stringify({ scripts: { build: 'webpack' } }));

      const preparation = await new BuildService().prepareArtifact(
        {
          directory: root,
          packageManager: 'npm',
          installDependencies: true,
          install: { program: 'npm', args: ['ci'] },
          build: { program: 'npm', args: ['run', 'build'] },
          artifactDirectory: 'build',
          requiredFiles: ['index.html'],
        },
        path.join(root, 'sessions'),
        true,
        undefined,
        undefined,
        'clean',
      );

      expect(preparation.backupDirectory).toBeUndefined();
      expect(await fs.stat(output).catch(() => undefined)).toBeUndefined();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('skips dependency installation when existing dependencies are explicitly reusable', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'fe-deployer-build-reuse-deps-'));
    try {
      await fs.writeFile(path.join(directory, 'package.json'), JSON.stringify({ scripts: { build: 'webpack' } }));
      await fs.mkdir(path.join(directory, 'node_modules'), { recursive: true });
      const runner = new RecordingRunner();
      await new BuildService(runner).installAndBuild({
        project: {
          directory,
          packageManager: 'npm',
          installDependencies: true,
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
        dependencyInstallPolicy: 'ifMissing',
      });

      expect(runner.calls).toEqual([{ program: 'npm', args: ['run', 'build'] }]);
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  it('reuses dependencies only while the lockfile fingerprint matches', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'fe-deployer-build-lock-cache-'));
    try {
      const project: ProjectConfig = {
        directory,
        packageManager: 'npm',
        installDependencies: true,
        install: { program: 'npm', args: ['ci'] },
        build: { program: 'npm', args: ['run', 'build'] },
        artifactDirectory: 'build',
        requiredFiles: ['index.html'],
      };
      await fs.writeFile(path.join(directory, 'package.json'), JSON.stringify({ scripts: { build: 'webpack' } }));
      await fs.writeFile(path.join(directory, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3 }));
      await fs.mkdir(path.join(directory, 'node_modules'), { recursive: true });
      const fingerprint = await calculateDependencyFingerprint(directory, project);
      await fs.writeFile(path.join(directory, 'node_modules', '.fe-deployer-dependency.json'), JSON.stringify({ fingerprint }));

      const runner = new RecordingRunner();
      await new BuildService(runner).installAndBuild({
        project,
        gitState: { projectDirectory: directory, originalCommit: '', originalDetached: false, targetRef: '', phase: 'switched' },
        sessionDirectory: directory,
        dependencyInstallPolicy: 'ifLockChanged',
      });
      expect(runner.calls).toEqual([
        { program: 'npm', args: ['--version'] },
        { program: 'npm', args: ['run', 'build'] },
      ]);

      await fs.writeFile(path.join(directory, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: { extra: true } }));
      const changedRunner = new RecordingRunner();
      await new BuildService(changedRunner).installAndBuild({
        project,
        gitState: { projectDirectory: directory, originalCommit: '', originalDetached: false, targetRef: '', phase: 'switched' },
        sessionDirectory: directory,
        dependencyInstallPolicy: 'ifLockChanged',
      });
      expect(changedRunner.calls).toEqual([
        { program: 'npm', args: ['--version'] },
        { program: 'npm', args: ['ci'] },
        { program: 'npm', args: ['run', 'build'] },
      ]);
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  it('uses Yarn classic lockfile mode when a project has yarn.lock only', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'fe-deployer-build-'));
    try {
      await fs.writeFile(path.join(directory, 'package.json'), JSON.stringify({ scripts: { build: 'webpack' } }));
      await fs.writeFile(path.join(directory, 'yarn.lock'), '# yarn lockfile v1\n');
      const runner = new RecordingRunner();
      const project: ProjectConfig = {
        directory,
        packageManager: 'auto',
        installDependencies: true,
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
          installDependencies: true,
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

  it('skips dependency installation entirely when the project disables it', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'fe-deployer-build-no-install-'));
    try {
      await fs.writeFile(path.join(directory, 'package.json'), JSON.stringify({ scripts: { build: 'webpack' } }));
      const runner = new RecordingRunner();
      await new BuildService(runner).installAndBuild({
        project: {
          directory,
          packageManager: 'npm',
          installDependencies: false,
          install: { program: 'npm', args: ['ci'] },
          build: { program: 'npm', args: ['run', 'build'] },
          artifactDirectory: 'build',
          requiredFiles: ['index.html'],
        },
        gitState: { projectDirectory: directory, originalCommit: '', originalDetached: false, targetRef: '', phase: 'switched' },
        sessionDirectory: directory,
        dependencyInstallPolicy: 'always',
      });

      expect(runner.calls).toEqual([{ program: 'npm', args: ['run', 'build'] }]);
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  it('invalidates dependency reuse when project package-manager configuration changes', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'fe-deployer-build-runtime-fingerprint-'));
    const project: ProjectConfig = {
      directory,
      packageManager: 'npm',
      installDependencies: true,
      install: { program: 'npm', args: ['ci'] },
      build: { program: 'npm', args: ['run', 'build'] },
      artifactDirectory: 'build',
      requiredFiles: ['index.html'],
    };
    const runtime: DependencyRuntime = {
      nodeVersion: 'v24.19.0',
      packageManager: 'npm',
      packageManagerVersion: '10.9.0',
      platform: 'win32',
      arch: 'x64',
    };
    try {
      await fs.writeFile(path.join(directory, 'package.json'), JSON.stringify({ dependencies: { react: '^18.3.1' } }));
      await fs.writeFile(path.join(directory, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3 }));
      await fs.writeFile(path.join(directory, '.npmrc'), 'legacy-peer-deps=true\n');
      const initial = await calculateDependencyFingerprint(directory, project, runtime);
      await fs.writeFile(path.join(directory, '.npmrc'), 'legacy-peer-deps=false\n');
      const changedConfig = await calculateDependencyFingerprint(directory, project, runtime);
      expect(changedConfig).not.toBe(initial);

      const changedManager = await calculateDependencyFingerprint(directory, project, {
        ...runtime,
        packageManagerVersion: '11.0.0',
      });
      expect(changedManager).not.toBe(changedConfig);
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }
  });
});
