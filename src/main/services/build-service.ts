import { promises as fs } from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import type {
  ArtifactPolicy,
  CommandSpec,
  DependencyInstallPolicy,
  GitSessionState,
  ProjectConfig,
} from '../../shared/config-types';
import { UserFacingError } from '../../shared/errors';
import { matchesExcludePattern } from '../../shared/deploy-environments';
import { resolveInside, safeFileName } from '../../shared/path-utils';
import { CommandRunner, formatCommand } from './command-runner';
import type { GitService } from './git-service';

export interface BuildRunOptions {
  project: ProjectConfig;
  gitState: GitSessionState;
  sessionDirectory: string;
  signal?: AbortSignal;
  onOutput?: (message: string) => void;
  onBuildStart?: () => void;
  dependencyInstallPolicy?: DependencyInstallPolicy;
  dependencyRuntime?: DependencyRuntime;
}

export interface DependencyRuntime {
  nodeVersion: string;
  packageManager: Exclude<ProjectConfig['packageManager'], 'auto'>;
  packageManagerVersion: string;
  platform: NodeJS.Platform;
  arch: string;
}

export interface ArtifactPreparation {
  outputDirectory: string;
  backupDirectory?: string;
  hadOutput: boolean;
  nodeModulesDirectory: string;
  hadNodeModules: boolean;
  dependenciesBackupDirectory?: string;
  dependenciesReused: boolean;
  dependencyFingerprint?: string;
  dependencyRuntime?: DependencyRuntime;
}

export interface CrossDeviceRenameOptions {
  signal?: AbortSignal;
  onProgress?: (message: string) => void;
}

export class BuildService {
  constructor(private readonly runner = new CommandRunner()) {}

  /**
   * Verify that the worktree still points at the immutable commit selected for
   * this build. The check is intentionally made after build validation so a
   * concurrent branch switch cannot be hidden by a later archive operation.
   */
  async assertSourceCommit(git: GitService, gitState: GitSessionState, signal?: AbortSignal): Promise<void> {
    throwIfCancelled(signal);
    if (!gitState.targetCommit) return;
    const status = await git.getStatus(gitState.projectDirectory, signal);
    throwIfCancelled(signal);
    const actualCommit = status.currentCommit.trim();
    const expectedCommit = gitState.targetCommit.trim();
    if (actualCommit.toLowerCase() === expectedCommit.toLowerCase()) return;
    throw new UserFacingError(
      'source-mismatch',
      `构建源码提交已变化：期望 ${expectedCommit || '未记录'}，实际 ${actualCommit || '未知'}`,
      { expectedCommit, actualCommit, projectDirectory: gitState.projectDirectory },
    );
  }

  async prepareArtifact(
    project: ProjectConfig,
    sessionDirectory: string,
    restoreDependencies: boolean,
    signal?: AbortSignal,
    onProgress?: (message: string) => void,
    artifactPolicy: ArtifactPolicy = 'preserve',
    dependencyInstallPolicy: DependencyInstallPolicy = 'always',
  ): Promise<ArtifactPreparation> {
    throwIfCancelled(signal);
    const projectDirectory = path.resolve(project.directory);
    const outputDirectory = resolveInside(projectDirectory, project.artifactDirectory, '产物目录');
    const backupDirectory = path.join(sessionDirectory, `artifact-original-${randomUUID().slice(0, 8)}`);
    const hadOutput = await exists(outputDirectory);
    const hasPackageJson = await exists(path.join(projectDirectory, 'package.json'));
    const nodeModulesDirectory = path.join(projectDirectory, 'node_modules');
    const hadNodeModules = await exists(nodeModulesDirectory);
    const dependenciesBackupDirectory = path.join(sessionDirectory, `node-modules-original-${randomUUID().slice(0, 8)}`);
    const dependencyRuntime = dependencyInstallPolicy === 'ifLockChanged' && hasPackageJson
      ? await this.collectDependencyRuntime(projectDirectory, await resolvePackageManager(projectDirectory, project.packageManager), signal)
      : undefined;
    const dependencyFingerprint = dependencyRuntime
      ? await calculateDependencyFingerprint(projectDirectory, project, dependencyRuntime)
      : undefined;
    const dependenciesReused = hasPackageJson && hadNodeModules && (
      dependencyInstallPolicy === 'ifMissing' ||
      (dependencyInstallPolicy === 'ifLockChanged' && dependencyFingerprint !== undefined && await dependencyMarkerMatches(nodeModulesDirectory, dependencyFingerprint))
    );
    let artifactMoved = false;
    let dependenciesMoved = false;
    try {
      if (hasPackageJson && project.installDependencies && restoreDependencies && hadNodeModules && !dependenciesReused) {
        onProgress?.(`暂存依赖目录：${nodeModulesDirectory}`);
        await crossDeviceRename(nodeModulesDirectory, dependenciesBackupDirectory, { signal, onProgress });
        dependenciesMoved = true;
        throwIfCancelled(signal);
      }
      if (hadOutput && artifactPolicy === 'clean' && hasPackageJson) {
        onProgress?.(`清理旧产物目录：${outputDirectory}`);
        await removeTree(outputDirectory, onProgress);
        throwIfCancelled(signal);
      } else if (hadOutput && hasPackageJson) {
        onProgress?.(`暂存产物目录：${outputDirectory}`);
        await crossDeviceRename(outputDirectory, backupDirectory, { signal, onProgress });
        artifactMoved = true;
        throwIfCancelled(signal);
      }
    } catch (error) {
      if (artifactMoved && await exists(backupDirectory)) await crossDeviceRename(backupDirectory, outputDirectory, { onProgress }).catch(() => undefined);
      if (dependenciesMoved && await exists(dependenciesBackupDirectory)) await crossDeviceRename(dependenciesBackupDirectory, nodeModulesDirectory, { onProgress }).catch(() => undefined);
      throw error;
    }
    return {
      outputDirectory,
      backupDirectory: artifactMoved ? backupDirectory : undefined,
      hadOutput,
      nodeModulesDirectory,
      hadNodeModules,
      dependenciesBackupDirectory: dependenciesMoved ? dependenciesBackupDirectory : undefined,
      dependenciesReused,
      dependencyFingerprint,
      dependencyRuntime,
    };
  }

  async installAndBuild(options: BuildRunOptions): Promise<void> {
    throwIfCancelled(options.signal);
    const projectDirectory = path.resolve(options.project.directory);
    const packageJsonPath = path.join(projectDirectory, 'package.json');
    const packageJsonExists = await exists(packageJsonPath);
    if (!packageJsonExists) {
      options.onOutput?.('未找到 package.json，跳过依赖安装和构建命令，直接打包产物目录。');
      return;
    }

    const manager = await resolvePackageManager(projectDirectory, options.project.packageManager);
    const buildSpec = normaliseCommand(options.project.build, manager, 'build');
    if (options.project.installDependencies === false) {
      options.onOutput?.('已配置为不安装项目依赖，跳过依赖安装，直接使用现有 node_modules 构建。');
    } else {
      const dependencyPolicy = options.dependencyInstallPolicy || 'always';
      if (dependencyPolicy === 'never') {
        options.onOutput?.('依赖安装策略为“从不安装”，跳过依赖安装，直接使用现有 node_modules 构建。');
      } else {
        const yarnInstallFlag = manager === 'yarn' ? await resolveYarnInstallFlag(projectDirectory) : undefined;
        const installSpec = normaliseCommand(options.project.install, manager, 'install', yarnInstallFlag);
        const dependencyRuntime = dependencyPolicy === 'ifLockChanged'
          ? options.dependencyRuntime || await this.collectDependencyRuntime(projectDirectory, manager, options.signal)
          : undefined;
        const dependencyFingerprint = dependencyRuntime
          ? await calculateDependencyFingerprint(projectDirectory, options.project, dependencyRuntime)
          : undefined;
        const canReuseDependencies = await shouldReuseDependencies(
          path.join(projectDirectory, 'node_modules'),
          dependencyPolicy,
          dependencyFingerprint,
        );
        if (canReuseDependencies) {
          options.onOutput?.('依赖指纹未变化，跳过依赖安装。');
        } else {
          options.onOutput?.(`执行依赖安装：${formatCommand(installSpec)}`);
          throwIfCancelled(options.signal);
          await this.run(installSpec, projectDirectory, options);
          if (dependencyPolicy === 'ifLockChanged' && dependencyFingerprint) {
            await writeDependencyMarker(path.join(projectDirectory, 'node_modules'), dependencyFingerprint);
          }
        }
      }
    }
    options.onBuildStart?.();
    options.onOutput?.(`执行前端构建：${formatCommand(buildSpec)}`);
    throwIfCancelled(options.signal);
    await this.run(buildSpec, projectDirectory, options);
  }

  async validateArtifact(project: ProjectConfig, maxBytes: number, signal?: AbortSignal): Promise<{ outputDirectory: string; sizeBytes: number }> {
    const outputDirectory = resolveInside(path.resolve(project.directory), project.artifactDirectory, '产物目录');
    return this.validateArtifactDirectory(outputDirectory, project.requiredFiles, maxBytes, signal, { excludeFiles: project.excludeFiles });
  }

  /**
   * 组装 Next.js standalone 发布目录：
   * .next/standalone + .next/static + public → 会话目录内的独立 payload。
   * 远端以 Node 进程运行其中的 server.js。
   */
  async assembleNextjsStandalone(
    project: ProjectConfig,
    sessionDirectory: string,
    signal?: AbortSignal,
    onProgress?: (message: string) => void,
  ): Promise<string> {
    throwIfCancelled(signal);
    const projectDirectory = path.resolve(project.directory);
    const buildOutputDirectory = resolveInside(projectDirectory, project.artifactDirectory || '.next', '产物目录');
    const standaloneDirectory = path.join(buildOutputDirectory, 'standalone');
    if (!await exists(standaloneDirectory)) {
      throw new UserFacingError(
        'nextjs-standalone-missing',
        `未找到 Next.js standalone 输出：${standaloneDirectory}\n请在 next.config 中设置 output: 'standalone' 后重新构建；如果项目使用的是静态导出（output: 'export'），请把输出模式切换为“静态导出”。`,
      );
    }
    const staticDirectory = path.join(buildOutputDirectory, 'static');
    if (!await exists(staticDirectory)) {
      throw new UserFacingError('nextjs-static-missing', `未找到 Next.js 静态资源目录：${staticDirectory}，standalone 部署需要 .next/static。`);
    }
    const payloadDirectory = path.join(sessionDirectory, 'nextjs-standalone');
    await removeTree(payloadDirectory);
    onProgress?.(`复制 standalone 输出到发布目录：${payloadDirectory}`);
    await withProgressHeartbeat(
      () => fs.cp(standaloneDirectory, payloadDirectory, { recursive: true }),
      onProgress,
      `复制 standalone 目录仍在进行：${path.basename(standaloneDirectory)}`,
    );
    throwIfCancelled(signal);
    onProgress?.('合并 .next/static 到发布目录');
    const payloadStaticDirectory = path.join(payloadDirectory, '.next', 'static');
    await fs.mkdir(path.dirname(payloadStaticDirectory), { recursive: true });
    await withProgressHeartbeat(
      () => fs.cp(staticDirectory, payloadStaticDirectory, { recursive: true }),
      onProgress,
      '复制 .next/static 仍在进行',
    );
    throwIfCancelled(signal);
    const publicDirectory = path.join(projectDirectory, 'public');
    if (await exists(publicDirectory)) {
      onProgress?.('合并 public 目录到发布目录');
      const excludePatterns = (project.excludeFiles ?? []).map((file) => file.trim()).filter(Boolean);
      const publicCopyFilter = excludePatterns.length
        ? (sourcePath: string): boolean => {
          // excludeFiles 相对发布目录根；public 目录的内容落在 payload 的 public/ 下。
          const relative = path.relative(publicDirectory, sourcePath).replaceAll('\\', '/');
          if (!relative || relative.startsWith('..')) return true;
          return !excludePatterns.some((pattern) => matchesExcludePattern(`public/${relative}`, pattern) || matchesExcludePattern(relative, pattern));
        }
        : undefined;
      await withProgressHeartbeat(
        () => fs.cp(publicDirectory, path.join(payloadDirectory, 'public'), { recursive: true, ...(publicCopyFilter ? { filter: publicCopyFilter } : {}) }),
        onProgress,
        '复制 public 目录仍在进行',
      );
    }
    throwIfCancelled(signal);
    return payloadDirectory;
  }

  async validateArtifactDirectory(
    outputDirectory: string,
    requiredFiles: string[],
    maxBytes: number,
    signal?: AbortSignal,
    options: { allowSymlinks?: boolean; excludeFiles?: string[] } = {},
  ): Promise<{ outputDirectory: string; sizeBytes: number }> {
    throwIfCancelled(signal);
    const stat = await fs.stat(outputDirectory).catch(() => undefined);
    throwIfCancelled(signal);
    if (!stat?.isDirectory()) throw new Error(`构建产物目录不存在：${outputDirectory}`);
    if (!options.allowSymlinks) {
      await assertNoSymlinks(outputDirectory, signal);
    }
    // pnpm 安装的 Next.js standalone 产物包含指向包仓库的相对符号链接，
    // tar 会原样保留并在远端发布目录内解析，因此组装后的产物允许符号链接。
    for (const requiredFile of requiredFiles) {
      throwIfCancelled(signal);
      const requiredPath = resolveInside(outputDirectory, requiredFile, `产物必需文件 ${requiredFile}`);
      const requiredStat = await fs.stat(requiredPath).catch(() => undefined);
      throwIfCancelled(signal);
      if (!requiredStat?.isFile()) throw new Error(`产物目录缺少必需文件：${requiredFile}`);
    }
    const sizeBytes = await directorySize(outputDirectory, signal, options.excludeFiles ?? []);
    throwIfCancelled(signal);
    if (sizeBytes > maxBytes) throw new Error(`构建产物大小 ${sizeBytes} 字节超过限制 ${maxBytes} 字节`);
    return { outputDirectory, sizeBytes };
  }

  async restoreArtifact(preparation: ArtifactPreparation, onProgress?: (message: string) => void): Promise<void> {
    // Package-less static projects keep their existing artifact in place; it was never moved.
    if (preparation.hadOutput && !preparation.backupDirectory) return;
    // A missing backup means the original output was already restored (or was
    // never moved). Never move the current live output out of the way on a
    // repeated compensation attempt.
    if (preparation.backupDirectory && !(await exists(preparation.backupDirectory))) return;
    const generatedBackup = `${preparation.outputDirectory}.fe-deployer-generated-${Date.now()}`;
    if (await exists(preparation.outputDirectory)) {
      onProgress?.(`暂存新生成的产物目录：${preparation.outputDirectory}`);
      await crossDeviceRename(preparation.outputDirectory, generatedBackup, { onProgress });
    }
    if (preparation.backupDirectory && await exists(preparation.backupDirectory)) {
      onProgress?.(`恢复原有产物目录：${preparation.outputDirectory}`);
      await crossDeviceRename(preparation.backupDirectory, preparation.outputDirectory, { onProgress });
    }
    if (await exists(generatedBackup)) await removeTree(generatedBackup, onProgress);
  }

  async discardOriginalArtifact(preparation: ArtifactPreparation): Promise<void> {
    if (preparation.backupDirectory && await exists(preparation.backupDirectory)) await removeTree(preparation.backupDirectory);
  }

  async cleanupDependencies(
    preparation: ArtifactPreparation,
    restoreDependencies: boolean,
    onProgress?: (message: string) => void,
  ): Promise<void> {
    if (!restoreDependencies) return;
    if (preparation.dependenciesBackupDirectory && await exists(preparation.dependenciesBackupDirectory)) {
      const generatedBackup = `${preparation.nodeModulesDirectory}.fe-deployer-generated-${Date.now()}`;
      if (await exists(preparation.nodeModulesDirectory)) {
        onProgress?.(`暂存新安装的依赖目录：${preparation.nodeModulesDirectory}`);
        await crossDeviceRename(preparation.nodeModulesDirectory, generatedBackup, { onProgress });
      }
      onProgress?.(`恢复原有依赖目录：${preparation.nodeModulesDirectory}`);
      await crossDeviceRename(preparation.dependenciesBackupDirectory, preparation.nodeModulesDirectory, { onProgress });
      if (await exists(generatedBackup)) await removeTree(generatedBackup, onProgress);
    } else if (!preparation.hadNodeModules && await exists(preparation.nodeModulesDirectory)) {
      onProgress?.(`清理本次生成的依赖目录：${preparation.nodeModulesDirectory}`);
      await removeTree(preparation.nodeModulesDirectory);
    }
  }

  private async run(spec: CommandSpec, projectDirectory: string, options: BuildRunOptions): Promise<void> {
    const cwd = resolveCommandCwd(projectDirectory, spec);
    const result = await this.runner.run(spec, {
      cwd,
      signal: options.signal,
      onOutput: (chunk, stream) => options.onOutput?.(`${stream === 'stderr' ? '[stderr] ' : ''}${chunk}`),
    });
    if (result.code !== 0) {
      const detail = result.stderr.trim() || result.stdout.trim() || `退出码 ${result.code}`;
      throw new Error(`命令执行失败：${formatCommand(spec)}\n${detail}${commandFailureHint(spec, result.code, detail)}`);
    }
  }

  private async collectDependencyRuntime(
    directory: string,
    manager: Exclude<ProjectConfig['packageManager'], 'auto'>,
    signal?: AbortSignal,
  ): Promise<DependencyRuntime> {
    throwIfCancelled(signal);
    const result = await this.runner.run({ program: manager, args: ['--version'] }, {
      cwd: directory,
      signal,
      timeoutMs: 30000,
      maxOutputBytes: 4096,
    });
    throwIfCancelled(signal);
    if (result.code !== 0 || result.termination || result.terminationFailure) {
      const detail = result.stderr.trim() || result.stdout.trim() || `退出码 ${result.code}`;
      throw new UserFacingError(
        'package-manager-version-failed',
        `无法读取 ${manager} 版本，无法安全复用依赖：${detail}`,
        { manager, code: result.code, termination: result.termination, terminationFailure: result.terminationFailure },
      );
    }
    const packageManagerVersion = (result.stdout.trim() || result.stderr.trim()).split(/\r?\n/u)[0]?.trim() || 'unknown';
    return {
      nodeVersion: process.version,
      packageManager: manager,
      packageManagerVersion,
      platform: process.platform,
      arch: process.arch,
    };
  }
}

const GRADLEW_PROGRAM_PATTERN = /^(?:\.[\\/])?gradlew(?:\.bat)?$/iu;

/**
 * Gradle wrapper 的调用形式因平台而异：Windows 走 gradlew.bat，
 * 类 Unix 系统必须用相对路径 ./gradlew（spawn 不会在 PATH 之外查找当前目录）。
 */
function normaliseGradleProgram(program: string): string | undefined {
  if (!GRADLEW_PROGRAM_PATTERN.test(program)) return undefined;
  return process.platform === 'win32' ? 'gradlew.bat' : './gradlew';
}

function resolveCommandCwd(projectDirectory: string, spec: CommandSpec): string {
  if (!spec.cwd || !spec.cwd.trim()) return projectDirectory;
  return resolveInside(projectDirectory, spec.cwd, `命令工作目录 ${spec.cwd}`);
}

function commandFailureHint(spec: CommandSpec, code: number, detail: string): string {
  if (process.platform !== 'win32' || code !== 9009) return '';
  const manager = spec.program.replace(/\.(?:cmd|bat)$/iu, '').toLowerCase();
  if (!['npm', 'npx', 'pnpm', 'yarn', 'bun', 'corepack'].includes(manager)) return '';
  if (!/not recognized|不是内部或外部命令/iu.test(detail)) return '';
  return `\n未找到 ${manager} 命令，请先安装并加入 PATH；使用 Corepack 管理 Yarn 时请执行“corepack enable”后重启本工具。`;
}

async function resolvePackageManager(directory: string, requested: ProjectConfig['packageManager']): Promise<'npm' | 'pnpm' | 'yarn' | 'bun'> {
  if (requested !== 'auto') return requested;
  try {
    const packageJson = JSON.parse(await fs.readFile(path.join(directory, 'package.json'), 'utf8')) as { packageManager?: string };
    const packageManager = packageJson.packageManager?.split('@')[0];
    if (packageManager === 'npm' || packageManager === 'pnpm' || packageManager === 'yarn' || packageManager === 'bun') return packageManager;
  } catch {
    // Fall back to lockfile detection.
  }
  if (await exists(path.join(directory, 'pnpm-lock.yaml'))) return 'pnpm';
  if (await exists(path.join(directory, 'yarn.lock'))) return 'yarn';
  if (await exists(path.join(directory, 'bun.lockb')) || await exists(path.join(directory, 'bun.lock'))) return 'bun';
  return 'npm';
}

function normaliseCommand(
  command: CommandSpec,
  manager: Exclude<ProjectConfig['packageManager'], 'auto'>,
  purpose: 'install' | 'build',
  yarnInstallFlag: '--immutable' | '--frozen-lockfile' | undefined = '--immutable',
): CommandSpec {
  const gradleProgram = normaliseGradleProgram(command.program);
  if (gradleProgram) return { ...command, program: gradleProgram, args: [...command.args] };
  const args = [...command.args];
  if (command.program !== 'npm' && command.program !== 'pnpm' && command.program !== 'yarn' && command.program !== 'bun') return { ...command, args };
  if (purpose === 'install' && command.program === 'npm' && args.length === 1 && args[0] === 'ci' && manager !== 'npm') {
    if (manager === 'pnpm') return { ...command, program: manager, args: ['install', '--frozen-lockfile'] };
    if (manager === 'yarn') return { ...command, program: manager, args: ['install', yarnInstallFlag] };
    if (manager === 'bun') return { ...command, program: manager, args: ['install', '--frozen-lockfile'] };
  }
  if (purpose === 'build' && command.program === 'npm' && args[0] === 'run' && manager !== 'npm') {
    return { ...command, program: manager };
  }
  return { ...command, program: command.program || manager, args };
}

/**
 * Yarn classic (1.x) uses --frozen-lockfile; Yarn Berry (2+) uses --immutable.
 * The default config starts with npm ci, so this distinction matters when the
 * project is auto-detected from yarn.lock.
 */
async function resolveYarnInstallFlag(directory: string): Promise<'--immutable' | '--frozen-lockfile'> {
  try {
    const packageJson = JSON.parse(await fs.readFile(path.join(directory, 'package.json'), 'utf8')) as { packageManager?: string };
    const match = /^yarn@(\d+)/iu.exec(packageJson.packageManager || '');
    if (match && Number(match[1]) >= 2) return '--immutable';
  } catch {
    // Fall through to the Yarn project marker checks.
  }
  if (await exists(path.join(directory, '.yarnrc.yml')) || await exists(path.join(directory, '.yarn', 'releases'))) {
    return '--immutable';
  }
  return '--frozen-lockfile';
}

async function directorySize(directory: string, signal?: AbortSignal, excludeFiles: string[] = [], relativePrefix = ''): Promise<number> {
  throwIfCancelled(signal);
  const entries = await fs.readdir(directory, { withFileTypes: true });
  let total = 0;
  for (const entry of entries) {
    throwIfCancelled(signal);
    const relativePath = relativePrefix ? `${relativePrefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) total += await directorySize(path.join(directory, entry.name), signal, excludeFiles, relativePath);
    else if (entry.isFile()) {
      const item = path.join(directory, entry.name);
      if (excludeFiles.length && excludeFiles.some((pattern) => matchesExcludePattern(relativePath, pattern))) continue;
      total += (await fs.stat(item)).size;
      throwIfCancelled(signal);
    }
  }
  return total;
}

async function assertNoSymlinks(directory: string, signal?: AbortSignal): Promise<void> {
  throwIfCancelled(signal);
  const entries = await fs.readdir(directory, { withFileTypes: true });
  for (const entry of entries) {
    throwIfCancelled(signal);
    const item = path.join(directory, entry.name);
    const stat = await fs.lstat(item);
    if (stat.isSymbolicLink()) throw new Error(`产物目录不能包含符号链接：${item}`);
    if (stat.isDirectory()) await assertNoSymlinks(item, signal);
  }
}

async function exists(filePath: string): Promise<boolean> {
  return fs.stat(filePath).then(() => true).catch(() => false);
}

export async function removeTree(filePath: string, onProgress?: (message: string) => void): Promise<void> {
  await withProgressHeartbeat(
    () => fs.rm(filePath, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }),
    onProgress,
    `清理目录仍在进行：${path.basename(filePath)}`,
  );
}

/**
 * fs.rename() 不支持跨磁盘/跨文件系统移动（会抛 EXDEV）。
 * 此函数先尝试 rename，失败后回退到「复制 + 删除」。
 */
export async function crossDeviceRename(
  source: string,
  destination: string,
  options: CrossDeviceRenameOptions = {},
): Promise<void> {
  throwIfCancelled(options.signal);
  const destinationExisted = await exists(destination);
  try {
    await fs.rename(source, destination);
  } catch (error: unknown) {
    if (error && typeof error === 'object' && 'code' in error && (error as { code: string }).code === 'EXDEV') {
      options.onProgress?.(`跨磁盘暂存，正在复制：${source}`);
      try {
        await withProgressHeartbeat(
          () => fs.cp(source, destination, { recursive: true }),
          options.onProgress,
          `复制目录仍在进行：${path.basename(source)}`,
        );
        throwIfCancelled(options.signal);
        await withProgressHeartbeat(
          () => fs.rm(source, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }),
          options.onProgress,
          `清理原目录仍在进行：${path.basename(source)}`,
        );
      } catch (copyError) {
        // A failed copy must not leave a partially copied destination that can
        // be mistaken for a valid backup on the next recovery attempt.
        if (!destinationExisted) await removeTree(destination).catch(() => undefined);
        throw copyError;
      }
    } else {
      throw error;
    }
  }
}

async function withProgressHeartbeat<T>(
  operation: () => Promise<T>,
  onProgress: ((message: string) => void) | undefined,
  message: string,
): Promise<T> {
  if (!onProgress) return operation();
  const startedAt = Date.now();
  const timer = setInterval(() => {
    const elapsedSeconds = Math.floor((Date.now() - startedAt) / 1000);
    try {
      onProgress(`${message}（已持续 ${elapsedSeconds} 秒）`);
    } catch {
      // Progress reporting must never abort a filesystem operation.
    }
  }, 5000);
  timer.unref?.();
  try {
    return await operation();
  } finally {
    clearInterval(timer);
  }
}

export function createReleaseId(branch: string | undefined, commit: string | undefined, volatile = false): string {
  const branchPart = safeFileName(branch || 'workspace');
  const commitPart = safeFileName((commit || 'no-commit').slice(0, 12));
  // A clean commit is immutable, so the same source revision can reuse an
  // existing remote release and skip a second upload. Workspace builds and
  // dirty repositories retain a timestamp to avoid reusing mutable output.
  const suffix = !commit || volatile ? `-${Date.now()}` : '';
  return `${branchPart}-${commitPart}${suffix}`;
}

/** Content-addressed identity used by remote release reuse and manifests. */
export function createArtifactReleaseId(sha256: string): string {
  const digest = sha256.trim().toLowerCase().replace(/[^a-f0-9]/gu, '');
  if (!digest) throw new UserFacingError('artifact-identity', '发布包缺少有效的 SHA-256 摘要');
  return `sha256-${digest.slice(0, 64)}`;
}

const DEPENDENCY_MARKER = '.fe-deployer-dependency.json';

async function shouldReuseDependencies(
  nodeModulesDirectory: string,
  policy: DependencyInstallPolicy,
  fingerprint: string | undefined,
): Promise<boolean> {
  if (policy === 'always' || !(await exists(nodeModulesDirectory))) return false;
  if (policy === 'ifMissing') return true;
  return Boolean(fingerprint && await dependencyMarkerMatches(nodeModulesDirectory, fingerprint));
}

async function dependencyMarkerMatches(nodeModulesDirectory: string, fingerprint: string): Promise<boolean> {
  try {
    const marker = JSON.parse(await fs.readFile(path.join(nodeModulesDirectory, DEPENDENCY_MARKER), 'utf8')) as { fingerprint?: unknown };
    return marker.fingerprint === fingerprint;
  } catch {
    return false;
  }
}

async function writeDependencyMarker(nodeModulesDirectory: string, fingerprint: string): Promise<void> {
  await fs.mkdir(nodeModulesDirectory, { recursive: true });
  const markerPath = path.join(nodeModulesDirectory, DEPENDENCY_MARKER);
  const temporaryPath = `${markerPath}.tmp-${randomUUID().slice(0, 8)}`;
  await fs.writeFile(temporaryPath, `${JSON.stringify({ fingerprint, generatedAt: new Date().toISOString() })}\n`, 'utf8');
  await fs.rename(temporaryPath, markerPath);
}

export async function calculateDependencyFingerprint(directory: string, project: ProjectConfig, runtime?: DependencyRuntime): Promise<string> {
  const effectiveRuntime = runtime || {
    nodeVersion: process.version,
    packageManager: await resolvePackageManager(directory, project.packageManager),
    packageManagerVersion: 'unknown',
    platform: process.platform,
    arch: process.arch,
  } satisfies DependencyRuntime;
  const hash = createHash('sha256');
  hash.update(`${JSON.stringify(effectiveRuntime)}\n`);
  hash.update(`${JSON.stringify(project.install)}\n`);
  const files = [
    'package.json',
    'package-lock.json',
    'npm-shrinkwrap.json',
    'pnpm-lock.yaml',
    'yarn.lock',
    'bun.lockb',
    'bun.lock',
    '.npmrc',
    '.yarnrc',
    '.yarnrc.yml',
    '.pnpmfile.cjs',
    '.pnpmfile.mjs',
    'pnpm-workspace.yaml',
    'bunfig.toml',
    '.bunfig.toml',
  ];
  for (const file of files) {
    const filePath = path.join(directory, file);
    try {
      hash.update(`${file}\n`);
      hash.update(await fs.readFile(filePath));
    } catch {
      hash.update(`${file}:missing\n`);
    }
  }
  return hash.digest('hex');
}

function throwIfCancelled(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new UserFacingError('cancelled', '操作已取消');
}
