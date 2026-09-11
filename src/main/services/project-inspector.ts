import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { ProjectInspection } from '../../shared/config-types';
import { GitService } from './git-service';

const BUILD_DIRECTORY_CANDIDATES = ['build', 'dist', 'out', 'public'];

export class ProjectInspector {
  constructor(private readonly git: GitService = new GitService()) {}

  async inspect(directory: string): Promise<ProjectInspection> {
    const absolute = path.resolve(directory);
    let stat;
    try {
      stat = await fs.stat(absolute);
    } catch {
      return {
        exists: false,
        isDirectory: false,
        packageJsonExists: false,
        isGitRepository: false,
        availableBuildScripts: [],
        detectedArtifactDirectories: [],
        dirty: false,
        warnings: ['项目目录不存在或无法访问'],
      };
    }
    if (!stat.isDirectory()) {
      return {
        exists: true,
        isDirectory: false,
        packageJsonExists: false,
        isGitRepository: false,
        availableBuildScripts: [],
        detectedArtifactDirectories: [],
        dirty: false,
        warnings: ['选择的路径不是目录'],
      };
    }

    const packagePath = path.join(absolute, 'package.json');
    let packageJson: { scripts?: Record<string, unknown>; packageManager?: string } | undefined;
    try {
      packageJson = JSON.parse(await fs.readFile(packagePath, 'utf8')) as typeof packageJson;
    } catch {
      // Package-less static projects can still be archived, but cannot be built automatically.
    }

    const detectedArtifactDirectories: string[] = [];
    for (const candidate of BUILD_DIRECTORY_CANDIDATES) {
      try {
        if ((await fs.stat(path.join(absolute, candidate))).isDirectory()) detectedArtifactDirectories.push(candidate);
      } catch {
        // Candidate does not exist.
      }
    }

    const gitInfo = await this.git.tryGetStatus(absolute);
    return {
      exists: true,
      isDirectory: true,
      packageJsonExists: Boolean(packageJson),
      isGitRepository: Boolean(gitInfo),
      packageManager: await detectPackageManager(absolute, packageJson),
      availableBuildScripts: packageJson?.scripts
        ? Object.keys(packageJson.scripts).filter((name) => name.toLowerCase().includes('build'))
        : [],
      detectedArtifactDirectories,
      currentBranch: gitInfo?.currentBranch,
      currentCommit: gitInfo?.currentCommit,
      gitRemote: gitInfo ? await this.git.tryGetRemote(absolute) : undefined,
      dirty: gitInfo?.dirty ?? false,
      warnings: buildWarnings(packageJson, gitInfo),
    };
  }
}

async function detectPackageManager(
  directory: string,
  packageJson: { packageManager?: string } | undefined,
): Promise<'npm' | 'pnpm' | 'yarn' | 'bun' | undefined> {
  if (packageJson?.packageManager) {
    const name = packageJson.packageManager.split('@')[0];
    if (name === 'npm' || name === 'pnpm' || name === 'yarn' || name === 'bun') return name;
  }
  const lockFiles: Array<[string, 'npm' | 'pnpm' | 'yarn' | 'bun']> = [
    ['pnpm-lock.yaml', 'pnpm'],
    ['yarn.lock', 'yarn'],
    ['bun.lockb', 'bun'],
    ['package-lock.json', 'npm'],
  ];
  for (const [file, manager] of lockFiles) {
    try {
      const stat = await fs.stat(path.join(directory, file));
      if (stat.isFile()) return manager;
    } catch {
      // Ignore permission errors and leave the value undefined.
    }
  }
  return undefined;
}

function buildWarnings(
  packageJson: { scripts?: Record<string, unknown> } | undefined,
  gitInfo: { dirty: boolean } | undefined,
): string[] {
  const warnings: string[] = [];
  if (!packageJson) warnings.push('未找到 package.json，将跳过依赖安装和构建命令');
  else if (!Object.keys(packageJson.scripts || {}).some((name) => name.toLowerCase().includes('build'))) {
    warnings.push('package.json 中未检测到 build 相关脚本，请确认构建命令');
  }
  if (gitInfo?.dirty) warnings.push('当前 Git 工作区有未提交变更，默认发布会阻止切换分支');
  return warnings;
}
