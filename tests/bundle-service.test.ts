import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_CONFIG } from '../src/shared/config-schema';
import type { StoredDeployConfig } from '../src/shared/config-types';
import { ConfigRegistry } from '../src/main/services/config-registry';
import { ProjectRegistry } from '../src/main/services/project-registry';
import { VaultService } from '../src/main/services/vault-service';
import { BundleService } from '../src/main/services/bundle-service';
import { MemorySecretStorage } from '../src/main/services/secret-storage';
import type { BundlePayload } from '../src/shared/bundle-types';

describe('BundleService', () => {
  let root: string;
  let configs: ConfigRegistry;
  let projects: ProjectRegistry;
  let vault: VaultService;
  let bundle: BundleService;
  let bundleFile: string;
  let alphaProjectId: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'fe-deployer-bundle-'));
    configs = new ConfigRegistry({ directory: path.join(root, 'configs') });
    projects = new ProjectRegistry({ filePath: path.join(root, 'projects.json'), secrets: new MemorySecretStorage() });
    vault = new VaultService({ filePath: path.join(root, 'vault.json'), secrets: new MemorySecretStorage() });
    bundle = new BundleService({ projects, vault, configs });
    bundleFile = path.join(root, 'share', 'workbench-bundle.json');

    // 配置 alpha：覆盖全部敏感字段
    const alpha = structuredClone(DEFAULT_CONFIG) as StoredDeployConfig;
    alpha.id = 'alpha';
    alpha.displayName = 'Alpha 站点';
    alpha.project.directory = 'D:\\code\\alpha-web-unique-dir';
    alpha.project.install = { ...alpha.project.install, env: { NPM_TOKEN: 'npm-token-unique-value' } };
    alpha.project.build = { ...alpha.project.build, env: { BUILD_FLAG: 'build-flag-unique-value' } };
    alpha.server = {
      host: '10.1.1.1',
      port: 22,
      username: 'alpha-deploy-user',
      authentication: { type: 'password', savePassword: true, encryptedPassword: 'ENC-PASSWORD-UNIQUE' },
      remotePath: '/srv/alpha-unique',
      hostFingerprint: 'FP:AA-UNIQUE',
      downloadUrl: 'https://dl.example.com/alpha-unique',
    };
    alpha.deployment = {
      ...alpha.deployment,
      healthCheck: { enabled: true, url: 'https://alpha.example.com/health-unique', timeoutMs: 15000, expectedStatus: 200, keywords: ['ok'], pattern: 'ok', urls: ['https://alpha.example.com/health2-unique'] },
      remoteRestartCommand: 'pm2 restart alpha-unique',
    };
    alpha.environments = [{
      id: 'env-b',
      name: 'B 环境',
      server: {
        host: '10.1.1.2',
        port: 22,
        username: 'beta-deploy-user',
        authentication: { type: 'privateKey', savePassword: true, encryptedPrivateKey: 'ENC-KEY-UNIQUE', passphraseRef: 'main' },
        remotePath: '/srv/alpha-b-unique',
        hostFingerprint: 'FP:BB-UNIQUE',
        downloadUrl: 'https://dl.example.com/b-unique',
      },
      sourceOverrides: { defaultRef: 'develop' },
      deploymentOverrides: {
        healthCheck: { enabled: true, url: 'https://b.example.com/h-unique', timeoutMs: 15000, expectedStatus: 200 },
        remoteRestartCommand: 'pm2 restart b-unique',
      },
    }];
    await configs.save(alpha);

    const beta = structuredClone(DEFAULT_CONFIG) as StoredDeployConfig;
    beta.id = 'beta';
    beta.displayName = 'Beta 站点';
    beta.project.directory = 'D:\\code\\beta-unique-dir';
    beta.server = { ...beta.server, host: '10.2.2.2', username: 'beta-only-user', remotePath: '/srv/beta-unique' };
    await configs.save(beta);

    // 注册中心为项目生成带随机后缀的 id，后续 vault 关联与 scope 过滤都使用真实 id
    const alphaProject = await projects.save({
      name: 'alpha-project',
      directory: 'D:\\code\\alpha-web-unique-dir',
      deployConfigIds: ['alpha'],
      devCommands: [{ id: 'dev1', label: 'dev', program: 'npm.cmd', args: ['run', 'dev'], source: 'script', envKeys: ['DEV_TOKEN'] }],
    });
    alphaProjectId = alphaProject.id;
    await vault.save({ kind: 'link', scope: 'project', projectId: alphaProjectId, title: 'Alpha 测试环境', url: 'https://alpha-test.example.com', envLabel: 'test' });
    // 凭据 username 按 spec 保留（非剥离清单）；此处用与服务器账号不同的名字以便断言互不干扰
    await vault.save({ kind: 'credential', scope: 'project', projectId: alphaProjectId, title: 'Alpha 凭证', username: 'qa-tester-account', secret: 'vault-secret-unique', fields: { tenant: 'tenant-unique' } });
    await vault.save({ kind: 'command', scope: 'global', title: '清理脚本', program: 'node.exe', args: ['clean.js'], cwdScope: 'custom', customCwd: 'D:/custom-cwd-unique' });
    await vault.save({ kind: 'link', scope: 'global', title: '全局文档', url: 'https://docs.example.com' });
    await projects.save({ name: 'other-project', directory: 'D:\\code\\other-unique-dir', deployConfigIds: ['beta'] });
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it('strips every pinned sensitive field with a strict allowlist when includeServerInfo is false', async () => {
    const { payload } = await bundle.previewExport({ scope: 'all', includeServerInfo: false });
    const json = JSON.stringify(payload);
    for (const secret of [
      'ENC-PASSWORD-UNIQUE', 'ENC-KEY-UNIQUE', 'npm-token-unique-value', 'build-flag-unique-value',
      'vault-secret-unique', 'tenant-unique',
    ]) {
      expect(json).not.toContain(secret);
    }
    for (const serverInfo of ['10.1.1.1', '10.1.1.2', 'alpha-deploy-user', 'beta-deploy-user', 'beta-only-user', '/srv/', 'FP:AA-UNIQUE', 'FP:BB-UNIQUE']) {
      expect(json).not.toContain(serverInfo);
    }
    for (const endpoint of ['alpha.example.com', 'b.example.com', 'dl.example.com', 'pm2']) {
      expect(json).not.toContain(endpoint);
    }
    for (const personal of ['alpha-web-unique-dir', 'beta-unique-dir', 'other-unique-dir', 'custom-cwd-unique']) {
      expect(json).not.toContain(personal);
    }
    expect(json).not.toContain('"directory"');
    expect(json).not.toContain('encryptedSecret');
    expect(json).not.toContain('encryptedFields');
    expect(json).not.toContain('hostFingerprint');
    expect(json).not.toContain('"env":');

    // 键名保留：env keys / 凭据字段键名 / devCommands envKeys
    expect(json).toContain('NPM_TOKEN');
    expect(json).toContain('BUILD_FLAG');
    // 非敏感结构保留
    expect(json).toContain('Alpha 站点');
    expect(json).toContain('"ok"');
    expect(json).toContain('docs.example.com');
  });

  it('keeps non-sensitive server info with includeServerInfo while still stripping secrets and personal paths', async () => {
    const { payload } = await bundle.previewExport({ scope: 'all', includeServerInfo: true });
    const json = JSON.stringify(payload);
    expect(json).toContain('10.1.1.1');
    expect(json).toContain('10.1.1.2');
    expect(json).toContain('alpha-deploy-user');
    expect(json).toContain('/srv/alpha-unique');
    expect(json).toContain('alpha.example.com/health-unique');
    expect(json).toContain('dl.example.com/alpha-unique');
    expect(json).toContain('pm2 restart alpha-unique');

    for (const secret of ['ENC-PASSWORD-UNIQUE', 'ENC-KEY-UNIQUE', 'npm-token-unique-value', 'build-flag-unique-value', 'vault-secret-unique', 'tenant-unique', 'FP:AA-UNIQUE', 'FP:BB-UNIQUE']) {
      expect(json).not.toContain(secret);
    }
    expect(json).not.toContain('"directory"');
    expect(json).not.toContain('custom-cwd-unique');
  });

  it('exports only the selected projects with their linked configs and vault entries', async () => {
    const { payload } = await bundle.previewExport({ scope: 'projects', projectIds: [alphaProjectId], includeServerInfo: true });
    expect(payload.projects.map((item) => item.name)).toEqual(['alpha-project']);
    expect(payload.deployConfigs.map((item) => item.id)).toEqual(['alpha']);
    const scopedTitles = payload.vaultEntries.map((item) => item.title);
    expect(scopedTitles).toContain('Alpha 测试环境');
    expect(scopedTitles).toContain('Alpha 凭证');
    expect(scopedTitles).not.toContain('清理脚本');
    expect(scopedTitles).not.toContain('全局文档');
  });

  it('writes an export file and reads it back through previewImport without mutating state', async () => {
    await bundle.exportBundle(bundleFile, { scope: 'all', includeServerInfo: false });
    const raw = await fs.readFile(bundleFile, 'utf8');
    expect(raw).not.toContain('ENC-PASSWORD-UNIQUE');

    const preview = await bundle.previewImport(bundleFile);
    expect(preview.totals).toEqual({ projects: 2, deployConfigs: 2, vaultEntries: 4 });
    expect(preview.conflicts).toEqual({ projects: 2, deployConfigs: 2, vaultEntries: 4 });
    // 预览不改数据
    expect(await configs.list()).toHaveLength(2);
    expect(await projects.list()).toHaveLength(2);
  });

  it('imports with duplicate strategy remapping ids and leaving gaps as pending', async () => {
    await bundle.exportBundle(bundleFile, { scope: 'all', includeServerInfo: false });
    const result = await bundle.importBundle(bundleFile, { conflictStrategy: 'duplicate' });
    expect(result.imported).toEqual({ projects: 2, deployConfigs: 2, vaultEntries: 4 });
    expect(result.skipped).toEqual({ projects: 0, deployConfigs: 0, vaultEntries: 0 });

    // 原数据原封不动
    const originalAlpha = await configs.load('alpha');
    expect(originalAlpha.server.authentication).toMatchObject({ encryptedPassword: 'ENC-PASSWORD-UNIQUE' });

    // 导入副本：新 id、缺项待补全、不含密钥
    const summaries = await configs.list();
    expect(summaries).toHaveLength(4);
    const imported = summaries.filter((item) => item.id !== 'alpha' && item.id !== 'beta');
    for (const item of imported) {
      expect(item.incompleteFields).toContain('project.directory');
      expect(item.incompleteFields).toContain('server.host');
      expect(item.pendingCredential).toBe(true);
    }
    const importedAlpha = imported.find((item) => item.displayName === 'Alpha 站点')!;
    const loaded = await configs.load(importedAlpha.id);
    expect(loaded.project.directory).toBe('');
    expect(loaded.project.install.env).toEqual({ NPM_TOKEN: '' });
    expect(loaded.project.build.env).toEqual({ BUILD_FLAG: '' });
    expect(loaded.server.host).toBe('');
    // 导入副本的认证信息重置为安全默认（接收方重新录入并选择是否记住密码）
    expect(loaded.server.authentication).toMatchObject({ type: 'password', savePassword: false });
    expect(JSON.stringify(loaded)).not.toContain('ENC-PASSWORD-UNIQUE');
    expect(loaded.environments?.[0]).toMatchObject({ id: 'env-b', sourceOverrides: { defaultRef: 'develop' } });
    expect(loaded.environments?.[0]?.server.host).toBe('');

    // 项目副本：待绑定目录、devCommand envKeys 保留、deployConfigIds 重映射到新配置 id
    const projectRecords = await projects.list();
    expect(projectRecords).toHaveLength(4);
    const importedProject = projectRecords.find((item) => item.name === 'alpha-project' && item.pendingDirectory)!;
    expect(importedProject.deployConfigIds).toEqual([importedAlpha.id]);
    expect(importedProject.devCommands[0]?.envKeys).toEqual(['DEV_TOKEN']);

    // Vault 副本：项目级条目重映射到新项目 id；导入副本凭证为待补全（无密文），原凭证密文不受影响
    const entries = await vault.list();
    expect(entries).toHaveLength(8);
    const migratedLink = entries.find((item) => item.title === 'Alpha 测试环境' && item.scope === 'project' && 'projectId' in item && item.projectId === importedProject.id);
    expect(migratedLink).toBeTruthy();
    const importedCredential = entries.find((item) => item.title === 'Alpha 凭证' && item.scope === 'project' && 'projectId' in item && item.projectId === importedProject.id)!;
    expect(importedCredential.kind === 'credential' && importedCredential.hasSecret).toBe(false);
    const originalCredential = entries.find((item) => item.title === 'Alpha 凭证' && item.scope === 'project' && 'projectId' in item && item.projectId !== importedProject.id)!;
    expect(originalCredential.kind === 'credential' && originalCredential.hasSecret).toBe(true);
  });

  it('imports into fresh registries keeping original ids with skip strategy', async () => {
    await bundle.exportBundle(bundleFile, { scope: 'all', includeServerInfo: false });
    const freshConfigs = new ConfigRegistry({ directory: path.join(root, 'fresh-configs') });
    const freshProjects = new ProjectRegistry({ filePath: path.join(root, 'fresh-projects.json'), secrets: new MemorySecretStorage() });
    const freshVault = new VaultService({ filePath: path.join(root, 'fresh-vault.json'), secrets: new MemorySecretStorage() });
    const freshBundle = new BundleService({ projects: freshProjects, vault: freshVault, configs: freshConfigs });

    const result = await freshBundle.importBundle(bundleFile, { conflictStrategy: 'skip' });
    expect(result.imported).toEqual({ projects: 2, deployConfigs: 2, vaultEntries: 4 });
    expect((await freshConfigs.list()).map((item) => item.id).sort()).toEqual(['alpha', 'beta']);
    expect((await freshProjects.list()).map((item) => item.deployConfigIds).sort()).toEqual([['alpha'], ['beta']]);
    const links = (await freshVault.list()).filter((item) => item.kind === 'link');
    expect(links).toHaveLength(2);
    // 二次导入：全部冲突按 skip 跳过，绝不覆盖
    const second = await freshBundle.importBundle(bundleFile, { conflictStrategy: 'skip' });
    expect(second.imported).toEqual({ projects: 0, deployConfigs: 0, vaultEntries: 0 });
    expect(second.skipped).toEqual({ projects: 2, deployConfigs: 2, vaultEntries: 4 });
  });

  it('rejects a bundle file that is not a valid payload', async () => {
    await fs.mkdir(path.dirname(bundleFile), { recursive: true });
    await fs.writeFile(bundleFile, '{ not a bundle', 'utf8');
    await expect(bundle.previewImport(bundleFile)).rejects.toMatchObject({ code: 'bundle-invalid' });
    const wrongShape = JSON.stringify({ kind: 'something-else', version: 1 });
    await fs.writeFile(bundleFile, wrongShape, 'utf8');
    await expect(bundle.previewImport(bundleFile)).rejects.toMatchObject({ code: 'bundle-invalid' });
  });

  it('preserves payload type integrity through a full round trip', async () => {
    const { payload } = await bundle.previewExport({ scope: 'all', includeServerInfo: true });
    const typed: BundlePayload = payload;
    expect(typed.kind).toBe('fe-deployer-workbench-bundle');
    expect(typed.version).toBe(1);
    expect(typed.projects.every((item) => item.deployConfigIds !== undefined)).toBe(true);
  });
});
