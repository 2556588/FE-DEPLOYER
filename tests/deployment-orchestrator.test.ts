import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_CONFIG } from '../src/shared/config-schema';
import { UserFacingError } from '../src/shared/errors';
import { DeploymentOrchestrator, matchesAllowedRef, nodeVersionMatchesRuntime, validateConfig } from '../src/main/services/deployment-orchestrator';
import { RecoveryService } from '../src/main/services/recovery-service';
import { RemoteDeployService, type RemoteDeploymentState } from '../src/main/services/remote-deploy-service';
import type { BuildService } from '../src/main/services/build-service';
import type { ArchiveService } from '../src/main/services/archive-service';
import type { GitService } from '../src/main/services/git-service';
import type { SshConnection, SshService } from '../src/main/services/ssh-service';
import type { StoredDeployConfig } from '../src/shared/config-types';

describe('DeploymentOrchestrator', () => {
  it('enforces source option semantics before any deployment mutation', () => {
    expect(matchesAllowedRef('release/2026', 'release/*')).toBe(true);
    expect(matchesAllowedRef('feature/x', 'release/*')).toBe(false);
    // Node 版本断言从当前运行时推导：完整版本、主版本、主次版本应匹配，相邻版本应拒绝。
    // 不硬编码 24.19，避免测试只在特定 Node 版本的机器上通过。
    const runtimeVersion = process.version.replace(/^v/iu, '');
    const [runtimeMajor = 0, runtimeMinor = 0] = runtimeVersion.split('.').map(Number);
    expect(nodeVersionMatchesRuntime(runtimeVersion, process.version)).toBe(true);
    expect(nodeVersionMatchesRuntime(String(runtimeMajor), process.version)).toBe(true);
    expect(nodeVersionMatchesRuntime(`${runtimeMajor}.${runtimeMinor}`, process.version)).toBe(true);
    expect(nodeVersionMatchesRuntime(`${runtimeMajor + 1}`, process.version)).toBe(false);
    expect(nodeVersionMatchesRuntime(`${runtimeMajor}.${runtimeMinor + 1}`, process.version)).toBe(false);
    expect(nodeVersionMatchesRuntime('0.1', process.version)).toBe(false);
    const config = {
      ...structuredClone(DEFAULT_CONFIG),
      project: { ...structuredClone(DEFAULT_CONFIG.project), directory: 'C:/projects/demo' },
      server: { ...structuredClone(DEFAULT_CONFIG.server), host: 'host', username: 'deploy', remotePath: '/srv/app' },
      source: { ...structuredClone(DEFAULT_CONFIG.source), defaultRef: 'release', allowedRefs: ['main'] },
    };
    expect(() => validateConfig(config)).toThrow('allowedRefs');
    expect(() => validateConfig({
      ...config,
      source: { ...config.source, allowedRefs: ['release'] },
    })).not.toThrow();
    expect(() => validateConfig({
      ...config,
      source: { ...config.source, allowedRefs: ['release'], autoStash: true },
    })).toThrow('autoStash');
  });

  it('validates enhanced health check configuration before deployment', () => {
    const config: StoredDeployConfig = {
      ...structuredClone(DEFAULT_CONFIG),
      project: { ...structuredClone(DEFAULT_CONFIG.project), directory: 'C:/projects/demo' },
      server: { ...structuredClone(DEFAULT_CONFIG.server), host: 'host', username: 'deploy', remotePath: '/srv/app' },
      deployment: {
        ...structuredClone(DEFAULT_CONFIG.deployment),
        healthCheck: { enabled: true, url: 'https://a.invalid/health', timeoutMs: 1000, expectedStatus: 200, pattern: '([unbalanced' },
      },
    };
    expect(() => validateConfig(config)).toThrow('正则无效');
    expect(() => validateConfig({
      ...config,
      deployment: { ...config.deployment, healthCheck: { ...config.deployment.healthCheck, pattern: '"ok"', urls: ['notaurl'] } },
    })).toThrow('URL 无效');
    expect(() => validateConfig({
      ...config,
      deployment: { ...config.deployment, healthCheck: { ...config.deployment.healthCheck, pattern: '"ok"', urls: ['https://b.invalid/ping'] } },
    })).not.toThrow();
  });

  it('prepares the remote release while local restoration is still running', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fe-deployer-orchestrator-parallel-'));
    const projectDirectory = path.join(root, 'project');
    const events: string[] = [];
    const progressPhases: Array<{ phase: string; message: string }> = [];
    await fs.mkdir(path.join(projectDirectory, 'build'), { recursive: true });
    await fs.writeFile(path.join(projectDirectory, 'build', 'index.html'), '<h1>parallel</h1>');
    await fs.writeFile(path.join(projectDirectory, 'package.json'), '{}');
    const connection: SshConnection = {
      fingerprint: 'SHA256:test',
      exec: async () => ({ code: 0, stdout: 'ok', stderr: '' }),
      upload: async () => undefined,
      writeFile: async () => undefined,
      close: () => undefined,
    };
    const remoteState: RemoteDeploymentState = {
      targetPath: '/srv/site',
      packagePath: '/srv/.incoming/release.tar.gz',
      checksumPath: '/srv/.incoming/release.tar.gz.sha256',
      releasePath: '/srv/.releases/release',
      releaseRootPath: '/srv/.releases',
      versioned: true,
      releaseId: 'release',
    };
    const fakeBuild = {
      prepareArtifact: async () => ({
        outputDirectory: path.join(projectDirectory, 'build'),
        hadOutput: false,
        nodeModulesDirectory: path.join(projectDirectory, 'node_modules'),
        hadNodeModules: false,
        dependenciesReused: false,
      }),
      installAndBuild: async (options: { onOutput?: (message: string) => void; onBuildStart?: () => void }) => {
        options.onOutput?.('install-output');
        options.onBuildStart?.();
        options.onOutput?.('build-output');
      },
      validateArtifact: async () => ({ outputDirectory: path.join(projectDirectory, 'build'), sizeBytes: 1 }),
      restoreArtifact: async () => {
        events.push('local-restore-start');
        await new Promise<void>((resolve) => setTimeout(resolve, 50));
        events.push('local-restore-end');
      },
      cleanupDependencies: async () => undefined,
    } as unknown as BuildService;
    const fakeArchive = {
      create: async () => ({
        archivePath: path.join(root, 'release.tar.gz'),
        archiveName: 'release.tar.gz',
        sha256: 'checksum',
        sizeBytes: 1,
        outputDirectory: path.join(projectDirectory, 'build'),
        releaseId: 'release',
      }),
    } as unknown as ArchiveService;
    const fakeGit = {
      isRepository: async () => false,
      getStatus: async () => ({ currentCommit: '', detached: false, dirty: false, modifiedFiles: [], untrackedFiles: [], stagedFiles: [] }),
    } as unknown as GitService;
    let capturedRemoteOptions: { extractedSizeBytes?: number } | undefined;
    const fakeRemote = {
      prepare: async (options: { extractedSizeBytes?: number }) => {
        capturedRemoteOptions = options;
        events.push('remote-prepare-start');
        await new Promise<void>((resolve) => setTimeout(resolve, 10));
        events.push('remote-prepare-end');
        return remoteState;
      },
      activate: async () => ({ ...remoteState, activated: true }),
      healthCheck: async () => undefined,
      cleanup: async () => undefined,
      rollback: async () => undefined,
    } as unknown as RemoteDeployService;
    const fakeSsh = { connect: async () => connection } as unknown as SshService;
    const config: StoredDeployConfig = {
      ...structuredClone(DEFAULT_CONFIG),
      id: 'parallel',
      displayName: 'Parallel',
      project: { ...structuredClone(DEFAULT_CONFIG.project), directory: projectDirectory },
      server: { ...structuredClone(DEFAULT_CONFIG.server), host: 'test', username: 'deploy', remotePath: '/srv/site' },
      source: { ...structuredClone(DEFAULT_CONFIG.source), defaultRef: '', refType: 'branch' },
    };
    try {
      const result = await new DeploymentOrchestrator({
        workDirectory: path.join(root, 'sessions'),
        recovery: new RecoveryService(path.join(root, 'recovery')),
        git: fakeGit,
        build: fakeBuild,
        archive: fakeArchive,
        ssh: fakeSsh,
        remote: fakeRemote,
      }).execute({
        runtime: { config, credentials: { password: 'not-used-by-fake' } },
        config: { id: 'parallel', name: 'Parallel' },
        onProgress: ({ phase, message }) => progressPhases.push({ phase, message }),
      });

      expect(result.status).toBe('success');
      expect(result.metrics?.phaseMs).toHaveProperty('packaging');
      expect(result.metrics?.artifactBytes).toBe(1);
      expect(result.metrics?.dependencyCacheHit).toBe(false);
      // 发布结果携带配置标识，本地历史按配置回查依赖这两个字段。
      expect(result.configId).toBe('parallel');
      expect(result.configName).toBe('Parallel');
      // 磁盘预检需求依赖解压体积（产物目录未压缩大小）。
      expect(capturedRemoteOptions?.extractedSizeBytes).toBe(1);
      expect(progressPhases.find(({ message }) => message === 'build-output')?.phase).toBe('building');
      expect(events.indexOf('remote-prepare-start')).toBeGreaterThanOrEqual(0);
      expect(events.indexOf('remote-prepare-start')).toBeLessThan(events.indexOf('local-restore-end'));
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('skips branch switch, install and build when skipBuild is requested, publishing the existing artifact as-is', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fe-deployer-orchestrator-skip-build-'));
    const projectDirectory = path.join(root, 'project');
    const artifactFile = path.join(projectDirectory, 'build', 'index.html');
    const progressPhases: Array<{ phase: string; message: string }> = [];
    await fs.mkdir(path.join(projectDirectory, 'build'), { recursive: true });
    await fs.writeFile(artifactFile, '<h1>pre-built</h1>');
    const connection: SshConnection = {
      fingerprint: 'SHA256:test',
      exec: async () => ({ code: 0, stdout: 'ok', stderr: '' }),
      upload: async () => undefined,
      writeFile: async () => undefined,
      close: () => undefined,
    };
    const switchAndRecord = async (): Promise<never> => {
      throw new Error('skipBuild mode must not switch branches');
    };
    const fakeGit = {
      isRepository: async () => true,
      getStatus: async () => ({
        currentBranch: 'main',
        currentCommit: 'a'.repeat(40),
        detached: false,
        dirty: true,
        modifiedFiles: ['src/app.tsx'],
        untrackedFiles: [],
        stagedFiles: [],
      }),
      switchAndRecord,
    } as unknown as GitService;
    const fakeSsh = { connect: async () => connection } as unknown as SshService;
    const config: StoredDeployConfig = {
      ...structuredClone(DEFAULT_CONFIG),
      id: 'skip-build',
      displayName: 'SkipBuild',
      project: { ...structuredClone(DEFAULT_CONFIG.project), directory: projectDirectory },
      server: { ...structuredClone(DEFAULT_CONFIG.server), host: 'test', username: 'deploy', remotePath: '/srv/site' },
      source: { ...structuredClone(DEFAULT_CONFIG.source), defaultRef: '', refType: 'workspace' },
    };
    const recovery = new RecoveryService(path.join(root, 'recovery'));
    try {
      const result = await new DeploymentOrchestrator({
        workDirectory: path.join(root, 'sessions'),
        recovery,
        git: fakeGit,
        ssh: fakeSsh,
        remote: new RemoteDeployService(),
      }).execute({
        runtime: { config, credentials: { password: 'not-used-by-fake' } },
        skipBuild: true,
        onProgress: ({ phase, message }) => progressPhases.push({ phase, message }),
      });

      expect(result.status).toBe('success');
      expect(result.message).toContain('跳过构建');
      // 产物目录原样保留，未被暂存、清理或移动。
      expect(await fs.readFile(artifactFile, 'utf8')).toContain('pre-built');
      // 脏工作区在跳过构建模式下不阻断，但会提示确认产物内容。
      expect(progressPhases.some(({ message }) => message.includes('未提交变更'))).toBe(true);
      expect(progressPhases.some(({ message }) => message.includes('跳过依赖安装与构建'))).toBe(true);
      // 本地没有被改动，不应留下“未完成的本地恢复任务”。
      expect(await recovery.listActive()).toHaveLength(0);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('rejects skipBuild when a branch/tag/commit ref is selected', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fe-deployer-orchestrator-skip-build-ref-'));
    const projectDirectory = path.join(root, 'project');
    await fs.mkdir(path.join(projectDirectory, 'build'), { recursive: true });
    await fs.writeFile(path.join(projectDirectory, 'build', 'index.html'), '<h1>pre-built</h1>');
    const fakeGit = {
      isRepository: async () => true,
      getStatus: async () => ({ currentBranch: 'main', currentCommit: 'a'.repeat(40), detached: false, dirty: false, modifiedFiles: [], untrackedFiles: [], stagedFiles: [] }),
      switchAndRecord: async (): Promise<never> => {
        throw new Error('skipBuild rejection must happen before any branch operation');
      },
    } as unknown as GitService;
    const config: StoredDeployConfig = {
      ...structuredClone(DEFAULT_CONFIG),
      id: 'skip-build-ref',
      displayName: 'SkipBuildRef',
      project: { ...structuredClone(DEFAULT_CONFIG.project), directory: projectDirectory },
      server: { ...structuredClone(DEFAULT_CONFIG.server), host: 'test', username: 'deploy', remotePath: '/srv/site' },
      source: { ...structuredClone(DEFAULT_CONFIG.source), defaultRef: 'release', refType: 'branch' },
    };
    try {
      const result = await new DeploymentOrchestrator({
        workDirectory: path.join(root, 'sessions'),
        recovery: new RecoveryService(path.join(root, 'recovery')),
        git: fakeGit,
        ssh: { connect: async (): Promise<never> => { throw new Error('must not connect'); } } as unknown as SshService,
        remote: new RemoteDeployService(),
      }).execute({
        runtime: { config, credentials: { password: 'not-used-by-fake' } },
        skipBuild: true,
      });
      expect(result.status).toBe('failed');
      expect(result.message).toContain('跳过构建只支持');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('builds and archives a package-less static project without deleting its output', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fe-deployer-orchestrator-'));
    const projectDirectory = path.join(root, 'project');
    await fs.mkdir(path.join(projectDirectory, 'build'), { recursive: true });
    await fs.writeFile(path.join(projectDirectory, 'build', 'index.html'), '<h1>static</h1>');
    const connection: SshConnection = {
      fingerprint: 'SHA256:test',
      exec: async () => ({ code: 0, stdout: 'ok', stderr: '' }),
      upload: async () => undefined,
      writeFile: async () => undefined,
      close: () => undefined,
    };
    const fakeSsh = { connect: async () => connection } as unknown as SshService;
    const config: StoredDeployConfig = {
      ...structuredClone(DEFAULT_CONFIG),
      id: 'static',
      displayName: 'Static',
      project: { ...structuredClone(DEFAULT_CONFIG.project), directory: projectDirectory },
      server: { ...structuredClone(DEFAULT_CONFIG.server), host: 'test', username: 'deploy', remotePath: '/srv/site' },
      source: { ...structuredClone(DEFAULT_CONFIG.source), defaultRef: '', refType: 'branch' },
    };
    try {
      const result = await new DeploymentOrchestrator({
        workDirectory: path.join(root, 'sessions'),
        recovery: new RecoveryService(path.join(root, 'recovery')),
        ssh: fakeSsh,
        remote: new RemoteDeployService(),
      }).execute({ runtime: { config, credentials: { password: 'not-used-by-fake' } } });
      expect(result.status).toBe('success');
      expect(await fs.readFile(path.join(projectDirectory, 'build', 'index.html'), 'utf8')).toContain('static');
      expect(result.artifact?.archivePath).toMatch(/\.tar\.gz$/u);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('does not clear or stage a package-less static output when artifactPolicy is clean', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fe-deployer-orchestrator-static-clean-'));
    const projectDirectory = path.join(root, 'project');
    await fs.mkdir(path.join(projectDirectory, 'build'), { recursive: true });
    await fs.writeFile(path.join(projectDirectory, 'build', 'index.html'), '<h1>static clean</h1>');
    const connection: SshConnection = {
      fingerprint: 'SHA256:test',
      exec: async () => ({ code: 0, stdout: 'ok', stderr: '' }),
      upload: async () => undefined,
      writeFile: async () => undefined,
      close: () => undefined,
    };
    const config: StoredDeployConfig = {
      ...structuredClone(DEFAULT_CONFIG),
      id: 'static-clean',
      displayName: 'Static clean',
      project: { ...structuredClone(DEFAULT_CONFIG.project), directory: projectDirectory },
      server: { ...structuredClone(DEFAULT_CONFIG.server), host: 'test', username: 'deploy', remotePath: '/srv/site' },
      source: { ...structuredClone(DEFAULT_CONFIG.source), defaultRef: '', refType: 'branch', artifactPolicy: 'clean' },
    };
    try {
      const result = await new DeploymentOrchestrator({
        workDirectory: path.join(root, 'sessions'),
        recovery: new RecoveryService(path.join(root, 'recovery')),
        ssh: { connect: async () => connection } as unknown as SshService,
        remote: new RemoteDeployService(),
      }).execute({ runtime: { config, credentials: { password: 'not-used-by-fake' } } });
      expect(result.status).toBe('success');
      expect(await fs.readFile(path.join(projectDirectory, 'build', 'index.html'), 'utf8')).toContain('static clean');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('cleans up prepared remote artifacts without rolling back when activation fails before switching', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fe-deployer-orchestrator-activate-fail-'));
    const projectDirectory = path.join(root, 'project');
    await fs.mkdir(path.join(projectDirectory, 'build'), { recursive: true });
    await fs.writeFile(path.join(projectDirectory, 'build', 'index.html'), '<h1>activate-fail</h1>');
    await fs.writeFile(path.join(projectDirectory, 'package.json'), '{}');
    const connection: SshConnection = {
      fingerprint: 'SHA256:test',
      exec: async () => ({ code: 0, stdout: 'ok', stderr: '' }),
      upload: async () => undefined,
      writeFile: async () => undefined,
      close: () => undefined,
    };
    const remoteState: RemoteDeploymentState = {
      targetPath: '/srv/site',
      packagePath: '/srv/.incoming/release.tar.gz',
      checksumPath: '/srv/.incoming/release.tar.gz.sha256',
      stagePath: '/srv/.site-stage-release',
      backupPath: '/srv/.site-backup-release',
      releaseId: 'release',
    };
    const cleanup = vi.fn(async () => undefined);
    const rollback = vi.fn(async () => undefined);
    const fakeBuild = {
      prepareArtifact: async () => ({
        outputDirectory: path.join(projectDirectory, 'build'),
        hadOutput: false,
        nodeModulesDirectory: path.join(projectDirectory, 'node_modules'),
        hadNodeModules: false,
        dependenciesReused: false,
      }),
      installAndBuild: async () => undefined,
      validateArtifact: async () => ({ outputDirectory: path.join(projectDirectory, 'build'), sizeBytes: 1 }),
      restoreArtifact: async () => undefined,
      cleanupDependencies: async () => undefined,
    } as unknown as BuildService;
    const fakeArchive = {
      create: async () => ({
        archivePath: path.join(root, 'release.tar.gz'),
        archiveName: 'release.tar.gz',
        sha256: 'checksum',
        sizeBytes: 1,
        outputDirectory: path.join(projectDirectory, 'build'),
        releaseId: 'release',
      }),
    } as unknown as ArchiveService;
    const fakeGit = {
      isRepository: async () => false,
      getStatus: async () => ({ currentCommit: '', detached: false, dirty: false, modifiedFiles: [], untrackedFiles: [], stagedFiles: [] }),
    } as unknown as GitService;
    const fakeRemote = {
      prepare: async () => remoteState,
      activate: async () => { throw new UserFacingError('remote-command-failed', '远程目录切换失败：REMOTE_BACKUP_EXISTS'); },
      cleanup,
      rollback,
    } as unknown as RemoteDeployService;
    const config: StoredDeployConfig = {
      ...structuredClone(DEFAULT_CONFIG),
      id: 'activate-fail',
      displayName: 'Activate fail',
      project: { ...structuredClone(DEFAULT_CONFIG.project), directory: projectDirectory },
      server: { ...structuredClone(DEFAULT_CONFIG.server), host: 'test', username: 'deploy', remotePath: '/srv/site' },
      source: { ...structuredClone(DEFAULT_CONFIG.source), defaultRef: '', refType: 'branch' },
    };
    try {
      const result = await new DeploymentOrchestrator({
        workDirectory: path.join(root, 'sessions'),
        recovery: new RecoveryService(path.join(root, 'recovery')),
        git: fakeGit,
        build: fakeBuild,
        archive: fakeArchive,
        ssh: { connect: async () => connection } as unknown as SshService,
        remote: fakeRemote,
      }).execute({ runtime: { config, credentials: { password: 'not-used-by-fake' } } });

      expect(result.status).toBe('failed');
      expect(result.message).toContain('REMOTE_BACKUP_EXISTS');
      expect(cleanup).toHaveBeenCalledTimes(1);
      expect(cleanup).toHaveBeenCalledWith(connection, remoteState);
      expect(rollback).not.toHaveBeenCalled();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('does not archive when the selected source commit no longer matches', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fe-deployer-orchestrator-source-mismatch-'));
    const projectDirectory = path.join(root, 'project');
    await fs.mkdir(projectDirectory, { recursive: true });
    const connection: SshConnection = {
      fingerprint: 'SHA256:test',
      exec: async () => ({ code: 0, stdout: 'ok', stderr: '' }),
      upload: async () => undefined,
      writeFile: async () => undefined,
      close: () => undefined,
    };
    const initialStatus = {
      currentBranch: 'main',
      currentCommit: 'original-commit',
      detached: false,
      dirty: false,
      modifiedFiles: [],
      untrackedFiles: [],
      stagedFiles: [],
    };
    const fakeGit = {
      isRepository: async () => true,
      getStatus: async () => initialStatus,
      switchAndRecord: async () => ({
        projectDirectory,
        originalBranch: 'main',
        originalCommit: 'original-commit',
        originalDetached: false,
        targetRef: 'release',
        targetCommit: 'expected-commit',
        phase: 'switched',
      }),
      restore: async () => undefined,
    } as unknown as GitService;
    const assertSourceCommit = vi.fn(async () => {
      throw new Error('source-mismatch');
    });
    const fakeBuild = {
      prepareArtifact: async () => ({
        outputDirectory: path.join(projectDirectory, 'build'),
        hadOutput: false,
        nodeModulesDirectory: path.join(projectDirectory, 'node_modules'),
        hadNodeModules: false,
        dependenciesReused: false,
      }),
      installAndBuild: async () => undefined,
      validateArtifact: async () => ({ outputDirectory: path.join(projectDirectory, 'build'), sizeBytes: 1 }),
      assertSourceCommit,
      restoreArtifact: async () => undefined,
      cleanupDependencies: async () => undefined,
    } as unknown as BuildService;
    const archiveCreate = vi.fn(async () => ({
      archivePath: path.join(root, 'release.tar.gz'),
      archiveName: 'release.tar.gz',
      sha256: 'checksum',
      sizeBytes: 1,
      outputDirectory: path.join(projectDirectory, 'build'),
      releaseId: 'release',
    }));
    const fakeArchive = { create: archiveCreate } as unknown as ArchiveService;
    const config: StoredDeployConfig = {
      ...structuredClone(DEFAULT_CONFIG),
      id: 'source-mismatch',
      displayName: 'Source mismatch',
      project: { ...structuredClone(DEFAULT_CONFIG.project), directory: projectDirectory },
      server: { ...structuredClone(DEFAULT_CONFIG.server), host: 'test', username: 'deploy', remotePath: '/srv/site' },
      source: {
        ...structuredClone(DEFAULT_CONFIG.source),
        defaultRef: 'release',
        refType: 'branch',
        fetchBeforeBuild: false,
      },
    };
    try {
      const result = await new DeploymentOrchestrator({
        workDirectory: path.join(root, 'sessions'),
        recovery: new RecoveryService(path.join(root, 'recovery')),
        git: fakeGit,
        build: fakeBuild,
        archive: fakeArchive,
        ssh: { connect: async () => connection } as unknown as SshService,
        remote: {} as unknown as RemoteDeployService,
      }).execute({ runtime: { config, credentials: { password: 'not-used-by-fake' } } });

      expect(result.status).toBe('failed');
      expect(result.message).toContain('source-mismatch');
      expect(assertSourceCommit).toHaveBeenCalledOnce();
      expect(archiveCreate).not.toHaveBeenCalled();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('rolls back a remote deployment when cancellation arrives after the remote switch', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fe-deployer-orchestrator-cancel-'));
    const projectDirectory = path.join(root, 'project');
    await fs.mkdir(path.join(projectDirectory, 'build'), { recursive: true });
    await fs.writeFile(path.join(projectDirectory, 'build', 'index.html'), '<h1>static</h1>');
    const connection: SshConnection = {
      fingerprint: 'SHA256:test',
      exec: async () => ({ code: 0, stdout: 'ok', stderr: '' }),
      upload: async () => undefined,
      writeFile: async () => undefined,
      close: () => undefined,
    };
    const fakeSsh = { connect: async () => connection } as unknown as SshService;
    const controller = new AbortController();
    let rollbackCalled = false;
    const remoteState: RemoteDeploymentState = {
      targetPath: '/srv/site',
      packagePath: '/srv/.incoming/release.tar.gz',
      checksumPath: '/srv/.incoming/release.tar.gz.sha256',
      stagePath: '/srv/.site-stage-release',
      releaseId: 'release',
    };
    const fakeRemote = {
      deploy: async (): Promise<RemoteDeploymentState> => {
        controller.abort();
        return remoteState;
      },
      healthCheck: async (): Promise<void> => undefined,
      cleanup: async (): Promise<void> => undefined,
      rollback: async (): Promise<void> => { rollbackCalled = true; },
    } as unknown as RemoteDeployService;
    const config: StoredDeployConfig = {
      ...structuredClone(DEFAULT_CONFIG),
      id: 'cancel-after-remote-switch',
      displayName: 'Cancel after remote switch',
      project: { ...structuredClone(DEFAULT_CONFIG.project), directory: projectDirectory },
      server: { ...structuredClone(DEFAULT_CONFIG.server), host: 'test', username: 'deploy', remotePath: '/srv/site' },
      source: { ...structuredClone(DEFAULT_CONFIG.source), defaultRef: '', refType: 'branch' },
    };
    try {
      const result = await new DeploymentOrchestrator({
        workDirectory: path.join(root, 'sessions'),
        recovery: new RecoveryService(path.join(root, 'recovery')),
        ssh: fakeSsh,
        remote: fakeRemote,
      }).execute({ runtime: { config, credentials: { password: 'not-used-by-fake' } }, signal: controller.signal });
      expect(result.status).toBe('cancelled');
      expect(rollbackCalled).toBe(true);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('reports a health-check failure after an in-place overlay as partial success without fake rollback', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fe-deployer-orchestrator-inplace-'));
    const projectDirectory = path.join(root, 'project');
    await fs.mkdir(path.join(projectDirectory, 'build'), { recursive: true });
    await fs.writeFile(path.join(projectDirectory, 'build', 'index.html'), '<h1>inplace</h1>');
    const connection: SshConnection = {
      fingerprint: 'SHA256:test',
      exec: async () => ({ code: 0, stdout: 'ok', stderr: '' }),
      upload: async () => undefined,
      writeFile: async () => undefined,
      close: () => undefined,
    };
    const remoteState: RemoteDeploymentState = {
      targetPath: '/srv/site',
      packagePath: '/srv/site/.fe-deployer/packages/fe-deployer-release.tar.gz',
      checksumPath: '/srv/site/.fe-deployer/packages/fe-deployer-release.tar.gz.sha256',
      packageRootPath: '/srv/site/.fe-deployer/packages',
      keepReleases: 2,
      strategy: 'inplace',
      releaseId: 'release',
      targetMutationStarted: true,
    };
    let rollbackCalled = false;
    const fakeBuild = {
      prepareArtifact: async () => ({
        outputDirectory: path.join(projectDirectory, 'build'),
        hadOutput: false,
        nodeModulesDirectory: path.join(projectDirectory, 'node_modules'),
        hadNodeModules: false,
        dependenciesReused: false,
      }),
      installAndBuild: async () => undefined,
      validateArtifact: async () => ({ outputDirectory: path.join(projectDirectory, 'build'), sizeBytes: 1 }),
      restoreArtifact: async () => undefined,
      cleanupDependencies: async () => undefined,
    } as unknown as BuildService;
    const fakeArchive = {
      create: async () => ({
        archivePath: path.join(root, 'release.tar.gz'),
        archiveName: 'release.tar.gz',
        sha256: 'checksum',
        sizeBytes: 1,
        outputDirectory: path.join(projectDirectory, 'build'),
        releaseId: 'release',
      }),
    } as unknown as ArchiveService;
    const fakeGit = {
      isRepository: async () => false,
      getStatus: async () => ({ currentCommit: '', detached: false, dirty: false, modifiedFiles: [], untrackedFiles: [], stagedFiles: [] }),
    } as unknown as GitService;
    const fakeRemote = {
      prepare: async () => remoteState,
      activate: async () => ({ ...remoteState, activated: true }),
      healthCheck: async () => { throw new Error('health check failed'); },
      cleanup: async () => undefined,
      rollback: async () => { rollbackCalled = true; },
    } as unknown as RemoteDeployService;
    const config: StoredDeployConfig = {
      ...structuredClone(DEFAULT_CONFIG),
      id: 'inplace-health-check',
      displayName: 'In-place health check',
      project: { ...structuredClone(DEFAULT_CONFIG.project), directory: projectDirectory },
      server: { ...structuredClone(DEFAULT_CONFIG.server), host: 'test', username: 'deploy', remotePath: '/srv/site' },
      source: { ...structuredClone(DEFAULT_CONFIG.source), defaultRef: '', refType: 'branch' },
      deployment: { ...structuredClone(DEFAULT_CONFIG.deployment), strategy: 'inplace', keepReleases: 2 },
    };
    try {
      const result = await new DeploymentOrchestrator({
        workDirectory: path.join(root, 'sessions'),
        recovery: new RecoveryService(path.join(root, 'recovery')),
        git: fakeGit,
        build: fakeBuild,
        archive: fakeArchive,
        ssh: { connect: async () => connection } as unknown as SshService,
        remote: fakeRemote,
      }).execute({ runtime: { config, credentials: { password: 'not-used-by-fake' } } });

      expect(result.status).toBe('partialSuccess');
      expect(result.message).toContain('原地解压');
      expect(rollbackCalled).toBe(false);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('builds once and reuses the archive for same-source environments in a batch', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fe-deployer-orchestrator-batch-'));
    const workDirectory = path.join(root, 'sessions');
    const projectDirectory = path.join(root, 'project');
    await fs.mkdir(path.join(projectDirectory, 'build'), { recursive: true });
    await fs.writeFile(path.join(projectDirectory, 'build', 'index.html'), '<h1>batch</h1>');
    const connection: SshConnection = {
      fingerprint: 'SHA256:test',
      exec: async () => ({ code: 0, stdout: 'ok', stderr: '' }),
      upload: async () => undefined,
      writeFile: async () => undefined,
      close: () => undefined,
    };
    const remoteState: RemoteDeploymentState = {
      targetPath: '/srv/site',
      packagePath: '/srv/.incoming/release.tar.gz',
      checksumPath: '/srv/.incoming/release.tar.gz.sha256',
      releasePath: '/srv/.releases/release',
      releaseRootPath: '/srv/.releases',
      versioned: true,
      releaseId: 'release',
    };
    const installAndBuild = vi.fn(async () => undefined);
    const archiveCreate = vi.fn(async (options: { releaseId: string }) => ({
      archivePath: path.join(root, `${options.releaseId}.tar.gz`),
      archiveName: `${options.releaseId}.tar.gz`,
      sha256: 'checksum',
      sizeBytes: 1,
      outputDirectory: path.join(projectDirectory, 'build'),
      releaseId: options.releaseId,
      branch: 'main',
      commit: 'a'.repeat(40),
    }));
    const connect = vi.fn(async () => connection);
    const prepare = vi.fn(async () => remoteState);
    const fakeBuild = {
      prepareArtifact: async () => ({
        outputDirectory: path.join(projectDirectory, 'build'),
        hadOutput: false,
        nodeModulesDirectory: path.join(projectDirectory, 'node_modules'),
        hadNodeModules: false,
        dependenciesReused: false,
      }),
      installAndBuild,
      validateArtifact: async () => ({ outputDirectory: path.join(projectDirectory, 'build'), sizeBytes: 1 }),
      restoreArtifact: async () => undefined,
      cleanupDependencies: async () => undefined,
    } as unknown as BuildService;
    const fakeArchive = { create: archiveCreate } as unknown as ArchiveService;
    const fakeGit = {
      isRepository: async () => true,
      getStatus: async () => ({ currentBranch: 'main', currentCommit: 'a'.repeat(40), detached: false, dirty: false, modifiedFiles: [], untrackedFiles: [], stagedFiles: [] }),
      switchAndRecord: async () => ({ projectDirectory, originalBranch: 'main', originalCommit: 'a'.repeat(40), originalDetached: false, targetRef: 'main', phase: 'switched' }),
      restore: async () => undefined,
    } as unknown as GitService;
    const fakeRemote = {
      prepare,
      activate: async () => ({ ...remoteState, activated: true }),
      healthCheck: async () => undefined,
      cleanup: async () => undefined,
      rollback: async () => undefined,
    } as unknown as RemoteDeployService;
    const makeConfig = (remotePath: string, defaultRef: string): StoredDeployConfig => ({
      ...structuredClone(DEFAULT_CONFIG),
      id: 'batch',
      displayName: 'Batch',
      project: { ...structuredClone(DEFAULT_CONFIG.project), directory: projectDirectory },
      server: { ...structuredClone(DEFAULT_CONFIG.server), host: `host-${remotePath}`, username: 'deploy', remotePath },
      source: { ...structuredClone(DEFAULT_CONFIG.source), defaultRef, refType: 'branch' },
    });
    try {
      const results = await new DeploymentOrchestrator({
        workDirectory,
        recovery: new RecoveryService(path.join(root, 'recovery')),
        git: fakeGit,
        build: fakeBuild,
        archive: fakeArchive,
        ssh: { connect } as unknown as SshService,
        remote: fakeRemote,
      }).executeBatch([
        { runtime: { config: makeConfig('/srv/a', 'main'), credentials: {} } },
        { runtime: { config: makeConfig('/srv/b', 'main'), credentials: {} } },
      ], { configId: 'batch', configName: 'Batch' });

      expect(results).toHaveLength(2);
      expect(results[0]!.status).toBe('success');
      expect(results[1]!.status).toBe('success');
      // 同源组：依赖安装与构建、打包各只执行一次；远端部署每个环境各一次。
      expect(installAndBuild).toHaveBeenCalledTimes(1);
      expect(archiveCreate).toHaveBeenCalledTimes(1);
      expect(connect).toHaveBeenCalledTimes(2);
      expect(prepare).toHaveBeenCalledTimes(2);
      // 复用环境与首个环境使用同一份发布包（同 SHA）。
      expect(results[1]!.artifact?.sha256).toBe(results[0]!.artifact?.sha256);
      // 批次目录在结束后被清理。
      expect(await fs.readdir(workDirectory)).toHaveLength(0);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('builds separately for environments with different source overrides', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fe-deployer-orchestrator-batch-split-'));
    const projectDirectory = path.join(root, 'project');
    await fs.mkdir(path.join(projectDirectory, 'build'), { recursive: true });
    await fs.writeFile(path.join(projectDirectory, 'build', 'index.html'), '<h1>batch</h1>');
    const connection: SshConnection = {
      fingerprint: 'SHA256:test',
      exec: async () => ({ code: 0, stdout: 'ok', stderr: '' }),
      upload: async () => undefined,
      writeFile: async () => undefined,
      close: () => undefined,
    };
    const remoteState: RemoteDeploymentState = {
      targetPath: '/srv/site',
      packagePath: '/srv/.incoming/release.tar.gz',
      checksumPath: '/srv/.incoming/release.tar.gz.sha256',
      releasePath: '/srv/.releases/release',
      releaseRootPath: '/srv/.releases',
      versioned: true,
      releaseId: 'release',
    };
    const installAndBuild = vi.fn(async () => undefined);
    const fakeBuild = {
      prepareArtifact: async () => ({
        outputDirectory: path.join(projectDirectory, 'build'),
        hadOutput: false,
        nodeModulesDirectory: path.join(projectDirectory, 'node_modules'),
        hadNodeModules: false,
        dependenciesReused: false,
      }),
      installAndBuild,
      validateArtifact: async () => ({ outputDirectory: path.join(projectDirectory, 'build'), sizeBytes: 1 }),
      restoreArtifact: async () => undefined,
      cleanupDependencies: async () => undefined,
    } as unknown as BuildService;
    const fakeArchive = {
      create: async (options: { releaseId: string }) => ({
        archivePath: path.join(root, `${options.releaseId}.tar.gz`),
        archiveName: `${options.releaseId}.tar.gz`,
        sha256: 'checksum',
        sizeBytes: 1,
        outputDirectory: path.join(projectDirectory, 'build'),
        releaseId: options.releaseId,
      }),
    } as unknown as ArchiveService;
    const fakeGit = {
      isRepository: async () => true,
      getStatus: async () => ({ currentBranch: 'main', currentCommit: 'a'.repeat(40), detached: false, dirty: false, modifiedFiles: [], untrackedFiles: [], stagedFiles: [] }),
      switchAndRecord: async () => ({ projectDirectory, originalBranch: 'main', originalCommit: 'a'.repeat(40), originalDetached: false, targetRef: 'x', phase: 'switched' }),
      restore: async () => undefined,
    } as unknown as GitService;
    const fakeRemote = {
      prepare: async () => remoteState,
      activate: async () => ({ ...remoteState, activated: true }),
      healthCheck: async () => undefined,
      cleanup: async () => undefined,
      rollback: async () => undefined,
    } as unknown as RemoteDeployService;
    const makeConfig = (host: string, defaultRef: string): StoredDeployConfig => ({
      ...structuredClone(DEFAULT_CONFIG),
      id: 'batch-split',
      displayName: 'BatchSplit',
      project: { ...structuredClone(DEFAULT_CONFIG.project), directory: projectDirectory },
      server: { ...structuredClone(DEFAULT_CONFIG.server), host, username: 'deploy', remotePath: '/srv/site' },
      source: { ...structuredClone(DEFAULT_CONFIG.source), defaultRef, refType: 'branch' },
    });
    try {
      const results = await new DeploymentOrchestrator({
        workDirectory: path.join(root, 'sessions'),
        recovery: new RecoveryService(path.join(root, 'recovery')),
        git: fakeGit,
        build: fakeBuild,
        archive: fakeArchive,
        ssh: { connect: async () => connection } as unknown as SshService,
        remote: fakeRemote,
      }).executeBatch([
        { runtime: { config: makeConfig('host-a', 'main'), credentials: {} } },
        { runtime: { config: makeConfig('host-b', 'release'), credentials: {} } },
      ], { configId: 'batch-split', configName: 'BatchSplit' });

      // 分支不同（生效源码不同）：各环境独立构建。
      expect(installAndBuild).toHaveBeenCalledTimes(2);
      expect(results.every((result) => result.status === 'success')).toBe(true);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('skips remaining same-source environments when the first one fails before archiving', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fe-deployer-orchestrator-batch-fail-'));
    const projectDirectory = path.join(root, 'project');
    await fs.mkdir(path.join(projectDirectory, 'build'), { recursive: true });
    await fs.writeFile(path.join(projectDirectory, 'build', 'index.html'), '<h1>batch</h1>');
    const connect = vi.fn(async () => ({
      fingerprint: 'SHA256:test',
      exec: async () => ({ code: 0, stdout: 'ok', stderr: '' }),
      upload: async () => undefined,
      writeFile: async () => undefined,
      close: () => undefined,
    }) as SshConnection);
    const installAndBuild = vi.fn(async () => { throw new Error('compile error'); });
    const fakeBuild = {
      prepareArtifact: async () => ({
        outputDirectory: path.join(projectDirectory, 'build'),
        hadOutput: false,
        nodeModulesDirectory: path.join(projectDirectory, 'node_modules'),
        hadNodeModules: false,
        dependenciesReused: false,
      }),
      installAndBuild,
      validateArtifact: async () => ({ outputDirectory: path.join(projectDirectory, 'build'), sizeBytes: 1 }),
      restoreArtifact: async () => undefined,
      cleanupDependencies: async () => undefined,
    } as unknown as BuildService;
    const fakeGit = {
      isRepository: async () => false,
      getStatus: async () => ({ currentCommit: '', detached: false, dirty: false, modifiedFiles: [], untrackedFiles: [], stagedFiles: [] }),
    } as unknown as GitService;
    const makeConfig = (host: string): StoredDeployConfig => ({
      ...structuredClone(DEFAULT_CONFIG),
      id: 'batch-fail',
      displayName: 'BatchFail',
      project: { ...structuredClone(DEFAULT_CONFIG.project), directory: projectDirectory },
      server: { ...structuredClone(DEFAULT_CONFIG.server), host, username: 'deploy', remotePath: '/srv/site' },
      source: { ...structuredClone(DEFAULT_CONFIG.source), defaultRef: '', refType: 'branch' },
    });
    try {
      const results = await new DeploymentOrchestrator({
        workDirectory: path.join(root, 'sessions'),
        recovery: new RecoveryService(path.join(root, 'recovery')),
        git: fakeGit,
        build: fakeBuild,
        ssh: { connect } as unknown as SshService,
        remote: {} as unknown as RemoteDeployService,
      }).executeBatch([
        { runtime: { config: makeConfig('host-a'), credentials: {} }, environment: { id: 'env-a', name: '测试' } },
        { runtime: { config: makeConfig('host-b'), credentials: {} }, environment: { id: 'env-b', name: '正式' } },
      ], { configId: 'batch-fail', configName: 'BatchFail' });

      expect(installAndBuild).toHaveBeenCalledTimes(1);
      expect(connect).toHaveBeenCalledTimes(0);
      expect(results[0]!.status).toBe('failed');
      expect(results[1]!.status).toBe('failed');
      expect(results[1]!.message).toContain('同源环境构建失败');
      expect(results[1]!.environmentName).toBe('正式');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('reuses the archive for later environments even when an earlier reuse deployment fails', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fe-deployer-orchestrator-batch-reuse-'));
    const projectDirectory = path.join(root, 'project');
    await fs.mkdir(path.join(projectDirectory, 'build'), { recursive: true });
    await fs.writeFile(path.join(projectDirectory, 'build', 'index.html'), '<h1>batch</h1>');
    const connection: SshConnection = {
      fingerprint: 'SHA256:test',
      exec: async () => ({ code: 0, stdout: 'ok', stderr: '' }),
      upload: async () => undefined,
      writeFile: async () => undefined,
      close: () => undefined,
    };
    const remoteState: RemoteDeploymentState = {
      targetPath: '/srv/site',
      packagePath: '/srv/.incoming/release.tar.gz',
      checksumPath: '/srv/.incoming/release.tar.gz.sha256',
      releasePath: '/srv/.releases/release',
      releaseRootPath: '/srv/.releases',
      versioned: true,
      releaseId: 'release',
    };
    const installAndBuild = vi.fn(async () => undefined);
    let healthChecks = 0;
    const fakeBuild = {
      prepareArtifact: async () => ({
        outputDirectory: path.join(projectDirectory, 'build'),
        hadOutput: false,
        nodeModulesDirectory: path.join(projectDirectory, 'node_modules'),
        hadNodeModules: false,
        dependenciesReused: false,
      }),
      installAndBuild,
      validateArtifact: async () => ({ outputDirectory: path.join(projectDirectory, 'build'), sizeBytes: 1 }),
      restoreArtifact: async () => undefined,
      cleanupDependencies: async () => undefined,
    } as unknown as BuildService;
    const fakeArchive = {
      create: async (options: { releaseId: string }) => ({
        archivePath: path.join(root, `${options.releaseId}.tar.gz`),
        archiveName: `${options.releaseId}.tar.gz`,
        sha256: 'checksum',
        sizeBytes: 1,
        outputDirectory: path.join(projectDirectory, 'build'),
        releaseId: options.releaseId,
      }),
    } as unknown as ArchiveService;
    const fakeGit = {
      isRepository: async () => false,
      getStatus: async () => ({ currentCommit: '', detached: false, dirty: false, modifiedFiles: [], untrackedFiles: [], stagedFiles: [] }),
    } as unknown as GitService;
    const fakeRemote = {
      prepare: async () => remoteState,
      activate: async () => ({ ...remoteState, activated: true }),
      healthCheck: async () => {
        healthChecks += 1;
        if (healthChecks === 1) throw new Error('health check failed');
      },
      cleanup: async () => undefined,
      rollback: async () => undefined,
    } as unknown as RemoteDeployService;
    const makeConfig = (host: string): StoredDeployConfig => ({
      ...structuredClone(DEFAULT_CONFIG),
      id: 'batch-reuse',
      displayName: 'BatchReuse',
      project: { ...structuredClone(DEFAULT_CONFIG.project), directory: projectDirectory },
      server: { ...structuredClone(DEFAULT_CONFIG.server), host, username: 'deploy', remotePath: '/srv/site' },
      source: { ...structuredClone(DEFAULT_CONFIG.source), defaultRef: '', refType: 'branch' },
    });
    try {
      const results = await new DeploymentOrchestrator({
        workDirectory: path.join(root, 'sessions'),
        recovery: new RecoveryService(path.join(root, 'recovery')),
        git: fakeGit,
        build: fakeBuild,
        archive: fakeArchive,
        ssh: { connect: async () => connection } as unknown as SshService,
        remote: fakeRemote,
      }).executeBatch([
        { runtime: { config: makeConfig('host-a'), credentials: {} } },
        { runtime: { config: makeConfig('host-b'), credentials: {} } },
        { runtime: { config: makeConfig('host-c'), credentials: {} } },
      ], { configId: 'batch-reuse', configName: 'BatchReuse' });

      // 组首部署失败（健康检查且已激活 → 自动回滚），但归档有效：后续环境仍然复用，不重新构建。
      expect(installAndBuild).toHaveBeenCalledTimes(1);
      expect(results[0]!.status).toBe('rolledBack');
      expect(results[1]!.status).toBe('success');
      expect(results[2]!.status).toBe('success');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
