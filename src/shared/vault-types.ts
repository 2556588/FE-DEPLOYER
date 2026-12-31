export const VAULT_SCHEMA_VERSION = 1;

export type VaultScope = 'global' | 'project';
export type VaultKind = 'link' | 'credential' | 'command' | 'snippet';
export type VaultCommandCwdScope = 'project' | 'custom';

interface VaultEntryBase {
  id: string;
  scope: VaultScope;
  /** scope === 'project' 时必填。 */
  projectId?: string;
  /** 分组标签（如 开发 / 测试 / 预发 / 线上 / 设计 / 文档）。 */
  group?: string;
  title: string;
  notes?: string;
  pinned?: boolean;
  tags?: string[];
  updatedAt: string;
}

export interface StoredLinkVaultEntry extends VaultEntryBase {
  kind: 'link';
  /** 仅允许 http/https。 */
  url: string;
  envLabel?: string;
}

export interface StoredCredentialVaultEntry extends VaultEntryBase {
  kind: 'credential';
  username?: string;
  /** base64(safeStorage 密文)；公共视图绝不回传。 */
  encryptedSecret?: string;
  /** 附加键值对：键名明文、值密文；公共视图只回传键名列表。 */
  encryptedFields?: Record<string, string>;
  url?: string;
  envLabel?: string;
}

export interface StoredCommandVaultEntry extends VaultEntryBase {
  kind: 'command';
  /** 结构化命令，避免自由文本拼入 shell。 */
  program: string;
  args: string[];
  /** 'project'：执行前选定目标项目目录；'custom'：使用 customCwd。 */
  cwdScope: VaultCommandCwdScope;
  customCwd?: string;
}

export interface StoredSnippetVaultEntry extends VaultEntryBase {
  kind: 'snippet';
  language?: string;
  content: string;
}

export type StoredVaultEntry = StoredLinkVaultEntry
  | StoredCredentialVaultEntry
  | StoredCommandVaultEntry
  | StoredSnippetVaultEntry;

export type PublicVaultEntry =
  | StoredLinkVaultEntry
  | StoredCommandVaultEntry
  | StoredSnippetVaultEntry
  | (Omit<StoredCredentialVaultEntry, 'encryptedSecret' | 'encryptedFields'> & {
    /** 是否已保存密文。 */
    hasSecret: boolean;
    /** 附加字段键名（值永不离开主进程）。 */
    secretFieldKeys: string[];
  });

/** save() 输入：credential 的 secret/fields 为明文，主进程内即刻加密，永不落明文。 */
export type VaultEntryInput = Omit<VaultEntryInputBase, 'secret' | 'fields'> & {
  secret?: string;
  fields?: Record<string, string>;
};

type VaultEntryInputBase = {
  id?: string;
  kind: VaultKind;
  scope: VaultScope;
  projectId?: string;
  group?: string;
  title: string;
  notes?: string;
  pinned?: boolean;
  tags?: string[];
  url?: string;
  envLabel?: string;
  username?: string;
  program?: string;
  args?: string[];
  cwdScope?: VaultCommandCwdScope;
  customCwd?: string;
  language?: string;
  content?: string;
};

export interface VaultSaveOptions {
  /** 仅有损坏/高版本 vault.json 时，显式确认覆盖（先备份 .corrupt-<时间戳>.bak）。 */
  overwriteCorrupt?: boolean;
}
