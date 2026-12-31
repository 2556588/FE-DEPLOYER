import { z } from 'zod';

const idSchema = z.string().min(1).max(200);
const directorySchema = z.string().min(1).max(1024);

/** projects:save 输入（与 shared/project-types 的 ProjectRecordInput 对齐）。 */
export const devCommandPresetInputSchema = z.object({
  id: z.string().max(64).optional(),
  label: z.string().max(200),
  program: z.string().min(1).max(2048),
  args: z.array(z.string().max(4096)).max(64).optional(),
  envKeys: z.array(z.string().min(1).max(128)).max(64).optional(),
  expectedPort: z.number().int().min(1).max(65535).optional(),
  openUrl: z.string().max(2048).optional(),
  source: z.enum(['script', 'custom']),
  isDefault: z.boolean().optional(),
}).strict();

export const projectRecordInputSchema = z.object({
  id: z.string().max(200).optional(),
  name: z.string().max(200).optional(),
  directory: z.string().max(1024).optional(),
  tags: z.array(z.string().max(64)).max(32).optional(),
  pinned: z.boolean().optional(),
  preferredEditor: z.enum(['auto', 'vscode', 'cursor', 'webstorm', 'custom']).optional(),
  devCommands: z.array(devCommandPresetInputSchema).max(32).optional(),
  deployConfigIds: z.array(idSchema).max(64).optional(),
  notes: z.string().max(4096).optional(),
}).strict();

/** projects:save 第二参数：presetId → 环境变量明文（主进程内即刻加密，不落明文）。 */
export const devCommandEnvUpdatesSchema = z.record(z.string().max(64), z.record(z.string().min(1).max(128), z.string().max(4096)));

export const projectSaveArgsSchema = z.tuple([
  projectRecordInputSchema,
  devCommandEnvUpdatesSchema.optional(),
  z.object({ overwriteCorrupt: z.boolean().optional() }).strict().optional(),
]);

export const projectFindArgsSchema = z.tuple([directorySchema]);
export const revealEnvArgsSchema = z.tuple([idSchema, z.string().max(64)]);

/** dev-server:start 输入：环境变量绝不从渲染层传入（由主进程 revealEnv 解密注入）。 */
export const devServerStartArgsSchema = z.tuple([z.object({
  directory: directorySchema,
  program: z.string().min(1).max(2048),
  args: z.array(z.string().max(4096)).max(64).optional(),
  label: z.string().max(200).optional(),
  projectId: idSchema.optional(),
  presetId: z.string().max(64).optional(),
}).strict()]);

export const devServerIdArgsSchema = z.tuple([z.string().max(64)]);
export const pidArgsSchema = z.tuple([z.number().int().positive()]);

/** vault:save 输入（credential 的 secret/fields 为明文，主进程内即刻加密）。 */
export const vaultEntryInputSchema = z.object({
  id: z.string().max(64).optional(),
  kind: z.enum(['link', 'credential', 'command', 'snippet']),
  scope: z.enum(['global', 'project']),
  projectId: idSchema.optional(),
  group: z.string().max(64).optional(),
  title: z.string().min(1).max(200),
  notes: z.string().max(4096).optional(),
  pinned: z.boolean().optional(),
  tags: z.array(z.string().max(64)).max(32).optional(),
  url: z.string().max(4096).optional(),
  envLabel: z.string().max(64).optional(),
  username: z.string().max(200).optional(),
  secret: z.string().max(16384).optional(),
  fields: z.record(z.string().min(1).max(128), z.string().max(16384)).optional(),
  program: z.string().max(2048).optional(),
  args: z.array(z.string().max(4096)).max(64).optional(),
  cwdScope: z.enum(['project', 'custom']).optional(),
  customCwd: z.string().max(1024).optional(),
  language: z.string().max(64).optional(),
  content: z.string().max(65536).optional(),
}).strict();

export const vaultSaveArgsSchema = z.tuple([
  vaultEntryInputSchema,
  z.object({ overwriteCorrupt: z.boolean().optional() }).strict().optional(),
]);

/** vault:run-command 强制显式确认：渲染层先弹窗展示完整命令与工作目录，用户确认后才携带 confirmed=true。 */
export const vaultRunCommandArgsSchema = z.tuple([z.object({
  entryId: idSchema,
  projectId: idSchema.optional(),
  confirmed: z.literal(true),
}).strict()]);

export const bundleExportOptionsSchema = z.object({
  scope: z.enum(['all', 'projects']),
  projectIds: z.array(idSchema).max(256).optional(),
  includeServerInfo: z.boolean().optional(),
}).strict();

export const bundlePreviewExportArgsSchema = z.tuple([bundleExportOptionsSchema]);

export const bundleExportArgsSchema = z.tuple([
  bundleExportOptionsSchema,
  z.object({ directory: directorySchema }).strict(),
]);

export const bundleFilePathArgsSchema = z.tuple([z.string().min(1).max(1024)]);

export const bundleImportArgsSchema = z.tuple([
  z.string().min(1).max(1024),
  z.object({ conflictStrategy: z.enum(['skip', 'duplicate']) }).strict(),
]);

export const workbenchLauncherArgsSchema = z.tuple([
  z.enum(['vscode', 'cursor', 'webstorm', 'windowsTerminal', 'powershell', 'explorer']),
  directorySchema,
  z.string().max(2048).optional(),
]);

export const workbenchUrlArgsSchema = z.tuple([z.string().min(1).max(4096)]);
export const hotkeyStatusArgsSchema = z.tuple([]);
