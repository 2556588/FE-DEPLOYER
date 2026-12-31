import { z } from 'zod';
import { UserFacingError } from '../../shared/errors';

const idSchema = z.string().min(1).max(200).regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/u);
const pathSchema = z.string().max(4096);
const commandSchema = z.object({
  program: z.string().min(1).max(256),
  args: z.array(z.string().max(4096)).max(128),
  cwd: z.string().max(1024).optional(),
  env: z.record(z.string(), z.string().max(4096)).optional(),
}).passthrough();
const sourceSchema = z.object({
  remote: z.string().max(256),
  refType: z.enum(['branch', 'tag', 'commit', 'workspace']),
  defaultRef: z.string().max(512),
  checkoutMode: z.enum(['switchCurrent', 'temporaryWorktree', 'currentWorkspace']),
  fetchBeforeBuild: z.boolean(),
  updateStrategy: z.enum(['fastForwardOnly', 'none']),
  dirtyWorkspacePolicy: z.enum(['block', 'allow']),
  autoStash: z.boolean(),
  restoreOriginalBranch: z.boolean(),
  restoreDependencies: z.boolean(),
  artifactPolicy: z.enum(['preserve', 'clean']),
  dependencyInstallPolicy: z.enum(['always', 'ifMissing', 'ifLockChanged', 'never']),
  allowTemporaryChange: z.boolean(),
  includeUncommittedChanges: z.boolean(),
  submodules: z.boolean(),
  allowedRefs: z.array(z.string().max(512)).max(100).optional(),
}).strip();
const projectSchema = z.object({
  type: z.enum(['web', 'nextjs', 'reactNative']).optional(),
  nextOutputMode: z.enum(['standalone', 'staticExport']).optional(),
  directory: pathSchema,
  packageManager: z.enum(['auto', 'npm', 'pnpm', 'yarn', 'bun']),
  installDependencies: z.boolean(),
  install: commandSchema,
  build: commandSchema,
  artifactDirectory: z.string().min(1).max(1024),
  requiredFiles: z.array(z.string().min(1).max(1024)).min(1).max(100),
  excludeFiles: z.array(z.string().min(1).max(1024)).max(100).optional(),
  nodeVersion: z.string().max(64).optional(),
}).passthrough();
const publicAuthenticationSchema = z.object({
  type: z.enum(['password', 'privateKey']),
  savePassword: z.boolean(),
  hasSavedCredential: z.boolean().default(false),
});
const serverSchema = z.object({
  host: z.string().max(512),
  port: z.number().int().min(1).max(65535),
  username: z.string().max(256),
  authentication: publicAuthenticationSchema,
  remotePath: z.string().max(4096),
  hostFingerprint: z.string().max(512).optional(),
  downloadUrl: z.string().max(4096).optional(),
}).passthrough();
const healthCheckSchema = z.object({
  enabled: z.boolean(),
  url: z.string().max(4096).optional(),
  timeoutMs: z.number().int().positive().max(24 * 60 * 60 * 1000),
  expectedStatus: z.number().int().min(100).max(599),
}).passthrough();
const deploymentSchema = z.object({
  strategy: z.enum(['replace', 'atomic', 'merge', 'inplace']),
  archiveFormat: z.literal('tar.gz'),
  keepReleases: z.number().int().min(0).max(10000),
  healthCheck: healthCheckSchema,
  maxArtifactBytes: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  remoteRestartCommand: z.string().max(4096).optional(),
  requireDeployConfirm: z.boolean().optional(),
}).passthrough();

const environmentIdSchema = z.string().min(1).max(128).regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/u);
const sourceOverridesSchema = z.object({
  refType: z.enum(['branch', 'tag', 'commit', 'workspace']).optional(),
  defaultRef: z.string().max(512).optional(),
  allowedRefs: z.array(z.string().max(512)).max(100).optional(),
}).strip();
const deploymentOverridesSchema = z.object({
  keepReleases: z.number().int().min(0).max(10000).optional(),
  healthCheck: healthCheckSchema.optional(),
  remoteRestartCommand: z.string().max(4096).optional(),
  requireDeployConfirm: z.boolean().optional(),
}).strip();
const environmentSchema = z.object({
  id: environmentIdSchema,
  name: z.string().min(1).max(128),
  server: serverSchema,
  sourceOverrides: sourceOverridesSchema.optional(),
  deploymentOverrides: deploymentOverridesSchema.optional(),
}).passthrough();

export const publicDeployConfigSchema = z.object({
  $schema: z.string().max(4096).optional(),
  schemaVersion: z.number().int().positive().max(2),
  id: idSchema,
  displayName: z.string().min(1).max(256),
  description: z.string().max(4096).optional(),
  source: sourceSchema,
  project: projectSchema,
  server: serverSchema,
  deployment: deploymentSchema,
  branchMonitor: z.object({
    enabled: z.boolean(),
    intervalMinutes: z.number().int().min(1).max(1440),
    autoDeploy: z.boolean(),
    environmentIds: z.array(environmentIdSchema).max(21).optional(),
  }),
  environments: z.array(environmentSchema).max(20).optional(),
  extensions: z.record(z.string(), z.unknown()).optional(),
}).passthrough();

export const runtimeCredentialsSchema = z.object({
  password: z.string().max(1024 * 1024).optional(),
  privateKey: z.string().max(1024 * 1024).optional(),
  passphrase: z.string().max(1024 * 1024).optional(),
}).strict();

export const noArgsSchema = z.tuple([]);
export const optionalDisplayNameArgsSchema = z.tuple([z.string().max(256).optional()]);
export const idArgsSchema = z.tuple([idSchema]);
export const branchMonitorResolveArgsSchema = z.tuple([idSchema, z.enum(['publish', 'later', 'disable']), z.string().max(4096).optional(), z.string().max(256).optional()]);
export const duplicateArgsSchema = z.tuple([idSchema, z.string().max(256).optional()]);
export const importArgsSchema = z.tuple([z.string().min(1).max(4096), idSchema.optional()]);
export const importJsonArgsSchema = z.tuple([z.string().min(1).max(1024 * 1024), idSchema.optional()]);
export const saveArgsSchema = z.tuple([z.object({
  config: publicDeployConfigSchema,
  credentials: runtimeCredentialsSchema.optional(),
  environmentId: environmentIdSchema.optional(),
  overwriteCorrupt: z.boolean().optional(),
})]);
export const directoryArgsSchema = z.tuple([pathSchema]);
export const remoteArgsSchema = z.tuple([pathSchema, z.string().max(256).optional()]);
export const sshTestArgsSchema = z.tuple([
  publicDeployConfigSchema,
  runtimeCredentialsSchema.optional(),
  z.boolean().optional(),
  environmentIdSchema.optional(),
]);
/** 预览/历史版本列表：与 ssh:test 相同的参数再加可选环境 id。 */
export const sshPreviewArgsSchema = z.tuple([
  publicDeployConfigSchema,
  runtimeCredentialsSchema.optional(),
  z.boolean().optional(),
  environmentIdSchema.optional(),
]);
/** 一键回滚：config/凭据/信任指纹 + 目标版本 ID + 类型（release=版本目录切换，package=原地历史包叠加解压）+ 可选环境 id。 */
export const rollbackArgsSchema = z.tuple([
  publicDeployConfigSchema,
  runtimeCredentialsSchema.optional(),
  z.boolean().optional(),
  z.string().regex(/^[a-zA-Z0-9._-]{1,300}$/u),
  z.enum(['release', 'package']),
  environmentIdSchema.optional(),
]);
/** 版本对比：config + 两个完整 40 位提交 SHA（from=旧版本，to=新版本），纯本地 git log。 */
export const versionDiffArgsSchema = z.tuple([
  publicDeployConfigSchema,
  z.string().regex(/^[0-9a-fA-F]{40}$/u),
  z.string().regex(/^[0-9a-fA-F]{40}$/u),
]);
export const deployStartArgsSchema = z.tuple([
  z.object({
    config: publicDeployConfigSchema,
    credentials: runtimeCredentialsSchema.optional(),
    trustUnknownHost: z.boolean().optional(),
    releaseNotes: z.string().max(4096).optional(),
    environmentId: environmentIdSchema.optional(),
    /** 多环境发布：环境 id 列表（上限与环境数组一致，另含默认环境）。 */
    environmentIds: z.array(environmentIdSchema).max(21).optional(),
    /** 多环境发布：各环境各自的发布说明。 */
    releaseNotesByEnvironment: z.record(environmentIdSchema, z.string().max(4096)).optional(),
    skipBuild: z.boolean().optional(),
    /** 工作台冲突门禁：同目录托管 Dev Server 运行中时，强制继续（忽略冲突）。 */
    forceIgnoreDevServer: z.boolean().optional(),
    /** 工作台冲突门禁：先停止冲突的托管服务再发布。 */
    stopConflictingDevServers: z.boolean().optional(),
  }),
]);
export const defaultPathArgsSchema = z.tuple([pathSchema.optional()]);

/** 应用自身设置：更新源、托盘/自启开关与工作台扩展字段（字段可选，未传的沿用默认值）。 */
export const appSettingsInputSchema = z.object({
  updateFeedUrl: z.string().max(4096).optional(),
  autoCheckUpdates: z.boolean().optional(),
  closeToTray: z.boolean().optional(),
  launchAtLogin: z.boolean().optional(),
  theme: z.enum(['system', 'light', 'dark']).optional(),
  globalHotkey: z.string().max(128).optional(),
  clipboardClearSeconds: z.number().int().min(0).max(86_400).optional(),
  scanRoots: z.array(z.string().min(1).max(1024)).max(64).optional(),
  preferredTerminal: z.enum(['windowsTerminal', 'powershell']).optional(),
  customLauncherPaths: z.record(z.string().max(64), z.string().min(1).max(2048)).optional(),
  enabledModules: z.record(z.string().max(64), z.boolean()).optional(),
}).strict();
export const appSettingsSaveArgsSchema = z.tuple([appSettingsInputSchema]);

export function parseIpcArgs<T>(schema: z.ZodType<T>, args: unknown[]): T {
  const result = schema.safeParse(args);
  if (result.success) return result.data;
  throw new UserFacingError('ipc-invalid-input', `IPC 输入无效：${result.error.issues.map((issue) => `${issue.path.join('.') || 'args'} ${issue.message}`).join('; ')}`);
}
