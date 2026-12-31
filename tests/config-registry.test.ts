import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CURRENT_CONFIG_SCHEMA_VERSION, DEFAULT_CONFIG } from '../src/shared/config-schema';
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

  it('deletes configs and allows removing every config down to zero', async () => {
    const first = await registry.create('First');
    const second = await registry.create('Second');
    await registry.delete(first.id);
    expect((await registry.list()).map((item) => item.id)).toEqual([second.id]);
    // 工作台允许 0 配置状态（空态引导新建/导入）
    await registry.delete(second.id);
    expect(await registry.list()).toEqual([]);
  });

  it('reports incompleteFields and pendingCredential in summaries', async () => {
    const created = await registry.create('Incomplete');
    let [summary] = await registry.list();
    expect(summary?.incompleteFields).toEqual(['project.directory', 'server.host', 'server.username', 'server.remotePath']);
    expect(summary?.pendingCredential).toBe(true);

    const filled = await registry.load(created.id);
    filled.project.directory = 'D:/projects/mes-web';
    filled.server = { ...filled.server, host: '10.0.0.5', username: 'deploy', remotePath: '/srv/app' };
    await registry.save(filled);
    [summary] = await registry.list();
    expect(summary?.incompleteFields).toEqual([]);
    // 仍未保存凭据 → pendingCredential 保持 true
    expect(summary?.pendingCredential).toBe(true);
  });

  it('backs up and atomically migrates a v1 file on load', async () => {
    const filePath = path.join(directory, 'legacy.fe-deploy.json');
    const legacy = { ...structuredClone(DEFAULT_CONFIG), schemaVersion: 1, id: 'legacy', displayName: 'Legacy' };
    await fs.writeFile(filePath, `${JSON.stringify(legacy, null, 2)}\n`, 'utf8');

    const loaded = await registry.load(filePath);
    expect(loaded.schemaVersion).toBe(2);
    expect(JSON.parse(await fs.readFile(filePath, 'utf8')).schemaVersion).toBe(2);
    const backups = (await fs.readdir(directory)).filter((name) => name.startsWith('legacy.fe-deploy.json.v1-') && name.endsWith('.bak'));
    expect(backups).toHaveLength(1);
    expect(JSON.parse(await fs.readFile(path.join(directory, backups[0]!), 'utf8')).schemaVersion).toBe(1);
  });

  it('reports an explicit warning when the removed source provider field is found', async () => {
    const filePath = path.join(directory, 'legacy-provider.fe-deploy.json');
    const legacyProvider = {
      ...structuredClone(DEFAULT_CONFIG),
      id: 'legacy-provider',
      displayName: 'Legacy provider',
      source: { ...structuredClone(DEFAULT_CONFIG.source), provider: 'codeup' },
    };
    await fs.writeFile(filePath, `${JSON.stringify(legacyProvider, null, 2)}\n`, 'utf8');

    const [summary] = await registry.list();
    expect(summary?.warnings).toContain('source.provider 已废弃并被忽略；所有来源统一使用本地 Git 仓库和 source.remote');
    expect(await registry.load('legacy-provider')).not.toHaveProperty('source.provider');
  });

  it('rejects a future config without rewriting it', async () => {
    const filePath = path.join(directory, 'future.fe-deploy.json');
    const future = { ...structuredClone(DEFAULT_CONFIG), schemaVersion: 99, id: 'future', displayName: 'Future', futureField: { enabled: true } };
    const content = `${JSON.stringify(future, null, 2)}\n`;
    await fs.writeFile(filePath, content, 'utf8');

    await expect(registry.load(filePath)).rejects.toMatchObject({ code: 'config-future-version' });
    expect(await fs.readFile(filePath, 'utf8')).toBe(content);
    expect((await fs.readdir(directory)).filter((name) => name.includes('future.fe-deploy.json.v1-'))).toHaveLength(0);
  });

  it('does not create a migration backup when the v1 payload is invalid', async () => {
    const filePath = path.join(directory, 'invalid.fe-deploy.json');
    const content = JSON.stringify({ schemaVersion: 1, id: '../invalid', displayName: 'Invalid' });
    await fs.writeFile(filePath, content, 'utf8');
    await expect(registry.load(filePath)).rejects.toThrow();
    expect(await fs.readFile(filePath, 'utf8')).toBe(content);
    expect((await fs.readdir(directory)).some((name) => name.startsWith('invalid.fe-deploy.json.v1-'))).toBe(false);
  });

  it('never downgrades a future object through save', async () => {
    await expect(registry.save({ ...structuredClone(DEFAULT_CONFIG), schemaVersion: 99, id: 'future', displayName: 'Future' }))
      .rejects.toMatchObject({ code: 'config-future-version' });
  });

  it('does not let a current-schema save overwrite an existing future-version file', async () => {
    const filePath = path.join(directory, 'future.fe-deploy.json');
    const future = { ...structuredClone(DEFAULT_CONFIG), schemaVersion: CURRENT_CONFIG_SCHEMA_VERSION + 1, id: 'future', displayName: 'Future' };
    const content = `${JSON.stringify(future, null, 2)}\n`;
    await fs.writeFile(filePath, content, 'utf8');

    await expect(registry.save({ ...structuredClone(DEFAULT_CONFIG), id: 'future', displayName: 'Attempted overwrite' }))
      .rejects.toMatchObject({ code: 'config-future-version' });
    expect(await fs.readFile(filePath, 'utf8')).toBe(content);
  });

  it('imports pasted JSON as a new config with a fresh id', async () => {
    const source = { ...structuredClone(DEFAULT_CONFIG), id: 'mes-web', displayName: 'MES 测试环境' };
    const imported = await registry.importJson(JSON.stringify(source, null, 2));
    expect(imported.id).not.toBe('mes-web');
    expect(imported.displayName).toBe('MES 测试环境');
    const summaries = await registry.list();
    expect(summaries).toHaveLength(1);
    expect(summaries[0]?.displayName).toBe('MES 测试环境');
  });

  it('rejects invalid JSON and future versions when importing pasted JSON', async () => {
    await expect(registry.importJson('{ not json')).rejects.toThrow('不是有效 JSON');
    const future = { ...structuredClone(DEFAULT_CONFIG), schemaVersion: CURRENT_CONFIG_SCHEMA_VERSION + 1, id: 'future', displayName: 'Future' };
    await expect(registry.importJson(JSON.stringify(future))).rejects.toMatchObject({ code: 'config-future-version' });
    expect(await registry.list()).toHaveLength(0);
  });

  it('persists normalized monitor environment ids and rejects invalid enabled selections', async () => {
    const config = structuredClone(DEFAULT_CONFIG);
    config.id = 'monitor-env';
    config.displayName = '监听环境';
    config.source.defaultRef = 'main';
    config.server = { ...config.server, host: '10.0.0.1', remotePath: '/srv/prod' };
    config.environments = [
      { id: 'env-beta', name: '测试', server: { ...config.server, host: '10.0.0.2', remotePath: '/srv/test' } },
      { id: 'env-prod', name: '正式', server: { ...config.server, host: '10.0.0.3', remotePath: '/srv/prod2' }, sourceOverrides: { refType: 'branch', defaultRef: 'develop' } },
    ];
    config.branchMonitor = { enabled: true, intervalMinutes: 5, autoDeploy: false };
    const saved = await registry.save(config);
    expect(saved.branchMonitor.environmentIds).toEqual(['default']);
    expect((await registry.load('monitor-env')).branchMonitor.environmentIds).toEqual(['default']);

    const invalid = structuredClone(saved);
    invalid.branchMonitor.environmentIds = ['env-prod'];
    await expect(registry.save(invalid)).rejects.toMatchObject({ code: 'branch-monitor-env-invalid' });
    expect((await registry.load('monitor-env')).branchMonitor.environmentIds).toEqual(['default']);

    const withBeta = structuredClone(saved);
    withBeta.branchMonitor.environmentIds = ['default', 'env-beta'];
    expect((await registry.save(withBeta)).branchMonitor.environmentIds).toEqual(['default', 'env-beta']);
  });
});
