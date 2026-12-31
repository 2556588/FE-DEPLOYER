import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { scanProjectRoots } from '../src/main/services/project-scanner';

async function makeProject(dir: string): Promise<void> {
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: path.basename(dir), scripts: { dev: 'vite' } }), 'utf8');
}

describe('scanProjectRoots', () => {
  let root: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'fe-deployer-scan-'));
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it('finds candidates up to depth 2 and skips ignored directories', async () => {
    // 深度 1 与深度 2 的候选
    await makeProject(path.join(root, 'one'));
    await makeProject(path.join(root, 'apps', 'web'));
    // 深度 3 不进结果
    await makeProject(path.join(root, 'apps', 'web', 'inner'));
    // 忽略目录内的 package.json 不进结果
    await makeProject(path.join(root, 'node_modules', 'some-lib'));
    await makeProject(path.join(root, 'dist', 'bundle'));
    await makeProject(path.join(root, 'build', 'out'));
    await makeProject(path.join(root, '.git'));
    await makeProject(path.join(root, '.next', 'server'));
    await makeProject(path.join(root, 'out', 'render'));
    // 无 package.json / .git 的目录不是候选
    await fs.mkdir(path.join(root, 'plain'), { recursive: true });

    const candidates = await scanProjectRoots([root], { caseInsensitive: true });
    const directories = candidates.map((item) => item.directory);
    expect(directories).toContain(path.join(root, 'one'));
    expect(directories).toContain(path.join(root, 'apps', 'web'));
    expect(directories).not.toContain(path.join(root, 'apps', 'web', 'inner'));
    expect(directories).not.toContain(path.join(root, 'node_modules', 'some-lib'));
    expect(directories).not.toContain(path.join(root, 'dist', 'bundle'));
    expect(directories).not.toContain(path.join(root, '.git'));
    expect(directories).not.toContain(path.join(root, 'build', 'out'));
    expect(directories).not.toContain(path.join(root, '.next', 'server'));
    expect(directories).not.toContain(path.join(root, 'out', 'render'));
    expect(directories).not.toContain(path.join(root, 'plain'));
    // 根目录自身因测试树中存在 .git 而成为合法候选（根目录即候选的设计）
    expect(directories).toContain(root);

    const web = candidates.find((item) => item.directory === path.join(root, 'apps', 'web'));
    expect(web).toMatchObject({ name: 'web', hasPackageJson: true, hasGit: false, scripts: ['dev'] });
  });

  it('accepts git repositories without package.json and dedupes case-insensitive roots', async () => {
    const gitProject = path.join(root, 'git-only');
    await fs.mkdir(path.join(gitProject, '.git'), { recursive: true });

    const upperRoot = path.join(root.toUpperCase(), 'git-only');
    const candidates = await scanProjectRoots([gitProject, process.platform === 'win32' ? upperRoot : gitProject], { caseInsensitive: true });
    expect(candidates.map((item) => item.directory)).toEqual([gitProject]);
    expect(candidates[0]).toMatchObject({ hasPackageJson: false, hasGit: true, scripts: [] });
  });

  it('returns empty for missing roots', async () => {
    await expect(scanProjectRoots([path.join(root, 'nope')])).resolves.toEqual([]);
  });
});
