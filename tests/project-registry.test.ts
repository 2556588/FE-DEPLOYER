import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ProjectRegistry } from '../src/main/services/project-registry';
import { MemorySecretStorage } from '../src/main/services/secret-storage';
import type { ConfigSummary } from '../src/shared/config-types';
import type { ProjectRecordInput } from '../src/shared/project-types';

function summary(partial: Partial<ConfigSummary> & { id: string }): ConfigSummary {
  return {
    displayName: partial.id,
    filePath: `${partial.id}.fe-deploy.json`,
    projectDirectory: '',
    defaultRef: '',
    host: '',
    remotePath: '',
    valid: true,
    validationErrors: [],
    warnings: [],
    ...partial,
  };
}

describe('ProjectRegistry', () => {
  let root: string;
  let registry: ProjectRegistry;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'fe-deployer-projects-'));
    registry = new ProjectRegistry({ filePath: path.join(root, 'projects.json'), secrets: new MemorySecretStorage() });
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it('encrypts dev command env values on disk and only exposes envKeys through public views', async () => {
    const input: ProjectRecordInput = {
      name: '演示项目',
      directory: root,
      devCommands: [{ label: 'dev', program: 'npm.cmd', args: ['run', 'dev'], source: 'script', isDefault: true }],
    };
    const saved = await registry.save(input);
    const preset = saved.devCommands[0]!;
    expect(preset.envKeys).toEqual([]);

    // 更新路径必须携带 preset id（渲染层始终持有公共视图返回的 id）
    const withEnv = await registry.save(
      { ...input, id: saved.id, devCommands: [{ ...input.devCommands![0]!, id: preset.id }] },
      { [preset.id]: { API_TOKEN: 'super-secret-value', PLAIN: 'value' } },
    );
    expect(withEnv.devCommands[0]?.envKeys).toEqual(['API_TOKEN', 'PLAIN']);
    expect(JSON.stringify(withEnv)).not.toContain('super-secret-value');

    const onDisk = await fs.readFile(path.join(root, 'projects.json'), 'utf8');
    expect(onDisk).not.toContain('super-secret-value');
    const storedPreset = JSON.parse(onDisk).projects[0].devCommands[0];
    expect(storedPreset.encryptedEnv.API_TOKEN).not.toBe('super-secret-value');
    expect(Object.keys(storedPreset.encryptedEnv)).toEqual(['API_TOKEN', 'PLAIN']);
    // 公共视图绝不携带密文
    expect(JSON.stringify(withEnv)).not.toContain('encryptedEnv');
  });

  it('reveals decrypted env values only through an explicit reveal call', async () => {
    const saved = await registry.save({ name: 'demo', directory: '', devCommands: [{ label: 'dev', program: 'node.exe', args: [], source: 'custom' }] });
    const preset = saved.devCommands[0]!;
    const updated = await registry.save(
      { name: 'demo', id: saved.id, directory: '', devCommands: [{ id: preset.id, label: 'dev', program: 'node.exe', args: [], source: 'custom' }] },
      { [preset.id]: { TOKEN: 'abc123' } },
    );
    expect(updated.devCommands[0]?.envKeys).toEqual(['TOKEN']);
    expect(await registry.revealEnv(saved.id, preset.id)).toEqual({ TOKEN: 'abc123' });
  });

  it('keeps a corrupt projects.json untouched and refuses save until overwriteCorrupt', async () => {
    await fs.writeFile(path.join(root, 'projects.json'), '{ broken json', 'utf8');
    await expect(registry.list()).rejects.toMatchObject({ code: 'projects-corrupt' });
    await expect(registry.save({ name: 'demo', directory: '' })).rejects.toMatchObject({ code: 'projects-corrupt' });
    expect(await fs.readFile(path.join(root, 'projects.json'), 'utf8')).toBe('{ broken json');

    await registry.save({ name: 'demo', directory: '' }, undefined, { overwriteCorrupt: true });
    const backups = (await fs.readdir(root)).filter((name) => name.includes('projects.json.corrupt-'));
    expect(backups).toHaveLength(1);
    expect(await fs.readFile(path.join(root, backups[0]!), 'utf8')).toBe('{ broken json');
    expect(await registry.list()).toHaveLength(1);
  });

  it('refuses to silently overwrite a future-version projects.json', async () => {
    const futureContent = JSON.stringify({ schemaVersion: 99, projects: [] });
    await fs.writeFile(path.join(root, 'projects.json'), futureContent, 'utf8');
    await expect(registry.list()).rejects.toMatchObject({ code: 'projects-future-version' });
    await expect(registry.save({ name: 'demo', directory: '' })).rejects.toMatchObject({ code: 'projects-future-version' });
    expect(await fs.readFile(path.join(root, 'projects.json'), 'utf8')).toBe(futureContent);
    await registry.save({ name: 'demo', directory: '' }, undefined, { overwriteCorrupt: true });
    expect(await registry.list()).toHaveLength(1);
  });

  it('unlinks deploy config references and deletes records without touching the disk directory', async () => {
    const saved = await registry.save({ name: 'demo', directory: root, deployConfigIds: ['alpha', 'beta'] });
    await registry.unlinkDeployConfig('alpha');
    expect((await registry.get(saved.id)).deployConfigIds).toEqual(['beta']);

    await registry.delete(saved.id);
    await expect(registry.get(saved.id)).rejects.toMatchObject({ code: 'project-not-found' });
    // 绝不删除磁盘仓库本身
    const stat = await fs.stat(root);
    expect(stat.isDirectory()).toBe(true);
  });

  it('finds projects by directory case-insensitively and reports pendingDirectory', async () => {
    const saved = await registry.save({ name: 'demo', directory: root });
    const found = await registry.findByDirectory(process.platform === 'win32' ? root.toUpperCase() : root);
    expect(found?.id).toBe(saved.id);

    const pending = await registry.save({ name: '待绑定', directory: '' });
    expect(pending.pendingDirectory).toBe(true);
    expect(saved.pendingDirectory).toBe(false);
  });

  it('suggests projects from deploy config summaries, merging configs by directory', async () => {
    const projectDir = path.join(root, 'mes-web');
    await fs.mkdir(projectDir, { recursive: true });
    await fs.writeFile(path.join(projectDir, 'package.json'), JSON.stringify({ name: 'mes-web', scripts: { dev: 'vite', start: 'node server.js' } }), 'utf8');

    const suggestions = await registry.suggestFromDeployConfigs([
      summary({ id: 'a', projectDirectory: projectDir }),
      summary({ id: 'b', projectDirectory: process.platform === 'win32' ? projectDir.toUpperCase() : projectDir }),
      summary({ id: 'c', projectDirectory: '' }),
      summary({ id: 'd', projectDirectory: path.join(root, 'missing-dir') }),
    ]);
    const suggestion = suggestions.find((item) => item.directory === projectDir);
    expect(suggestion).toMatchObject({ name: 'mes-web', devScripts: ['dev', 'start'], alreadyManaged: false });
    expect(suggestion?.deployConfigIds.sort()).toEqual(['a', 'b']);
    // 空目录汇总与不存在的目录不出建议
    expect(suggestions).toHaveLength(1);

    await registry.save({ name: 'mes-web', directory: projectDir });
    const second = await registry.suggestFromDeployConfigs([summary({ id: 'a', projectDirectory: projectDir })]);
    expect(second.find((item) => item.directory === projectDir)?.alreadyManaged).toBe(true);
  });

  it('discovers package.json scripts for an existing directory and returns empty for missing ones', async () => {
    const projectDir = path.join(root, 'web');
    await fs.mkdir(projectDir, { recursive: true });
    await fs.writeFile(path.join(projectDir, 'package.json'), JSON.stringify({ scripts: { dev: 'vite', build: 'vite build' } }), 'utf8');
    expect(await registry.discoverScripts(projectDir)).toEqual(['dev', 'build']);
    expect(await registry.discoverScripts(path.join(root, 'nope'))).toEqual([]);
  });
});
