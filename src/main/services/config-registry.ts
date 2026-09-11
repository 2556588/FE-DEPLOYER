import { promises as fs } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  cloneConfig,
  DEFAULT_CONFIG,
  parseDeployConfig,
  safeParseDeployConfig,
} from '../../shared/config-schema';
import type {
  ConfigSummary,
  PublicDeployConfig,
  StoredDeployConfig,
} from '../../shared/config-types';

export interface ConfigRegistryOptions {
  directory: string;
}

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
        const raw = await fs.readFile(filePath, 'utf8');
        const parsed = safeParseDeployConfig(JSON.parse(raw));
        if (parsed.success && parsed.data) {
          result.push(this.toSummary(parsed.data, filePath, true, []));
        } else {
          result.push({
            id: path.basename(entry.name, '.fe-deploy.json'),
            displayName: entry.name,
            filePath,
            projectDirectory: '',
            defaultRef: '',
            host: '',
            remotePath: '',
            valid: false,
            validationErrors: parsed.errors,
          });
        }
      } catch (error) {
        result.push({
          id: path.basename(entry.name, '.fe-deploy.json'),
          displayName: entry.name,
          filePath,
          projectDirectory: '',
          defaultRef: '',
          host: '',
          remotePath: '',
          valid: false,
          validationErrors: [error instanceof Error ? error.message : String(error)],
        });
      }
    }
    return result.sort((a, b) => a.displayName.localeCompare(b.displayName, 'zh-CN'));
  }

  async load(idOrFilePath: string): Promise<StoredDeployConfig> {
    const filePath = this.resolveConfigPath(idOrFilePath);
    const raw = await fs.readFile(filePath, 'utf8');
    return parseDeployConfig(JSON.parse(raw));
  }

  async save(config: StoredDeployConfig): Promise<StoredDeployConfig> {
    const validated = parseDeployConfig(config);
    await this.ensureDirectory();
    const filePath = this.resolveConfigPath(validated.id);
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

  async delete(id: string): Promise<void> {
    const summaries = await this.list();
    if (summaries.length <= 1) throw new Error('至少保留一个配置文件，无法删除最后一个配置');
    await fs.unlink(this.resolveConfigPath(id));
  }

  async importFile(sourceFilePath: string, requestedId?: string): Promise<StoredDeployConfig> {
    const raw = await fs.readFile(sourceFilePath, 'utf8');
    const config = parseDeployConfig(JSON.parse(raw));
    if (requestedId) config.id = requestedId;
    else config.id = this.createUniqueId(config.id || config.displayName);
    return this.save(config);
  }

  toPublic(config: StoredDeployConfig): PublicDeployConfig {
    const publicConfig = cloneConfig(config) as PublicDeployConfig;
    const auth = config.server.authentication;
    publicConfig.server.authentication = {
      type: auth.type,
      savePassword: auth.savePassword,
      hasSavedCredential: auth.type === 'password'
        ? Boolean(auth.encryptedPassword)
        : Boolean(auth.encryptedPrivateKey),
    };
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

  private toSummary(config: StoredDeployConfig, filePath: string, valid: boolean, validationErrors: string[]): ConfigSummary {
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
    };
  }
}
