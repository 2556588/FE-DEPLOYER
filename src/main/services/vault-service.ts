import { promises as fs } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { isSafeExternalUrl } from '../platform/win32-adapter';
import { UserFacingError } from '../../shared/errors';
import type { SecretStorageAdapter } from './secret-storage';
import {
  VAULT_SCHEMA_VERSION,
  type PublicVaultEntry,
  type StoredCredentialVaultEntry,
  type StoredVaultEntry,
  type VaultEntryInput,
  type VaultSaveOptions,
  type VaultScope,
} from '../../shared/vault-types';

type ReadState =
  | { status: 'missing' }
  | { status: 'ok'; entries: StoredVaultEntry[] }
  | { status: 'corrupt' }
  | { status: 'futureVersion'; version: number };

export interface VaultServiceOptions {
  filePath: string;
  secrets: SecretStorageAdapter;
}

/** 环境入口与凭证库：vault.json 单文件存储（原子写 + 损坏保护），敏感字段 safeStorage 加密。 */
export class VaultService {
  private operation: Promise<unknown> = Promise.resolve();

  constructor(private readonly deps: VaultServiceOptions) {}

  async list(): Promise<PublicVaultEntry[]> {
    const entries = await this.loadStoredEntries();
    return entries
      .map((entry) => this.toPublic(entry))
      .sort((a, b) => {
        const pinnedDiff = Number(b.pinned === true) - Number(a.pinned === true);
        if (pinnedDiff !== 0) return pinnedDiff;
        return b.updatedAt.localeCompare(a.updatedAt);
      });
  }

  async save(input: VaultEntryInput, options: VaultSaveOptions = {}): Promise<PublicVaultEntry> {
    const result = await this.enqueue(async () => {
      const state = await this.readState();
      if (state.status === 'corrupt' || state.status === 'futureVersion') {
        if (!options.overwriteCorrupt) {
          throw corruptError(state.status, state.status === 'futureVersion' ? state.version : undefined);
        }
        const backupPath = `${this.deps.filePath}.corrupt-${Date.now()}.bak`;
        await fs.copyFile(this.deps.filePath, backupPath, fs.constants.COPYFILE_EXCL);
      }
      const existing = state.status === 'ok' ? state.entries : [];
      const now = new Date().toISOString();
      const previous = input.id ? existing.find((item) => item.id === input.id) : undefined;
      if (input.id && !previous) {
        throw new UserFacingError('vault-not-found', `条目不存在或已被删除：${input.id}`);
      }

      const entry = await this.normalizeEntry(input, previous, now);
      const entries = [...existing.filter((item) => item.id !== entry.id), entry];
      await this.writeState(entries);
      return this.toPublic(entry);
    });
    return result;
  }

  async delete(id: string): Promise<void> {
    await this.enqueue(async () => {
      const entries = await this.loadStoredEntries();
      if (!entries.some((item) => item.id === id)) {
        throw new UserFacingError('vault-not-found', `条目不存在或已被删除：${id}`);
      }
      await this.writeState(entries.filter((item) => item.id !== id));
    });
  }

  /** 显式解密凭据密文与附加字段；仅在用户点击复制/临时显示时由 IPC 调用。 */
  async revealSecret(id: string): Promise<{ secret?: string; fields?: Record<string, string> }> {
    const entries = await this.loadStoredEntries();
    const entry = entries.find((item) => item.id === id);
    if (!entry) throw new UserFacingError('vault-not-found', `条目不存在或已被删除：${id}`);
    if (entry.kind !== 'credential') {
      throw new UserFacingError('vault-invalid', `条目不是凭据类型，无法解密：${id}`);
    }
    const secret = entry.encryptedSecret ? await this.deps.secrets.decrypt(entry.encryptedSecret) : undefined;
    const fields: Record<string, string> = {};
    for (const [key, encrypted] of Object.entries(entry.encryptedFields ?? {})) {
      fields[key] = await this.deps.secrets.decrypt(encrypted);
    }
    return { secret, fields: Object.keys(fields).length ? fields : undefined };
  }

  /** 删除项目时迁移孤儿条目：scope 'project' → 'global' 并清除 projectId，绝不静默删除数据。 */
  async unlinkProject(projectId: string): Promise<void> {
    await this.enqueue(async () => {
      const entries = await this.loadStoredEntries();
      let changed = false;
      const next = entries.map((entry) => {
        if (entry.scope !== 'project' || entry.projectId !== projectId) return entry;
        changed = true;
        return { ...entry, scope: 'global' as const, projectId: undefined };
      });
      if (changed) await this.writeState(next);
    });
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const chained = this.operation.then(task, task);
    this.operation = chained.catch(() => undefined);
    return chained;
  }

  private async loadStoredEntries(): Promise<StoredVaultEntry[]> {
    const state = await this.readState();
    if (state.status === 'ok') return state.entries;
    if (state.status === 'missing') return [];
    throw corruptError(state.status, state.status === 'futureVersion' ? state.version : undefined);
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
    if (version > VAULT_SCHEMA_VERSION) {
      return { status: 'futureVersion', version };
    }
    if (!Array.isArray(root.entries)) {
      return { status: 'corrupt' };
    }
    const entries: StoredVaultEntry[] = [];
    for (const item of root.entries) {
      const validated = validateStoredEntry(item);
      if (validated) entries.push(validated);
    }
    return { status: 'ok', entries };
  }

  private async writeState(entries: StoredVaultEntry[]): Promise<void> {
    await fs.mkdir(path.dirname(this.deps.filePath), { recursive: true });
    const payload = { schemaVersion: VAULT_SCHEMA_VERSION, entries };
    const temporaryPath = `${this.deps.filePath}.${process.pid}.${Date.now()}.tmp`;
    try {
      await fs.writeFile(temporaryPath, `${JSON.stringify(payload, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
      await fs.rename(temporaryPath, this.deps.filePath);
    } finally {
      await fs.rm(temporaryPath, { force: true }).catch(() => undefined);
    }
  }

  private async normalizeEntry(input: VaultEntryInput, previous: StoredVaultEntry | undefined, now: string): Promise<StoredVaultEntry> {
    const title = input.title?.trim();
    if (!title) throw new UserFacingError('vault-invalid', '条目标题不能为空');
    const scope: VaultScope = input.scope === 'project' ? 'project' : 'global';
    const projectId: string | undefined = scope === 'project' ? input.projectId?.trim() : undefined;
    if (scope === 'project' && !projectId) {
      throw new UserFacingError('vault-invalid', '项目级条目必须指定 projectId');
    }
    const base = {
      id: previous?.id ?? randomUUID().slice(0, 8),
      scope,
      projectId,
      group: input.group?.trim() || undefined,
      title,
      notes: input.notes?.trim() || undefined,
      pinned: input.pinned === true,
      tags: input.tags?.map((tag) => tag.trim()).filter(Boolean),
      updatedAt: now,
    };

    switch (input.kind) {
      case 'link': {
        const url = input.url !== undefined ? input.url.trim() : (previous?.kind === 'link' ? previous.url : undefined);
        if (!url || !isSafeExternalUrl(url)) {
          throw new UserFacingError('vault-invalid', '链接只允许 http/https 地址');
        }
        return { ...base, kind: 'link', url, envLabel: input.envLabel?.trim() || undefined };
      }
      case 'credential': {
        const resolvedUsername = input.username !== undefined ? input.username.trim() : (previous?.kind === 'credential' ? previous.username : undefined);
        let encryptedSecret = previous?.kind === 'credential' ? previous.encryptedSecret : undefined;
        if (input.secret !== undefined && input.secret !== '') {
          encryptedSecret = await this.deps.secrets.encrypt(input.secret);
        } else if (input.secret === '') {
          encryptedSecret = undefined;
        }
        let encryptedFields = previous?.kind === 'credential' ? previous.encryptedFields : undefined;
        if (input.fields !== undefined) {
          const next: Record<string, string> = {};
          for (const [key, value] of Object.entries(input.fields)) {
            if (!key.trim()) continue;
            next[key.trim()] = await this.deps.secrets.encrypt(value);
          }
          encryptedFields = Object.keys(next).length ? next : undefined;
        }
        return {
          ...base,
          kind: 'credential',
          username: resolvedUsername,
          encryptedSecret,
          encryptedFields,
          url: input.url?.trim() || undefined,
          envLabel: input.envLabel?.trim() || undefined,
        };
      }
      case 'command': {
        const resolvedProgram = input.program !== undefined ? input.program.trim() : (previous?.kind === 'command' ? previous.program : '');
        if (!resolvedProgram) throw new UserFacingError('vault-invalid', '命令条目必须提供 program');
        const args = input.args !== undefined ? [...input.args] : previous?.kind === 'command' ? previous.args : [];
        const cwdScope = input.cwdScope === 'custom' ? 'custom' : 'project';
        const customCwd = cwdScope === 'custom'
          ? (input.customCwd?.trim() || (previous?.kind === 'command' ? previous.customCwd : undefined) || undefined)
          : undefined;
        if (cwdScope === 'custom' && !customCwd) {
          throw new UserFacingError('vault-invalid', 'cwdScope 为 custom 时必须提供 customCwd');
        }
        return { ...base, kind: 'command', program: resolvedProgram, args, cwdScope, customCwd };
      }
      case 'snippet': {
        const content = input.content !== undefined ? input.content : (previous?.kind === 'snippet' ? previous.content : '');
        if (!content.trim()) throw new UserFacingError('vault-invalid', '片段内容不能为空');
        return { ...base, kind: 'snippet', language: input.language?.trim() || undefined, content };
      }
      default:
        throw new UserFacingError('vault-invalid', `未知的条目类型：${String((input as { kind?: unknown }).kind)}`);
    }
  }

  private toPublic(entry: StoredVaultEntry): PublicVaultEntry {
    if (entry.kind !== 'credential') return entry;
    const { encryptedSecret: _secret, encryptedFields: _fields, ...rest } = entry;
    void _secret;
    void _fields;
    return {
      ...rest,
      hasSecret: Boolean(entry.encryptedSecret),
      secretFieldKeys: Object.keys(entry.encryptedFields ?? {}).sort(),
    };
  }
}

function corruptError(status: 'corrupt' | 'futureVersion', version?: number): UserFacingError {
  if (status === 'corrupt') {
    return new UserFacingError('vault-corrupt', `凭证库文件损坏或无法解析；为保护原文件已拒绝读写。确认覆盖保存时会先备份为 .corrupt-<时间戳>.bak`);
  }
  return new UserFacingError('vault-future-version', `凭证库版本 ${version} 高于当前支持的版本 ${VAULT_SCHEMA_VERSION}，已拒绝读取；请升级本工具后再试`);
}

function validateStoredEntry(value: unknown): StoredVaultEntry | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const item = value as Record<string, unknown>;
  if (typeof item.id !== 'string' || typeof item.title !== 'string' || typeof item.updatedAt !== 'string') return undefined;
  if (item.scope !== 'global' && item.scope !== 'project') return undefined;
  switch (item.kind) {
    case 'link':
      return typeof item.url === 'string' ? item as unknown as StoredVaultEntry : undefined;
    case 'credential':
      return item as unknown as StoredVaultEntry;
    case 'command':
      return typeof item.program === 'string' && Array.isArray(item.args)
        ? item as unknown as StoredVaultEntry
        : undefined;
    case 'snippet':
      return typeof item.content === 'string' ? item as unknown as StoredVaultEntry : undefined;
    default:
      return undefined;
  }
}
