import { promises as fs } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  cloneConfig,
  CURRENT_CONFIG_SCHEMA_VERSION,
  DEFAULT_CONFIG,
  parseDeployConfig,
  safeParseDeployConfig,
} from '../../shared/config-schema';
import { normalizeAndValidateBranchMonitor, validateEnvironmentDefinitions } from '../../shared/deploy-environments';
import { UserFacingError } from '../../shared/errors';
import type {
  ConfigSummary,
  PublicDeployConfig,
  StoredDeployConfig,
} from '../../shared/config-types';

export interface ConfigRegistryOptions {
  directory: string;
}

const LEGACY_PROVIDER_WARNING = 'source.provider 已废弃并被忽略；所有来源统一使用本地 Git 仓库和 source.remote';

export class ConfigRegistry {
  private readonly directory: string;

  constructor(options: ConfigRegistryOptions) {
    this.directory = path.resolve(options.directory);
  }

  getDirectory(): string {
    return this.directory;
  }

  async ensureDirectory(): Promise<void> {
    await fs.mkdir(this.directory, { recursive: true });
  }

  async list(): Promise<ConfigSummary[]> {
    await this.ensureDirectory();
    const entries = await fs.readdir(this.directory, { withFileTypes: true });
    const result: ConfigSummary[] = [];
    for (const entry of entries.filter((item) => item.isFile() && item.name.endsWith('.fe-deploy.json'))) {
      const filePath = path.join(this.directory, entry.name);
      try {
        const warnings = await this.readMigrationWarnings(filePath);
        const config = await this.load(filePath);
        result.push(this.toSummary(config, filePath, true, [], warnings));
      } catch (error) {
        const parsed = await this.readValidation(filePath);
        result.push({
          id: path.basename(entry.name, '.fe-deploy.json'),
          displayName: entry.name,
          filePath,
          projectDirectory: '',
          defaultRef: '',
          host: '',
          remotePath: '',
          valid: false,
          validationErrors: parsed.length
            ? parsed
            : [error instanceof Error ? error.message : String(error)],
          warnings: await this.readMigrationWarnings(filePath),
        });
      }
    }
    return result.sort((a, b) => a.displayName.localeCompare(b.displayName, 'zh-CN'));
  }

  async load(idOrFilePath: string): Promise<StoredDeployConfig> {
    const filePath = this.resolveConfigPath(idOrFilePath);
    const raw = await fs.readFile(filePath, 'utf8');
    const input = parseJsonObject(raw, filePath);
    const version = readSchemaVersion(input);
    if (version > CURRENT_CONFIG_SCHEMA_VERSION) {
      throw new UserFacingError(
        'config-future-version',
        `配置文件版本 ${version} 高于当前支持的版本 ${CURRENT_CONFIG_SCHEMA_VERSION}，已按只读方式拒绝加载；请升级 FE Deployer 后再试`,
        { filePath, schemaVersion: version },
      );
    }
    if (version < CURRENT_CONFIG_SCHEMA_VERSION) {
      return this.migrateV1ToV2(filePath, input);
    }
    return parseDeployConfig(input);
  }

  async save(config: StoredDeployConfig): Promise<StoredDeployConfig> {
    if (config.schemaVersion > CURRENT_CONFIG_SCHEMA_VERSION) {
      throw new UserFacingError('config-future-version', `配置文件版本 ${config.schemaVersion} 高于当前支持的版本 ${CURRENT_CONFIG_SCHEMA_VERSION}，拒绝覆盖`, {
        schemaVersion: config.schemaVersion,
      });
    }
    const validated = parseDeployConfig({ ...config, schemaVersion: CURRENT_CONFIG_SCHEMA_VERSION });
    validateEnvironmentDefinitions(validated);
    normalizeAndValidateBranchMonitor(validated);
    await this.ensureDirectory();
    const filePath = this.resolveConfigPath(validated.id);
    await this.assertExistingVersionWritable(filePath);
    const temporaryPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    const content = `${JSON.stringify(validated, null, 2)}\n`;
    await fs.writeFile(temporaryPath, content, { encoding: 'utf8', mode: 0o600 });
    await fs.rename(temporaryPath, filePath);
    return cloneConfig(validated);
  }

  async create(displayName = DEFAULT_CONFIG.displayName): Promise<StoredDeployConfig> {
    const id = this.createUniqueId(displayName);
    return this.save({ ...cloneConfig(DEFAULT_CONFIG), id, displayName });
  }

  async duplicate(sourceId: string, displayName?: string): Promise<StoredDeployConfig> {
    const source = await this.load(sourceId);
    const copy = cloneConfig(source);
    copy.id = this.createUniqueId(displayName || `${source.displayName}-副本`);
    copy.displayName = displayName || `${source.displayName}（副本）`;
    return this.save(copy);
  }

  /**
   * 覆盖损坏/无法解析的配置前，把原文件原样复制为 .corrupt-<时间戳>.bak。
   * 原文件不存在时返回 undefined（正常首次保存无需备份）。
   */
  async backupCorruptFile(idOrFilePath: string): Promise<string | undefined> {
    const filePath = this.resolveConfigPath(idOrFilePath);
    try {
      await fs.access(filePath);
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && (error as { code?: string }).code === 'ENOENT') return undefined;
      throw error;
    }
    const backupPath = `${filePath}.corrupt-${Date.now()}.bak`;
    await fs.copyFile(filePath, backupPath, fs.constants.COPYFILE_EXCL);
    return backupPath;
  }

  async delete(id: string): Promise<void> {
    // 工作台允许 0 配置状态（空态引导新建/导入），不再强制保留最后一个配置。
    await fs.unlink(this.resolveConfigPath(id));
  }

  async importFile(sourceFilePath: string, requestedId?: string): Promise<StoredDeployConfig> {
    const raw = await fs.readFile(sourceFilePath, 'utf8');
    return this.importJson(raw, requestedId, sourceFilePath);
  }

  /**
   * 从粘贴的 JSON 文本导入配置为新文件：校验 JSON 与 schema 后分配新 id 落盘，
   * 不覆盖已存在的配置；加密凭据（encryptedPassword 等）不会从文本中带入。
   */
  async importJson(raw: string, requestedId?: string, sourceLabel = '粘贴的 JSON 内容'): Promise<StoredDeployConfig> {
    const input = parseJsonObject(raw, sourceLabel);
    const version = readSchemaVersion(input);
    if (version > CURRENT_CONFIG_SCHEMA_VERSION) {
      throw new UserFacingError('config-future-version', `配置版本 ${version} 高于当前支持的版本 ${CURRENT_CONFIG_SCHEMA_VERSION}`, {
        schemaVersion: version,
      });
    }
    const config = parseDeployConfig({ ...input, schemaVersion: CURRENT_CONFIG_SCHEMA_VERSION });
    if (requestedId) config.id = requestedId;
    else config.id = this.createUniqueId(config.id || config.displayName);
    return this.save(config);
  }

  toPublic(config: StoredDeployConfig): PublicDeployConfig {
    const publicConfig = cloneConfig(config) as unknown as PublicDeployConfig;
    const auth = config.server.authentication;
    publicConfig.server.authentication = {
      type: auth.type,
      savePassword: auth.savePassword,
      hasSavedCredential: auth.type === 'password'
        ? Boolean(auth.encryptedPassword)
        : Boolean(auth.encryptedPrivateKey),
    };
    // 各环境的加密凭据同样不出界面层，只回传“是否已保存凭据”标记。
    publicConfig.environments = config.environments?.map((environment) => {
      const environmentAuth = environment.server.authentication;
      return {
        ...environment,
        server: {
          ...environment.server,
          authentication: {
            type: environmentAuth.type,
            savePassword: environmentAuth.savePassword,
            hasSavedCredential: environmentAuth.type === 'password'
              ? Boolean(environmentAuth.encryptedPassword)
              : Boolean(environmentAuth.encryptedPrivateKey),
          },
        },
      };
    });
    return publicConfig;
  }

  private resolveConfigPath(idOrFilePath: string): string {
    const candidate = idOrFilePath.endsWith('.fe-deploy.json')
      ? idOrFilePath
      : `${idOrFilePath}.fe-deploy.json`;
    const resolved = path.resolve(this.directory, candidate);
    if (resolved !== this.directory && !resolved.startsWith(`${this.directory}${path.sep}`)) {
      throw new Error('配置文件路径必须位于配置目录中');
    }
    if (!resolved.endsWith('.fe-deploy.json')) {
      throw new Error('配置文件扩展名必须为 .fe-deploy.json');
    }
    return resolved;
  }

  private createUniqueId(seed: string): string {
    const base = (seed.toLowerCase().replace(/[^a-z0-9]+/gi, '-').replace(/^-+|-+$/g, '') || 'project')
      .slice(0, 50);
    return `${base}-${randomUUID().slice(0, 8)}`;
  }

  private toSummary(
    config: StoredDeployConfig,
    filePath: string,
    valid: boolean,
    validationErrors: string[],
    warnings: string[],
  ): ConfigSummary {
    const incompleteFields: string[] = [];
    if (!config.project.directory.trim()) incompleteFields.push('project.directory');
    if (!config.server.host.trim()) incompleteFields.push('server.host');
    if (!config.server.username.trim()) incompleteFields.push('server.username');
    if (!config.server.remotePath.trim()) incompleteFields.push('server.remotePath');
    const auth = config.server.authentication;
    const pendingCredential = auth.type === 'password' ? !auth.encryptedPassword : !auth.encryptedPrivateKey;
    return {
      id: config.id,
      displayName: config.displayName,
      filePath,
      projectDirectory: config.project.directory,
      defaultRef: config.source.defaultRef,
      host: config.server.host,
      remotePath: config.server.remotePath,
      valid,
      validationErrors,
      warnings,
      incompleteFields,
      pendingCredential,
    };
  }

  private async migrateV1ToV2(filePath: string, input: Record<string, unknown>): Promise<StoredDeployConfig> {
    // Validate and normalize before touching the source file. Unknown fields
    // are preserved by passthrough schemas except explicitly retired fields.
    const migrated = parseDeployConfig({ ...input, schemaVersion: CURRENT_CONFIG_SCHEMA_VERSION });
    const backupPath = `${filePath}.v1-${timestampForFileName()}-${randomUUID().slice(0, 8)}.bak`;
    const temporaryPath = `${filePath}.${process.pid}.${Date.now()}.migration.tmp`;
    try {
      await fs.copyFile(filePath, backupPath, fs.constants.COPYFILE_EXCL);
      await fs.writeFile(temporaryPath, `${JSON.stringify(migrated, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
      await fs.rename(temporaryPath, filePath);
      return cloneConfig(migrated);
    } catch (error) {
      await fs.rm(temporaryPath, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  private async assertExistingVersionWritable(filePath: string): Promise<void> {
    try {
      const existing = parseJsonObject(await fs.readFile(filePath, 'utf8'), filePath);
      const version = readSchemaVersion(existing);
      if (version > CURRENT_CONFIG_SCHEMA_VERSION) {
        throw new UserFacingError(
          'config-future-version',
          `配置文件版本 ${version} 高于当前支持的版本 ${CURRENT_CONFIG_SCHEMA_VERSION}，拒绝覆盖`,
          { filePath, schemaVersion: version },
        );
      }
    } catch (error) {
      if (error instanceof UserFacingError && error.code === 'config-future-version') throw error;
      if (error && typeof error === 'object' && 'code' in error && (error as { code?: string }).code === 'ENOENT') return;
      // Invalid/legacy files can be intentionally replaced by an explicit
      // save; only a version newer than this runtime is strictly read-only.
    }
  }

  private async readValidation(filePath: string): Promise<string[]> {
    try {
      const input = parseJsonObject(await fs.readFile(filePath, 'utf8'), filePath);
      const version = readSchemaVersion(input);
      if (version > CURRENT_CONFIG_SCHEMA_VERSION) {
        return [`config: 配置文件版本 ${version} 高于当前支持的版本 ${CURRENT_CONFIG_SCHEMA_VERSION}`];
      }
      const parsed = safeParseDeployConfig({ ...input, schemaVersion: Math.max(version, CURRENT_CONFIG_SCHEMA_VERSION) });
      return parsed.success ? [] : parsed.errors;
    } catch (error) {
      return [error instanceof Error ? error.message : String(error)];
    }
  }

  private async readMigrationWarnings(filePath: string): Promise<string[]> {
    try {
      const input = parseJsonObject(await fs.readFile(filePath, 'utf8'), filePath);
      const source = input.source;
      if (source && typeof source === 'object' && !Array.isArray(source) && Object.hasOwn(source, 'provider')) {
        return [LEGACY_PROVIDER_WARNING];
      }
      return [];
    } catch {
      return [];
    }
  }
}

function parseJsonObject(raw: string, filePath: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch (error) {
    throw new UserFacingError('config-json', `配置文件不是有效 JSON：${filePath}`, { cause: error instanceof Error ? error.message : String(error) });
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new UserFacingError('config-json', `配置文件根节点必须是 JSON 对象：${filePath}`);
  }
  return parsed as Record<string, unknown>;
}

function readSchemaVersion(input: Record<string, unknown>): number {
  const raw = input.schemaVersion;
  if (raw === undefined) return 1;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1) {
    throw new UserFacingError('config-version', 'schemaVersion 必须是正整数');
  }
  return raw;
}

function timestampForFileName(): string {
  return new Date().toISOString().replace(/[.:]/gu, '-');
}
