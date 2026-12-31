import { promises as fs } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { UserFacingError } from '../../shared/errors';
import {
  PROJECTS_SCHEMA_VERSION,
  type DevCommandEnvUpdates,
  type ProjectRecordInput,
  type ProjectSaveOptions,
  type ProjectSuggestion,
  type PublicDevCommandPreset,
  type PublicProjectRecord,
  type StoredDevCommandPreset,
  type StoredProjectRecord,
} from '../../shared/project-types';
import type { SecretStorageAdapter } from './secret-storage';
import { normalizeDirectoryKey, readPackageScripts } from './project-scanner';

type ReadState =
  | { status: 'missing' }
  | { status: 'ok'; projects: StoredProjectRecord[] }
  | { status: 'corrupt' }
  | { status: 'futureVersion'; version: number };

export interface ProjectRegistryOptions {
  filePath: string;
  /** 凭据加密实现（生产为 ElectronSecretStorage，测试注入 MemorySecretStorage）。 */
  secrets: SecretStorageAdapter;
}

/**
 * 项目注册中心：projects.json 单文件存储（原子写 + 损坏保护）。
 * 损坏或高版本文件绝不静默覆盖；仅显式 overwriteCorrupt 保存时先备份 .corrupt-<时间戳>.bak。
 */
export class ProjectRegistry {
  private operation: Promise<unknown> = Promise.resolve();

  constructor(private readonly deps: ProjectRegistryOptions) {}

  async list(): Promise<PublicProjectRecord[]> {
    const state = await this.readState();
    if (state.status === 'missing') return [];
    if (state.status === 'corrupt') {
      throw new UserFacingError('projects-corrupt', `项目清单文件损坏且尚未修复：${this.deps.filePath}；确认覆盖保存时会先备份原文件为 .corrupt-<时间戳>.bak`);
    }
    if (state.status === 'futureVersion') {
      throw new UserFacingError('projects-future-version', `项目清单版本 ${state.version} 高于当前支持的版本 ${PROJECTS_SCHEMA_VERSION}，已拒绝读取；请升级本工具后再试`);
    }
    return state.projects.map((record) => this.toPublic(record));
  }

  async get(id: string): Promise<PublicProjectRecord> {
    const records = await this.loadStoredRecords();
    const record = records.find((item) => item.id === id);
    if (!record) {
      throw new UserFacingError('project-not-found', `项目不存在或已被删除：${id}`);
    }
    return this.toPublic(record);
  }

  async save(input: ProjectRecordInput, envUpdates?: DevCommandEnvUpdates, options: ProjectSaveOptions = {}): Promise<PublicProjectRecord> {
    const result = this.enqueue(async () => {
      const state = await this.readState();
      if (state.status === 'corrupt' || state.status === 'futureVersion') {
        if (!options.overwriteCorrupt) {
          const code = state.status === 'corrupt' ? 'projects-corrupt' : 'projects-future-version';
          const message = state.status === 'corrupt'
            ? `项目清单文件损坏或无法解析：${this.deps.filePath}；为保护原文件已拒绝覆盖。确认覆盖时会先备份为 .corrupt-<时间戳>.bak`
            : `项目清单版本 ${state.version} 高于当前支持的版本 ${PROJECTS_SCHEMA_VERSION}，拒绝覆盖`;
          throw new UserFacingError(code, message);
        }
        const backupPath = `${this.deps.filePath}.corrupt-${Date.now()}.bak`;
        await fs.copyFile(this.deps.filePath, backupPath, fs.constants.COPYFILE_EXCL);
      }
      const existing = state.status === 'ok' ? state.projects : [];
      const now = new Date().toISOString();
      // upsert 语义：id 存在则更新，不存在则按调用方给的 id 原样创建（脱敏包导入场景）。
      const previous = input.id ? existing.find((item) => item.id === input.id) : undefined;

      let devCommands: StoredDevCommandPreset[];
      const placeholderEnvKeys: Array<{ presetId: string; keys: string[] }> = [];
      if (input.devCommands !== undefined) {
        const seenIds = new Set<string>();
        devCommands = input.devCommands.map((preset) => {
          const id = preset.id ?? randomUUID().slice(0, 8);
          if (seenIds.has(id)) throw new UserFacingError('project-invalid', `开发命令预设 id 重复：${id}`);
          seenIds.add(id);
          if (!preset.program.trim()) throw new UserFacingError('project-invalid', `开发命令「${preset.label || id}」缺少 program`);
          const carried = previous?.devCommands.find((item) => item.id === id)?.encryptedEnv;
          const envKeys = (preset.envKeys ?? []).map((key) => key.trim()).filter(Boolean);
          if (!carried && envKeys.length) placeholderEnvKeys.push({ presetId: id, keys: envKeys });
          return {
            id,
            label: preset.label.trim() || preset.program.trim(),
            program: preset.program.trim(),
            args: [...(preset.args ?? [])],
            encryptedEnv: carried ? { ...carried } : undefined,
            expectedPort: preset.expectedPort,
            openUrl: preset.openUrl,
            source: preset.source,
            isDefault: preset.isDefault === true,
          };
        });
      } else {
        devCommands = previous?.devCommands.map((preset) => ({ ...preset })) ?? [];
      }
      // 导入/模板场景：为键名生成空值密文占位（绝不落明文），接收方补填后经 envUpdates 覆盖。
      for (const { presetId, keys } of placeholderEnvKeys) {
        const preset = devCommands.find((item) => item.id === presetId);
        if (!preset) continue;
        const encrypted: Record<string, string> = {};
        for (const key of keys) encrypted[key] = await this.deps.secrets.encrypt('');
        preset.encryptedEnv = encrypted;
      }

      if (envUpdates) {
        for (const [presetId, updates] of Object.entries(envUpdates)) {
          const preset = devCommands.find((item) => item.id === presetId);
          if (!preset) throw new UserFacingError('project-preset-not-found', `开发命令预设不存在：${presetId}`);
          const encrypted: Record<string, string> = { ...preset.encryptedEnv };
          for (const [key, value] of Object.entries(updates)) {
            encrypted[key] = await this.deps.secrets.encrypt(value);
          }
          preset.encryptedEnv = encrypted;
        }
      }

      const directory = input.directory !== undefined ? input.directory.trim() : previous?.directory ?? '';
      const name = input.name?.trim()
        ?? previous?.name
        ?? (directory ? path.basename(directory) : '未命名项目');
      const record: StoredProjectRecord = {
        schemaVersion: PROJECTS_SCHEMA_VERSION,
        id: previous?.id ?? input.id ?? this.createUniqueId(name || 'project'),
        name,
        directory,
        tags: input.tags !== undefined ? input.tags.map((tag) => tag.trim()).filter(Boolean) : previous?.tags ?? [],
        pinned: input.pinned ?? previous?.pinned ?? false,
        preferredEditor: input.preferredEditor ?? previous?.preferredEditor ?? 'auto',
        devCommands,
        deployConfigIds: input.deployConfigIds !== undefined
          ? [...new Set(input.deployConfigIds)]
          : previous?.deployConfigIds ?? [],
        notes: input.notes !== undefined ? input.notes : previous?.notes,
        createdAt: previous?.createdAt ?? now,
        updatedAt: now,
      };

      const records = [...existing.filter((item) => item.id !== record.id), record];
      await this.writeState(records);
      return this.toPublic(record);
    });
    return result;
  }

  /** 只删除注册记录，绝不触碰磁盘上的仓库目录。 */
  async delete(id: string): Promise<void> {
    await this.enqueue(async () => {
      const records = await this.loadStoredRecords();
      if (!records.some((item) => item.id === id)) {
        throw new UserFacingError('project-not-found', `项目不存在或已被删除：${id}`);
      }
      await this.writeState(records.filter((item) => item.id !== id));
    });
  }

  /** 删除发布配置时同步解除各项目的关联引用。 */
  async unlinkDeployConfig(configId: string): Promise<void> {
    await this.enqueue(async () => {
      const records = await this.loadStoredRecords();
      let changed = false;
      const next = records.map((record) => {
        if (!record.deployConfigIds.includes(configId)) return record;
        changed = true;
        return { ...record, deployConfigIds: record.deployConfigIds.filter((item) => item !== configId) };
      });
      if (changed) await this.writeState(next);
    });
  }

  async findByDirectory(directory: string): Promise<PublicProjectRecord | undefined> {
    const trimmed = directory.trim();
    if (!trimmed) return undefined;
    const key = normalizeDirectoryKey(trimmed);
    const records = await this.loadStoredRecords();
    const found = records.find((item) => item.directory && normalizeDirectoryKey(item.directory) === key);
    return found ? this.toPublic(found) : undefined;
  }

  /** 显式解密某预设的环境变量；仅在用户点击复制/临时显示时由 IPC 调用。 */
  async revealEnv(projectId: string, presetId: string): Promise<Record<string, string>> {
    const records = await this.loadStoredRecords();
    const record = records.find((item) => item.id === projectId);
    const preset = record?.devCommands.find((item) => item.id === presetId);
    if (!record || !preset) {
      throw new UserFacingError('project-preset-not-found', `项目或开发命令预设不存在：${projectId}/${presetId}`);
    }
    const result: Record<string, string> = {};
    for (const [key, encrypted] of Object.entries(preset.encryptedEnv ?? {})) {
      result[key] = await this.deps.secrets.decrypt(encrypted);
    }
    return result;
  }

  /** 读取目录 package.json 的 scripts 名称列表；目录不存在或解析失败返回 []。 */
  async discoverScripts(directory: string): Promise<string[]> {
    return readPackageScripts(directory);
  }

  /** 把现有发布配置摘要按目录归并为一键纳管建议；目录不存在或已被纳管的仍返回（附 alreadyManaged 标记）。 */
  async suggestFromDeployConfigs(summaries: ProjectRegistrySuggestionSummary[]): Promise<ProjectSuggestion[]> {
    const groups = new Map<string, { directory: string; configIds: string[] }>();
    for (const summary of summaries) {
      const directory = summary.projectDirectory?.trim();
      if (!directory || summary.valid === false) continue;
      const key = normalizeDirectoryKey(directory);
      const group = groups.get(key) ?? { directory, configIds: [] };
      if (!group.configIds.includes(summary.id)) group.configIds.push(summary.id);
      groups.set(key, group);
    }

    const suggestions: ProjectSuggestion[] = [];
    for (const group of groups.values()) {
      let usable = true;
      try {
        usable = (await fs.stat(group.directory)).isDirectory();
      } catch {
        usable = false;
      }
      if (!usable) continue;
      const alreadyManaged = (await this.findByDirectory(group.directory)) !== undefined;
      suggestions.push({
        directory: group.directory,
        name: path.basename(group.directory),
        deployConfigIds: [...group.configIds].sort(),
        devScripts: await readPackageScripts(group.directory),
        alreadyManaged,
      });
    }
    return suggestions.sort((a, b) => a.directory.localeCompare(b.directory));
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const chained = this.operation.then(task, task);
    this.operation = chained.catch(() => undefined);
    return chained;
  }

  private async loadStoredRecords(): Promise<StoredProjectRecord[]> {
    const state = await this.readState();
    if (state.status === 'ok') return state.projects;
    if (state.status === 'missing') return [];
    if (state.status === 'corrupt') {
      throw new UserFacingError('projects-corrupt', `项目清单文件损坏且尚未修复：${this.deps.filePath}`);
    }
    throw new UserFacingError('projects-future-version', `项目清单版本 ${state.version} 高于当前支持的版本 ${PROJECTS_SCHEMA_VERSION}`);
  }

  private async readState(): Promise<ReadState> {
    let raw: string;
    try {
      raw = await fs.readFile(this.deps.filePath, 'utf8');
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && (error as { code?: string }).code === 'ENOENT') {
        return { status: 'missing' };
      }
      throw error;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return { status: 'corrupt' };
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return { status: 'corrupt' };
    }
    const root = parsed as Record<string, unknown>;
    const version = typeof root.schemaVersion === 'number' && Number.isInteger(root.schemaVersion) && root.schemaVersion >= 1
      ? root.schemaVersion
      : 1;
    if (version > PROJECTS_SCHEMA_VERSION) {
      return { status: 'futureVersion', version };
    }
    if (!Array.isArray(root.projects)) {
      return { status: 'corrupt' };
    }
    const projects: StoredProjectRecord[] = [];
    for (const item of root.projects) {
      if (isStoredProjectRecord(item)) projects.push(item);
    }
    return { status: 'ok', projects };
  }

  private async writeState(records: StoredProjectRecord[]): Promise<void> {
    await fs.mkdir(path.dirname(this.deps.filePath), { recursive: true });
    const payload = { schemaVersion: PROJECTS_SCHEMA_VERSION, projects: records };
    const temporaryPath = `${this.deps.filePath}.${process.pid}.${Date.now()}.tmp`;
    try {
      await fs.writeFile(temporaryPath, `${JSON.stringify(payload, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
      await fs.rename(temporaryPath, this.deps.filePath);
    } finally {
      await fs.rm(temporaryPath, { force: true }).catch(() => undefined);
    }
  }

  private toPublic(record: StoredProjectRecord): PublicProjectRecord {
    const { schemaVersion: _schemaVersion, devCommands, ...rest } = record;
    void _schemaVersion;
    const publicDevCommands: PublicDevCommandPreset[] = devCommands.map((preset) => ({
      id: preset.id,
      label: preset.label,
      program: preset.program,
      args: [...preset.args],
      envKeys: Object.keys(preset.encryptedEnv ?? {}),
      expectedPort: preset.expectedPort,
      openUrl: preset.openUrl,
      source: preset.source,
      isDefault: preset.isDefault,
    }));
    return {
      ...rest,
      devCommands: publicDevCommands,
      pendingDirectory: record.directory.trim() === '',
    };
  }

  private createUniqueId(seed: string): string {
    const base = (seed.toLowerCase().replace(/[^a-z0-9]+/gi, '-').replace(/^-+|-+$/g, '') || 'project').slice(0, 50);
    return `${base}-${randomUUID().slice(0, 8)}`;
  }
}

export type ProjectRegistrySuggestionSummary = {
  id: string;
  projectDirectory: string;
  valid?: boolean;
};

function isStoredProjectRecord(value: unknown): value is StoredProjectRecord {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const item = value as Partial<StoredProjectRecord>;
  return typeof item.id === 'string' && item.id.length > 0
    && typeof item.name === 'string'
    && typeof item.directory === 'string'
    && Array.isArray(item.devCommands)
    && item.devCommands.every((preset): preset is StoredDevCommandPreset => isStoredDevCommandPreset(preset))
    && Array.isArray(item.deployConfigIds)
    && item.deployConfigIds.every((id) => typeof id === 'string');
}

function isStoredDevCommandPreset(value: unknown): value is StoredDevCommandPreset {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const item = value as Partial<StoredDevCommandPreset>;
  return typeof item.id === 'string'
    && typeof item.label === 'string'
    && typeof item.program === 'string'
    && Array.isArray(item.args)
    && (item.source === 'script' || item.source === 'custom');
}
