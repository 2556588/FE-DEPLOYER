import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { VaultService } from '../src/main/services/vault-service';
import { MemorySecretStorage } from '../src/main/services/secret-storage';
import type { VaultEntryInput } from '../src/shared/vault-types';

describe('VaultService', () => {
  let root: string;
  let service: VaultService;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'fe-deployer-vault-'));
    service = new VaultService({ filePath: path.join(root, 'vault.json'), secrets: new MemorySecretStorage() });
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it('encrypts credential secrets on disk and never returns them through public views', async () => {
    const saved = await service.save({
      kind: 'credential',
      scope: 'global',
      title: '测试账号',
      username: 'deployer',
      secret: 'plain-secret-value',
      fields: { tenant: 'acme-corp', apiToken: 'tok-123' },
    });
    expect(saved.kind === 'credential' && saved.hasSecret).toBe(true);
    expect(saved.kind === 'credential' && saved.secretFieldKeys).toEqual(['apiToken', 'tenant']);
    const serialized = JSON.stringify(saved);
    expect(serialized).not.toContain('plain-secret-value');
    expect(serialized).not.toContain('tok-123');
    expect(serialized).not.toContain('encryptedSecret');
    // 用户名与键名不算敏感，保留以便识别
    expect(saved.kind === 'credential' && saved.username).toBe('deployer');

    const onDisk = await fs.readFile(path.join(root, 'vault.json'), 'utf8');
    expect(onDisk).not.toContain('plain-secret-value');
    expect(onDisk).not.toContain('tok-123');
  });

  it('rejects unsafe link urls, empty command programs, empty snippets and project scope without projectId', async () => {
    await expect(service.save({ kind: 'link', scope: 'global', title: '内网', url: 'file:///C:/x' }))
      .rejects.toMatchObject({ code: 'vault-invalid' });
    await expect(service.save({ kind: 'link', scope: 'global', title: '注入', url: 'javascript:alert(1)' }))
      .rejects.toMatchObject({ code: 'vault-invalid' });
    await expect(service.save({ kind: 'command', scope: 'global', title: '空命令', program: '  ', args: [], cwdScope: 'project' }))
      .rejects.toMatchObject({ code: 'vault-invalid' });
    await expect(service.save({ kind: 'snippet', scope: 'global', title: '空片段', content: '  ' }))
      .rejects.toMatchObject({ code: 'vault-invalid' });
    await expect(service.save({ kind: 'link', scope: 'project', title: '缺项目', url: 'https://example.com' }))
      .rejects.toMatchObject({ code: 'vault-invalid' });
    await expect(service.save({ kind: 'link', scope: 'global', title: 'ok', url: 'https://example.com' }))
      .resolves.toMatchObject({ kind: 'link', url: 'https://example.com' });
  });

  it('keeps a corrupt or future-version vault.json untouched until an overwriteCorrupt save', async () => {
    await fs.writeFile(path.join(root, 'vault.json'), '{ broken json', 'utf8');
    await expect(service.list()).rejects.toMatchObject({ code: 'vault-corrupt' });
    await expect(service.save({ kind: 'link', scope: 'global', title: 'x', url: 'https://example.com' }))
      .rejects.toMatchObject({ code: 'vault-corrupt' });
    expect(await fs.readFile(path.join(root, 'vault.json'), 'utf8')).toBe('{ broken json');

    await service.save({ kind: 'link', scope: 'global', title: 'x', url: 'https://example.com' }, { overwriteCorrupt: true });
    const backups = (await fs.readdir(root)).filter((name) => name.includes('vault.json.corrupt-'));
    expect(backups).toHaveLength(1);
    expect(await fs.readFile(path.join(root, backups[0]!), 'utf8')).toBe('{ broken json');
    expect(await service.list()).toHaveLength(1);

    const future = JSON.stringify({ schemaVersion: 99, entries: [] });
    await fs.writeFile(path.join(root, 'vault.json'), future, 'utf8');
    await expect(service.list()).rejects.toMatchObject({ code: 'vault-future-version' });
    await expect(service.save({ kind: 'link', scope: 'global', title: 'x', url: 'https://example.com' }))
      .rejects.toMatchObject({ code: 'vault-future-version' });
    expect(await fs.readFile(path.join(root, 'vault.json'), 'utf8')).toBe(future);
  });

  it('reveals decrypted secrets and fields only through an explicit reveal call', async () => {
    const saved = await service.save({
      kind: 'credential', scope: 'global', title: '账号', username: 'u',
      secret: 'plain-secret-value', fields: { tenant: 'acme-corp' },
    });
    expect(await service.revealSecret(saved.id)).toEqual({ secret: 'plain-secret-value', fields: { tenant: 'acme-corp' } });
    await expect(service.revealSecret('missing')).rejects.toMatchObject({ code: 'vault-not-found' });
  });

  it('unlinkProject migrates orphan project entries to global scope', async () => {
    const one = await service.save({ kind: 'link', scope: 'project', projectId: 'p1', title: 'A 环境', url: 'https://a.example.com' });
    const two = await service.save({ kind: 'credential', scope: 'project', projectId: 'p1', title: 'B 凭证', username: 'u', secret: 's2' });
    await service.save({ kind: 'link', scope: 'project', projectId: 'p2', title: '其他项目', url: 'https://c.example.com' });
    const globalEntry = await service.save({ kind: 'link', scope: 'global', title: '全局', url: 'https://g.example.com' });

    await service.unlinkProject('p1');
    const entries = await service.list();
    expect(entries).toHaveLength(4);
    const migratedOne = entries.find((item) => item.id === one.id);
    const migratedTwo = entries.find((item) => item.id === two.id);
    expect(migratedOne).toMatchObject({ scope: 'global' });
    expect(migratedOne && 'projectId' in migratedOne ? migratedOne.projectId : undefined).toBeUndefined();
    expect(migratedTwo).toMatchObject({ scope: 'global' });
    expect(entries.find((item) => item.id === globalEntry.id)).toMatchObject({ scope: 'global' });
    // p2 的条目不受影响
    expect(entries.find((item) => item.title === '其他项目')).toMatchObject({ scope: 'project', projectId: 'p2' });
  });

  it('updates an existing entry by id and deletes entries', async () => {
    const saved = await service.save({ kind: 'snippet', scope: 'global', title: '片段', content: 'const a = 1;', language: 'ts' });
    const updated = await service.save({ kind: 'snippet', id: saved.id, scope: 'global', title: '片段 v2', content: 'const a = 2;', language: 'ts' });
    expect(updated.id).toBe(saved.id);
    expect(updated.kind === 'snippet' && updated.content).toBe('const a = 2;');
    expect((await service.list())).toHaveLength(1);

    await service.delete(saved.id);
    await expect(service.delete(saved.id)).rejects.toMatchObject({ code: 'vault-not-found' });
    expect(await service.list()).toEqual([]);
  });
});

describe('VaultEntryInput type usage', () => {
  it('accepts the documented entry shapes', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fe-deployer-vault-types-'));
    try {
      const service = new VaultService({ filePath: path.join(root, 'vault.json'), secrets: new MemorySecretStorage() });
      const inputs: VaultEntryInput[] = [
        { kind: 'link', scope: 'global', title: '链接', url: 'https://example.com', group: '测试', envLabel: 'test' },
        { kind: 'command', scope: 'project', projectId: 'p', title: '命令', program: 'npm.cmd', args: ['run', 'dev'], cwdScope: 'project' },
        { kind: 'command', scope: 'global', title: '自定义目录命令', program: 'node.exe', args: [], cwdScope: 'custom', customCwd: 'D:/tmp' },
        { kind: 'snippet', scope: 'global', title: '片段', content: 'code' },
        { kind: 'credential', scope: 'global', title: '凭据', username: 'u', secret: 's' },
      ];
      for (const input of inputs) {
        await expect(service.save(input)).resolves.toBeTruthy();
      }
      expect(await service.list()).toHaveLength(5);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
