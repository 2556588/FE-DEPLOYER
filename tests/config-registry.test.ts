import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_CONFIG } from '../src/shared/config-schema';
import { ConfigRegistry } from '../src/main/services/config-registry';

describe('ConfigRegistry', () => {
  let directory: string;
  let registry: ConfigRegistry;

  beforeEach(async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'fe-deployer-config-'));
    registry = new ConfigRegistry({ directory });
  });

  afterEach(async () => {
    await fs.rm(directory, { recursive: true, force: true });
  });

  it('creates, saves, lists and reloads independent project files', async () => {
    const created = await registry.create('MES Web');
    created.project.directory = 'D:/projects/mes-web';
    await registry.save(created);
    const summaries = await registry.list();
    expect(summaries).toHaveLength(1);
    expect(summaries[0]?.displayName).toBe('MES Web');
    expect((await registry.load(created.id)).project.directory).toBe('D:/projects/mes-web');
    expect((await fs.readdir(directory)).some((name) => name.endsWith('.fe-deploy.json'))).toBe(true);
  });

  it('duplicates a config without sharing nested values', async () => {
    const original = await registry.save({ ...DEFAULT_CONFIG, id: 'one', displayName: 'One' });
    const duplicate = await registry.duplicate(original.id);
    duplicate.project.requiredFiles.push('version.json');
    expect((await registry.load(original.id)).project.requiredFiles).not.toContain('version.json');
    expect(duplicate.id).not.toBe(original.id);
  });

  it('deletes a config and protects the last remaining file', async () => {
    const first = await registry.create('First');
    const second = await registry.create('Second');
    await registry.delete(first.id);
    expect((await registry.list()).map((item) => item.id)).toEqual([second.id]);
    await expect(registry.delete(second.id)).rejects.toThrow('至少保留一个配置文件');
  });
});
