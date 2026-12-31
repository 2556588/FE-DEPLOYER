import { promises as fs } from 'node:fs';
import path from 'node:path';
import { UserFacingError } from '../../shared/errors';
import { BUNDLE_KIND, BUNDLE_VERSION, type BundleExportOptions, type BundleExportSummary, type BundleImportOptions, type BundleImportPreview, type BundleImportResult, type BundlePayload, type SanitizedCommandSpec, type SanitizedDeployConfig, type SanitizedEnvironment, type SanitizedHealthCheck, type SanitizedProjectRecord, type SanitizedServerInfo, type SanitizedVaultEntry } from '../../shared/bundle-types';
import type { StoredDeployConfig } from '../../shared/config-types';
import type { ProjectPreferredEditor, PublicProjectRecord } from '../../shared/project-types';
import type { PublicVaultEntry } from '../../shared/vault-types';
import { DEFAULT_CONFIG } from '../../shared/config-schema';
import type { ConfigRegistry } from './config-registry';
import type { ProjectRegistry } from './project-registry';
import type { VaultService } from './vault-service';

export interface BundleServiceOptions {
  projects: ProjectRegistry;
  vault: VaultService;
  configs: ConfigRegistry;
}

const STRIPPED_CATEGORIES = [
  '全部 SSH 凭据密文（顶层与各环境）',
  'install/build/devCommands 环境变量值（仅保留键名）',
  '项目本机路径 project.directory 与命令自定义目录 customCwd',
  '服务器主机指纹 hostFingerprint',
  'Vault 凭据密文与附加敏感字段',
];
const STRIPPED_WITHOUT_SERVER_INFO = [
  ...STRIPPED_CATEGORIES,
  '服务器地址/端口/账号/远端路径',
  '健康检查地址与产物下载地址、远端重启命令',
];

/**
 * 可分享脱敏导出/导入包：导出全部走字段白名单（禁止 clone+delete），
 * 导入统一再次走同一白名单重建（防御手改的 bundle 注入密文）。
 */
export class BundleService {
  constructor(private readonly deps: BundleServiceOptions) {}

  async previewExport(options: BundleExportOptions): Promise<{ payload: BundlePayload; summary: BundleExportSummary }> {
    const payload = await this.buildPayload(options);
    const summary: BundleExportSummary = {
      projects: payload.projects.length,
      deployConfigs: payload.deployConfigs.length,
      vaultEntries: payload.vaultEntries.length,
      strippedCategories: options.includeServerInfo === true ? [...STRIPPED_CATEGORIES] : [...STRIPPED_WITHOUT_SERVER_INFO],
    };
    return { payload, summary };
  }

  async exportBundle(filePath: string, options: BundleExportOptions): Promise<{ filePath: string; summary: BundleExportSummary }> {
    const { payload, summary } = await this.previewExport(options);
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    const temporaryPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    try {
      await fs.writeFile(temporaryPath, `${JSON.stringify(payload, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
      await fs.rename(temporaryPath, filePath);
    } finally {
      await fs.rm(temporaryPath, { force: true }).catch(() => undefined);
    }
    return { filePath, summary };
  }

  async previewImport(filePath: string): Promise<BundleImportPreview> {
    const payload = await this.readPayload(filePath);
    return {
      totals: {
        projects: payload.projects.length,
        deployConfigs: payload.deployConfigs.length,
        vaultEntries: payload.vaultEntries.length,
      },
      conflicts: {
        projects: await this.countConflicts(payload.projects.map((item) => item.id), () => this.deps.projects.list()),
        deployConfigs: await this.countConflicts(payload.deployConfigs.map((item) => item.id), () => this.deps.configs.list()),
        vaultEntries: await this.countConflicts(payload.vaultEntries.map((item) => item.id), () => this.deps.vault.list()),
      },
    };
  }

  async importBundle(filePath: string, options: BundleImportOptions): Promise<BundleImportResult> {
    const payload = await this.readPayload(filePath);
    const duplicate = options.conflictStrategy === 'duplicate';
    const result: BundleImportResult = {
      imported: { projects: 0, deployConfigs: 0, vaultEntries: 0 },
      skipped: { projects: 0, deployConfigs: 0, vaultEntries: 0 },
    };

    // 1) 发布配置（先导入，得到 id 重映射表）
    const configIdMap = new Map<string, string>();
    for (const sanitized of payload.deployConfigs) {
      const exists = await this.configExists(sanitized.id);
      if (exists && !duplicate) {
        result.skipped.deployConfigs += 1;
        continue;
      }
      const rebuilt = rebuildDeployConfig(sanitized, duplicate && exists ? undefined : sanitized.id);
      const imported = await this.deps.configs.importJson(JSON.stringify(rebuilt), duplicate && exists ? undefined : sanitized.id);
      configIdMap.set(sanitized.id, imported.id);
      result.imported.deployConfigs += 1;
    }

    // 2) 项目（deployConfigIds 按 1) 的映射重写）
    const projectIdMap = new Map<string, string>();
    for (const sanitized of payload.projects) {
      const exists = await this.projectExists(sanitized.id);
      if (exists && !duplicate) {
        result.skipped.projects += 1;
        continue;
      }
      const saved = await this.deps.projects.save({
        ...(duplicate && exists ? {} : { id: sanitized.id }),
        name: sanitized.name,
        tags: sanitized.tags,
        pinned: sanitized.pinned,
        preferredEditor: sanitized.preferredEditor as ProjectPreferredEditor,
        notes: sanitized.notes,
        directory: '',
        devCommands: sanitized.devCommands.map((preset) => ({
          ...(duplicate && exists ? {} : { id: preset.id }),
          label: preset.label,
          program: preset.program,
          args: preset.args,
          envKeys: preset.envKeys,
          expectedPort: preset.expectedPort,
          openUrl: preset.openUrl,
          source: preset.source,
          isDefault: preset.isDefault,
        })),
        deployConfigIds: sanitized.deployConfigIds.map((configId) => configIdMap.get(configId) ?? configId),
      });
      projectIdMap.set(sanitized.id, saved.id);
      result.imported.projects += 1;
    }

    // 3) Vault 条目（projectId 按映射重写；项目被跳过时保留原引用）
    for (const sanitized of payload.vaultEntries) {
      const exists = await this.vaultEntryExists(sanitized.id);
      if (exists && !duplicate) {
        result.skipped.vaultEntries += 1;
        continue;
      }
      const projectId = sanitized.projectId ? projectIdMap.get(sanitized.projectId) ?? sanitized.projectId : undefined;
      await this.deps.vault.save({
        ...(duplicate && exists ? {} : { id: sanitized.id }),
        kind: sanitized.kind,
        scope: sanitized.scope,
        projectId,
        group: sanitized.group,
        title: sanitized.title,
        notes: sanitized.notes,
        pinned: sanitized.pinned,
        tags: sanitized.tags,
        ...(sanitized.kind === 'link' ? { url: sanitized.url, envLabel: sanitized.envLabel } : {}),
        ...(sanitized.kind === 'credential' ? { username: sanitized.username, url: sanitized.url, envLabel: sanitized.envLabel } : {}),
        ...(sanitized.kind === 'command' ? { program: sanitized.program, args: sanitized.args, cwdScope: sanitized.cwdScope } : {}),
        ...(sanitized.kind === 'snippet' ? { language: sanitized.language, content: sanitized.content } : {}),
      });
      result.imported.vaultEntries += 1;
    }
    return result;
  }

  private async buildPayload(options: BundleExportOptions): Promise<BundlePayload> {
    const includeServerInfo = options.includeServerInfo === true;
    const allProjects = await this.deps.projects.list();
    const selectedProjects = options.scope === 'projects'
      ? allProjects.filter((item) => (options.projectIds ?? []).includes(item.id))
      : allProjects;
    const projectIds = new Set(selectedProjects.map((item) => item.id));

    const configIds = new Set<string>();
    for (const project of selectedProjects) {
      for (const configId of project.deployConfigIds) configIds.add(configId);
    }
    const deployConfigs: SanitizedDeployConfig[] = [];
    for (const configId of configIds) {
      const config = await this.loadConfig(configId);
      if (config) deployConfigs.push(this.sanitizeDeployConfig(config, includeServerInfo));
    }

    const allEntries = await this.deps.vault.list();
    const vaultEntries = allEntries
      .filter((entry) => entry.scope === 'global' && options.scope === 'all'
        || entry.scope === 'project' && entry.projectId !== undefined && projectIds.has(entry.projectId))
      .map((entry) => this.sanitizeVaultEntry(entry));

    return {
      kind: BUNDLE_KIND,
      version: BUNDLE_VERSION,
      exportedAt: new Date().toISOString(),
      projects: selectedProjects.map((project) => this.sanitizeProject(project)),
      deployConfigs: deployConfigs.sort((a, b) => a.id.localeCompare(b.id)),
      vaultEntries,
    };
  }

  /** 白名单序列化：只构造允许的字段，绝不 clone 后删除。 */
  private sanitizeProject(project: PublicProjectRecord): SanitizedProjectRecord {
    return {
      id: project.id,
      name: project.name,
      tags: [...project.tags],
      pinned: project.pinned,
      preferredEditor: project.preferredEditor,
      notes: project.notes,
      createdAt: project.createdAt,
      updatedAt: project.updatedAt,
      devCommands: project.devCommands.map((preset) => ({
        id: preset.id,
        label: preset.label,
        program: preset.program,
        args: [...preset.args],
        envKeys: [...preset.envKeys],
        expectedPort: preset.expectedPort,
        openUrl: preset.openUrl,
        source: preset.source,
        isDefault: preset.isDefault,
      })),
      deployConfigIds: [...project.deployConfigIds],
    };
  }

  private sanitizeDeployConfig(config: StoredDeployConfig, includeServerInfo: boolean): SanitizedDeployConfig {
    return {
      id: config.id,
      schemaVersion: config.schemaVersion,
      displayName: config.displayName,
      description: config.description,
      source: {
        remote: config.source.remote,
        refType: config.source.refType,
        defaultRef: config.source.defaultRef,
        checkoutMode: config.source.checkoutMode,
        fetchBeforeBuild: config.source.fetchBeforeBuild,
        updateStrategy: config.source.updateStrategy,
        dirtyWorkspacePolicy: config.source.dirtyWorkspacePolicy,
        autoStash: config.source.autoStash,
        restoreOriginalBranch: config.source.restoreOriginalBranch,
        restoreDependencies: config.source.restoreDependencies,
        artifactPolicy: config.source.artifactPolicy,
        dependencyInstallPolicy: config.source.dependencyInstallPolicy,
        allowTemporaryChange: config.source.allowTemporaryChange,
        includeUncommittedChanges: config.source.includeUncommittedChanges,
        submodules: config.source.submodules,
        allowedRefs: config.source.allowedRefs ? [...config.source.allowedRefs] : undefined,
      },
      project: {
        type: config.project.type,
        nextOutputMode: config.project.nextOutputMode,
        packageManager: config.project.packageManager,
        installDependencies: config.project.installDependencies,
        install: sanitizeCommandSpec(config.project.install),
        build: sanitizeCommandSpec(config.project.build),
        artifactDirectory: config.project.artifactDirectory,
        requiredFiles: [...config.project.requiredFiles],
        excludeFiles: config.project.excludeFiles ? [...config.project.excludeFiles] : undefined,
        nodeVersion: config.project.nodeVersion,
      },
      server: includeServerInfo ? sanitizeServerInfo(config.server) : undefined,
      deployment: {
        strategy: config.deployment.strategy,
        archiveFormat: 'tar.gz',
        keepReleases: config.deployment.keepReleases,
        maxArtifactBytes: config.deployment.maxArtifactBytes,
        requireDeployConfirm: config.deployment.requireDeployConfirm,
        healthCheck: sanitizeHealthCheck(config.deployment.healthCheck, includeServerInfo),
        remoteRestartCommand: includeServerInfo ? config.deployment.remoteRestartCommand : undefined,
      },
      branchMonitor: {
        enabled: config.branchMonitor.enabled,
        intervalMinutes: config.branchMonitor.intervalMinutes,
        autoDeploy: config.branchMonitor.autoDeploy,
        environmentIds: config.branchMonitor.environmentIds ? [...config.branchMonitor.environmentIds] : undefined,
        publishWindow: config.branchMonitor.publishWindow ? { ...config.branchMonitor.publishWindow } : undefined,
        subjectPrefixes: config.branchMonitor.subjectPrefixes ? [...config.branchMonitor.subjectPrefixes] : undefined,
      },
      environments: config.environments?.map((environment) => this.sanitizeEnvironment(environment, includeServerInfo)),
    };
  }

  private sanitizeEnvironment(environment: NonNullable<StoredDeployConfig['environments']>[number], includeServerInfo: boolean): SanitizedEnvironment {
    return {
      id: environment.id,
      name: environment.name,
      server: includeServerInfo ? sanitizeServerInfo(environment.server) : undefined,
      sourceOverrides: environment.sourceOverrides ? {
        refType: environment.sourceOverrides.refType,
        defaultRef: environment.sourceOverrides.defaultRef,
        allowedRefs: environment.sourceOverrides.allowedRefs ? [...environment.sourceOverrides.allowedRefs] : undefined,
      } as NonNullable<StoredDeployConfig['environments']>[number]['sourceOverrides'] : undefined,
      deploymentOverrides: environment.deploymentOverrides ? {
        healthCheck: environment.deploymentOverrides.healthCheck
          ? sanitizeHealthCheck(environment.deploymentOverrides.healthCheck, includeServerInfo)
          : undefined,
        remoteRestartCommand: includeServerInfo ? environment.deploymentOverrides.remoteRestartCommand : undefined,
        requireDeployConfirm: environment.deploymentOverrides.requireDeployConfirm,
        keepReleases: environment.deploymentOverrides.keepReleases,
      } : undefined,
    };
  }

  private sanitizeVaultEntry(entry: PublicVaultEntry): SanitizedVaultEntry {
    const base = {
      id: entry.id,
      scope: entry.scope,
      projectId: entry.projectId,
      group: entry.group,
      title: entry.title,
      notes: entry.notes,
      pinned: entry.pinned,
      tags: entry.tags ? [...entry.tags] : undefined,
      updatedAt: entry.updatedAt,
    };
    switch (entry.kind) {
      case 'link':
        return { ...base, kind: 'link', url: entry.url, envLabel: entry.envLabel };
      case 'credential':
        // 密文与附加字段值绝不进入导出包；接收方按待补全重新录入。
        return { ...base, kind: 'credential', username: entry.username, url: entry.url, envLabel: entry.envLabel };
      case 'command':
        // customCwd 属个人路径，一律剥离；导入副本按待补全处理。
        return { ...base, kind: 'command', program: entry.program, args: [...entry.args], cwdScope: entry.cwdScope };
      case 'snippet':
        return { ...base, kind: 'snippet', language: entry.language, content: entry.content };
    }
  }

  private async loadConfig(id: string): Promise<StoredDeployConfig | undefined> {
    try {
      return await this.deps.configs.load(id);
    } catch {
      return undefined;
    }
  }

  private async readPayload(filePath: string): Promise<BundlePayload> {
    let raw: string;
    try {
      raw = await fs.readFile(filePath, 'utf8');
    } catch (error) {
      throw new UserFacingError('bundle-invalid', `无法读取导出包：${filePath}；${error instanceof Error ? error.message : String(error)}`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new UserFacingError('bundle-invalid', '导出包不是有效 JSON');
    }
    if (typeof parsed !== 'object' || parsed === null) {
      throw new UserFacingError('bundle-invalid', '导出包根节点必须是 JSON 对象');
    }
    const payload = parsed as Partial<BundlePayload>;
    if (payload.kind !== BUNDLE_KIND || payload.version !== BUNDLE_VERSION
      || !Array.isArray(payload.projects) || !Array.isArray(payload.deployConfigs) || !Array.isArray(payload.vaultEntries)) {
      throw new UserFacingError('bundle-invalid', '导出包格式不受支持（缺少 kind/version 或基础集合）');
    }
    return payload as BundlePayload;
  }

  private async countConflicts(ids: string[], listExisting: () => Promise<Array<{ id: string }>>): Promise<number> {
    const existing = new Set((await listExisting()).map((item) => item.id));
    return ids.filter((id) => existing.has(id)).length;
  }

  private async configExists(id: string): Promise<boolean> {
    return (await this.deps.configs.list()).some((item) => item.id === id);
  }

  private async projectExists(id: string): Promise<boolean> {
    return (await this.deps.projects.list()).some((item) => item.id === id);
  }

  private async vaultEntryExists(id: string): Promise<boolean> {
    return (await this.deps.vault.list()).some((item) => item.id === id);
  }
}

function sanitizeCommandSpec(spec: { program: string; args: string[]; cwd?: string; env?: Record<string, string> }): SanitizedCommandSpec {
  return {
    program: spec.program,
    args: [...spec.args],
    cwd: spec.cwd,
    envKeys: Object.keys(spec.env ?? {}),
  };
}

function sanitizeServerInfo(server: StoredDeployConfig['server']): SanitizedServerInfo {
  return {
    host: server.host,
    port: server.port,
    username: server.username,
    remotePath: server.remotePath,
    authType: server.authentication.type,
    savePassword: server.authentication.savePassword,
    passphraseRef: server.authentication.type === 'privateKey' ? server.authentication.passphraseRef : undefined,
    downloadUrl: server.downloadUrl,
  };
}

function sanitizeHealthCheck(healthCheck: StoredDeployConfig['deployment']['healthCheck'], includeServerInfo: boolean): SanitizedHealthCheck {
  return {
    enabled: healthCheck.enabled,
    timeoutMs: healthCheck.timeoutMs,
    expectedStatus: healthCheck.expectedStatus,
    keywords: healthCheck.keywords ? [...healthCheck.keywords] : undefined,
    pattern: healthCheck.pattern,
    url: includeServerInfo ? healthCheck.url : undefined,
    urls: includeServerInfo && healthCheck.urls ? [...healthCheck.urls] : undefined,
  };
}

/** 从脱敏包重建可保存的 StoredDeployConfig：缺省服务器信息以空值补全（待补全状态）。 */
function rebuildDeployConfig(sanitized: SanitizedDeployConfig, requestedId?: string): StoredDeployConfig {
  const emptyServer = {
    host: '',
    port: 22,
    username: '',
    authentication: { type: 'password' as const, savePassword: false },
    remotePath: '',
  };
  const server = sanitized.server
    ? {
      host: sanitized.server.host,
      port: sanitized.server.port,
      username: sanitized.server.username,
      authentication: {
        type: sanitized.server.authType,
        savePassword: sanitized.server.savePassword,
        ...(sanitized.server.authType === 'privateKey' && sanitized.server.passphraseRef ? { passphraseRef: sanitized.server.passphraseRef } : {}),
      },
      remotePath: sanitized.server.remotePath,
      downloadUrl: sanitized.server.downloadUrl,
    }
    : emptyServer;
  const healthCheck = (override: SanitizedHealthCheck | undefined) => ({
    enabled: override?.enabled ?? sanitized.deployment.healthCheck.enabled,
    url: override?.url ?? sanitized.deployment.healthCheck.url,
    timeoutMs: override?.timeoutMs ?? sanitized.deployment.healthCheck.timeoutMs,
    expectedStatus: override?.expectedStatus ?? sanitized.deployment.healthCheck.expectedStatus,
    keywords: override?.keywords ?? sanitized.deployment.healthCheck.keywords,
    pattern: override?.pattern ?? sanitized.deployment.healthCheck.pattern,
    urls: override?.urls ?? sanitized.deployment.healthCheck.urls,
  });
  const commandSpec = (spec: SanitizedCommandSpec) => ({
    program: spec.program,
    args: [...spec.args],
    ...(spec.cwd ? { cwd: spec.cwd } : {}),
    env: Object.fromEntries(spec.envKeys.map((key) => [key, ''])),
  });
  return {
    $schema: DEFAULT_CONFIG.$schema,
    id: requestedId ?? sanitized.id,
    displayName: sanitized.displayName,
    description: sanitized.description,
    schemaVersion: 2,
    source: { ...sanitized.source },
    project: {
      type: sanitized.project.type as StoredDeployConfig['project']['type'],
      nextOutputMode: sanitized.project.nextOutputMode as StoredDeployConfig['project']['nextOutputMode'],
      directory: '',
      packageManager: sanitized.project.packageManager as StoredDeployConfig['project']['packageManager'],
      installDependencies: sanitized.project.installDependencies,
      install: commandSpec(sanitized.project.install),
      build: commandSpec(sanitized.project.build),
      artifactDirectory: sanitized.project.artifactDirectory,
      requiredFiles: [...sanitized.project.requiredFiles],
      excludeFiles: sanitized.project.excludeFiles ? [...sanitized.project.excludeFiles] : undefined,
      nodeVersion: sanitized.project.nodeVersion,
    },
    server,
    deployment: {
      strategy: sanitized.deployment.strategy,
      archiveFormat: 'tar.gz',
      keepReleases: sanitized.deployment.keepReleases,
      maxArtifactBytes: sanitized.deployment.maxArtifactBytes,
      requireDeployConfirm: sanitized.deployment.requireDeployConfirm,
      healthCheck: healthCheck(undefined),
      remoteRestartCommand: sanitized.deployment.remoteRestartCommand,
    },
    branchMonitor: { ...sanitized.branchMonitor },
    environments: sanitized.environments?.map((environment) => ({
      id: environment.id,
      name: environment.name,
      server: environment.server
        ? {
          host: environment.server.host,
          port: environment.server.port,
          username: environment.server.username,
          authentication: {
            type: environment.server.authType,
            savePassword: environment.server.savePassword,
            ...(environment.server.authType === 'privateKey' && environment.server.passphraseRef ? { passphraseRef: environment.server.passphraseRef } : {}),
          },
          remotePath: environment.server.remotePath,
          downloadUrl: environment.server.downloadUrl,
        }
        : { ...emptyServer },
      sourceOverrides: environment.sourceOverrides,
      deploymentOverrides: environment.deploymentOverrides ? {
        healthCheck: environment.deploymentOverrides.healthCheck ? healthCheck(environment.deploymentOverrides.healthCheck) : undefined,
        remoteRestartCommand: environment.deploymentOverrides.remoteRestartCommand,
        requireDeployConfirm: environment.deploymentOverrides.requireDeployConfirm,
        keepReleases: environment.deploymentOverrides.keepReleases,
      } : undefined,
    })) as StoredDeployConfig['environments'],
  };
}

