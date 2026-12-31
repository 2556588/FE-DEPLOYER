import { promises as fs, type Dirent } from 'node:fs';
import path from 'node:path';
import type { ScanCandidate } from '../../shared/project-types';

const DEFAULT_MAX_DEPTH = 2;

/** 扫描时跳过的重目录（另加：所有点开头目录一律跳过，覆盖 .git/.next 等）。 */
const IGNORED_DIRECTORY_NAMES = new Set(['node_modules', 'dist', 'build', 'out', 'coverage', 'vendor', 'tmp']);

export interface ScanOptions {
  /** 根目录之下最多下钻的层数（默认 2）。 */
  maxDepth?: number;
  /** Windows 大小写不敏感去重；缺省跟随 process.platform。 */
  caseInsensitive?: boolean;
}

interface WalkerContext {
  maxDepth: number;
  caseInsensitive: boolean;
  seen: Set<string>;
  candidates: ScanCandidate[];
}

export async function scanProjectRoots(roots: string[], options: ScanOptions = {}): Promise<ScanCandidate[]> {
  const context: WalkerContext = {
    maxDepth: options.maxDepth ?? DEFAULT_MAX_DEPTH,
    caseInsensitive: options.caseInsensitive ?? process.platform === 'win32',
    seen: new Set<string>(),
    candidates: [],
  };
  for (const root of roots) {
    // 根目录自身含 package.json/.git 时也是候选（用户可能直接把某个项目目录配为扫描根）。
    const rootKey = normalizeDirectoryKey(root, context.caseInsensitive);
    if (!context.seen.has(rootKey)) {
      context.seen.add(rootKey);
      const rootCandidate = await describeCandidate(root);
      if (rootCandidate) context.candidates.push(rootCandidate);
    }
    await walkRoot(root, 0, context);
  }
  return context.candidates.sort((a, b) => a.directory.localeCompare(b.directory));
}

export async function readPackageScripts(directory: string): Promise<string[]> {
  const manifestPath = path.join(directory, 'package.json');
  let raw: string;
  try {
    raw = await fs.readFile(manifestPath, 'utf8');
  } catch {
    return [];
  }
  try {
    const parsed = JSON.parse(raw) as { scripts?: unknown };
    if (!parsed.scripts || typeof parsed.scripts !== 'object' || Array.isArray(parsed.scripts)) return [];
    const names = Object.keys(parsed.scripts).filter((name) => name.length > 0);
    return names.slice(0, 100);
  } catch {
    return [];
  }
}

async function walkRoot(root: string, depth: number, context: WalkerContext): Promise<void> {
  let entries: Dirent[];
  try {
    entries = await fs.readdir(root, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (entry.name.startsWith('.') || IGNORED_DIRECTORY_NAMES.has(entry.name.toLowerCase())) continue;
    if (entry.isSymbolicLink()) continue;
    const directory = path.join(root, entry.name);
    const key = normalizeDirectoryKey(directory, context.caseInsensitive);
    if (context.seen.has(key)) continue;
    context.seen.add(key);

    const candidate = await describeCandidate(directory);
    if (candidate) context.candidates.push(candidate);

    if (depth + 1 < context.maxDepth) {
      await walkRoot(directory, depth + 1, context);
    }
  }
}

async function describeCandidate(directory: string): Promise<ScanCandidate | undefined> {
  const [hasPackageJson, hasGit] = await Promise.all([
    pathExists(path.join(directory, 'package.json')),
    pathExists(path.join(directory, '.git')),
  ]);
  if (!hasPackageJson && !hasGit) return undefined;
  return {
    directory,
    name: path.basename(directory),
    hasPackageJson,
    hasGit,
    scripts: hasPackageJson ? await readPackageScripts(directory) : [],
  };
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await fs.access(target);
    return true;
  } catch {
    return false;
  }
}

/** 跨扫描/查询统一目录键：绝对路径 + Windows 大小写不敏感。 */
export function normalizeDirectoryKey(directory: string, caseInsensitive = process.platform === 'win32'): string {
  const resolved = path.resolve(directory);
  return caseInsensitive ? resolved.toLowerCase() : resolved;
}
