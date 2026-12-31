import { z } from 'zod';
import type {
  CommandSpec,
  DeploymentConfig,
  DeploymentStrategy,
  NextjsOutputMode,
  ProjectConfig,
  ProjectType,
  SourceConfig,
  StoredDeployConfig,
} from './config-types';

export const CURRENT_CONFIG_SCHEMA_VERSION = 2;
export const MIN_SUPPORTED_CONFIG_SCHEMA_VERSION = 1;

const commandSchema = z.object({
  program: z.string().min(1),
  args: z.array(z.string()),
  cwd: z.string().optional(),
  env: z.record(z.string(), z.string()).optional(),
}).passthrough();

const sourceSchema = z.object({
  remote: z.string().default('origin'),
  refType: z.enum(['branch', 'tag', 'commit', 'workspace']).default('branch'),
  defaultRef: z.string().default(''),
  checkoutMode: z
    .enum(['switchCurrent', 'temporaryWorktree', 'currentWorkspace'])
    .default('switchCurrent'),
  fetchBeforeBuild: z.boolean().default(true),
  updateStrategy: z.enum(['fastForwardOnly', 'none']).default('fastForwardOnly'),
  dirtyWorkspacePolicy: z.enum(['block', 'allow']).default('block'),
  autoStash: z.boolean().default(false),
  restoreOriginalBranch: z.boolean().default(true),
  restoreDependencies: z.boolean().default(true),
  artifactPolicy: z.enum(['preserve', 'clean']).default('preserve'),
  dependencyInstallPolicy: z.enum(['always', 'ifMissing', 'ifLockChanged', 'never']).default('always'),
  allowTemporaryChange: z.boolean().default(true),
  includeUncommittedChanges: z.boolean().default(false),
  submodules: z.boolean().default(false),
  allowedRefs: z.array(z.string()).optional(),
}).strip();

const projectSchema = z.object({
  type: z.enum(['web', 'nextjs', 'reactNative']).default('web'),
  nextOutputMode: z.enum(['standalone', 'staticExport']).optional(),
  directory: z.string().default(''),
  packageManager: z.enum(['auto', 'npm', 'pnpm', 'yarn', 'bun']).default('auto'),
  installDependencies: z.boolean().default(true),
  install: commandSchema.default({ program: 'npm', args: ['ci'] }),
  build: commandSchema.default({ program: 'npm', args: ['run', 'build'] }),
  artifactDirectory: z.string().default('build'),
  requiredFiles: z.array(z.string()).default(['index.html']),
  excludeFiles: z.array(z.string()).optional(),
  nodeVersion: z.string().optional(),
}).passthrough();

const passwordAuthenticationSchema = z.object({
  type: z.literal('password'),
  savePassword: z.boolean().default(false),
  encryptedPassword: z.string().optional(),
}).passthrough();

const keyAuthenticationSchema = z.object({
  type: z.literal('privateKey'),
  savePassword: z.boolean().default(false),
  encryptedPrivateKey: z.string().optional(),
  passphraseRef: z.string().optional(),
}).passthrough();

const serverSchema = z.object({
  host: z.string().default(''),
  port: z.number().int().min(1).max(65535).default(22),
  username: z.string().default(''),
  authentication: z
    .discriminatedUnion('type', [
      passwordAuthenticationSchema,
      keyAuthenticationSchema,
    ])
    .default({ type: 'password', savePassword: false }),
  remotePath: z.string().default(''),
  hostFingerprint: z.string().optional(),
  downloadUrl: z.string().optional(),
}).passthrough();

const healthCheckSchema = z.object({
  enabled: z.boolean().default(false),
  url: z.string().optional(),
  timeoutMs: z.number().int().positive().default(15000),
  expectedStatus: z.number().int().min(100).max(599).default(200),
  keywords: z.array(z.string().min(1)).max(20).optional(),
  pattern: z.string().min(1).optional(),
  urls: z.array(z.string().min(1)).max(20).optional(),
}).passthrough();

const deploymentSchema = z.object({
  strategy: z.enum(['replace', 'atomic', 'merge', 'inplace']).default('replace'),
  archiveFormat: z.literal('tar.gz').default('tar.gz'),
  keepReleases: z.number().int().min(0).default(5),
  healthCheck: healthCheckSchema.default({
    enabled: false,
    timeoutMs: 15000,
    expectedStatus: 200,
  }),
  maxArtifactBytes: z.number().int().positive().default(1024 * 1024 * 1024),
  remoteRestartCommand: z.string().optional(),
  requireDeployConfirm: z.boolean().optional(),
}).passthrough();

const branchMonitorSchema = z.object({
  enabled: z.boolean().default(false),
  intervalMinutes: z.number().int().min(1).max(1440).default(5),
  autoDeploy: z.boolean().default(false),
  environmentIds: z.array(z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/u)).max(21).optional(),
  publishWindow: z.object({
    start: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/u),
    end: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/u),
  }).optional(),
  subjectPrefixes: z.array(z.string().min(1).max(200)).max(20).optional(),
}).default({ enabled: false, intervalMinutes: 5, autoDeploy: false });

const sourceOverridesSchema = z.object({
  refType: z.enum(['branch', 'tag', 'commit', 'workspace']).optional(),
  defaultRef: z.string().optional(),
  allowedRefs: z.array(z.string()).optional(),
}).strip();

const deploymentOverridesSchema = z.object({
  keepReleases: z.number().int().min(0).optional(),
  healthCheck: healthCheckSchema.optional(),
  remoteRestartCommand: z.string().optional(),
  requireDeployConfirm: z.boolean().optional(),
}).strip();

const environmentSchema = z.object({
  id: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/u),
  name: z.string().min(1),
  server: serverSchema,
  sourceOverrides: sourceOverridesSchema.optional(),
  deploymentOverrides: deploymentOverridesSchema.optional(),
}).passthrough();

export const deployConfigSchema = z.object({
  $schema: z.string().optional(),
  schemaVersion: z.number().int().min(MIN_SUPPORTED_CONFIG_SCHEMA_VERSION).max(CURRENT_CONFIG_SCHEMA_VERSION).default(CURRENT_CONFIG_SCHEMA_VERSION),
  id: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/),
  displayName: z.string().min(1),
  description: z.string().optional(),
  source: sourceSchema.default(sourceSchema.parse({})),
  project: projectSchema.default(projectSchema.parse({})),
  server: serverSchema.default(serverSchema.parse({})),
  deployment: deploymentSchema.default(deploymentSchema.parse({})),
  branchMonitor: branchMonitorSchema,
  environments: z.array(environmentSchema).optional(),
  extensions: z.record(z.string(), z.unknown()).optional(),
}).passthrough();

export const DEFAULT_CONFIG: StoredDeployConfig = {
  $schema: './schemas/fe-deploy.schema.json',
  schemaVersion: CURRENT_CONFIG_SCHEMA_VERSION,
  id: 'new-project',
  displayName: '新建前端项目',
  source: {
    remote: 'origin',
    refType: 'branch',
    defaultRef: '',
    checkoutMode: 'switchCurrent',
    fetchBeforeBuild: true,
    updateStrategy: 'fastForwardOnly',
    dirtyWorkspacePolicy: 'block',
    autoStash: false,
    restoreOriginalBranch: true,
    restoreDependencies: true,
    artifactPolicy: 'preserve',
    dependencyInstallPolicy: 'always',
    allowTemporaryChange: true,
    includeUncommittedChanges: false,
    submodules: false,
  },
  project: {
    type: 'web',
    directory: '',
    packageManager: 'auto',
    installDependencies: true,
    install: { program: 'npm', args: ['ci'] },
    build: { program: 'npm', args: ['run', 'build'] },
    artifactDirectory: 'build',
    requiredFiles: ['index.html'],
    excludeFiles: [],
  },
  server: {
    host: '',
    port: 22,
    username: '',
    authentication: { type: 'password', savePassword: false },
    remotePath: '',
  },
  deployment: {
    strategy: 'replace',
    archiveFormat: 'tar.gz',
    keepReleases: 5,
    healthCheck: {
      enabled: false,
      timeoutMs: 15000,
      expectedStatus: 200,
    },
    maxArtifactBytes: 1024 * 1024 * 1024,
  },
  branchMonitor: { enabled: false, intervalMinutes: 5, autoDeploy: false },
};

export type ConfigInput = z.input<typeof deployConfigSchema>;

export function parseDeployConfig(input: unknown): StoredDeployConfig {
  return normalizeConfig(deployConfigSchema.parse(input) as StoredDeployConfig);
}

export function safeParseDeployConfig(input: unknown): {
  success: boolean;
  data?: StoredDeployConfig;
  errors: string[];
} {
  const result = deployConfigSchema.safeParse(input);
  if (result.success) {
    return { success: true, data: normalizeConfig(result.data as StoredDeployConfig), errors: [] };
  }

  return {
    success: false,
    errors: result.error.issues.map(
      (issue) => `${issue.path.join('.') || 'config'}: ${issue.message}`,
    ),
  };
}

function normalizeConfig(config: StoredDeployConfig): StoredDeployConfig {
  if (config.deployment.strategy === 'inplace') {
    config.deployment.keepReleases = Math.max(2, config.deployment.keepReleases);
    for (const environment of config.environments ?? []) {
      const keepReleases = environment.deploymentOverrides?.keepReleases;
      if (keepReleases !== undefined && environment.deploymentOverrides) {
        environment.deploymentOverrides.keepReleases = Math.max(2, keepReleases);
      }
    }
  }
  return config;
}

export function cloneConfig(config: StoredDeployConfig): StoredDeployConfig {
  return JSON.parse(JSON.stringify(config)) as StoredDeployConfig;
}

export function isSupportedDeploymentStrategy(
  strategy: string,
): strategy is DeploymentStrategy {
  return ['replace', 'atomic', 'merge', 'inplace'].includes(strategy);
}

export function isCommandSpec(value: unknown): value is CommandSpec {
  return (
    typeof value === 'object' &&
    value !== null &&
    'program' in value &&
    typeof value.program === 'string' &&
    'args' in value &&
    Array.isArray(value.args) &&
    value.args.every((arg) => typeof arg === 'string')
  );
}

export function hasProjectBuildConfig(config: StoredDeployConfig):
  config is StoredDeployConfig & { project: ProjectConfig; source: SourceConfig; deployment: DeploymentConfig } {
  return Boolean(
    config.project.directory &&
      config.project.artifactDirectory &&
      isCommandSpec(config.project.build),
  );
}

/**
 * 各项目类型的默认构建模板：切换类型时用于预填构建命令、产物目录和必需文件，
 * 依赖安装命令与包管理器沿用配置中的现有值。
 */
export const PROJECT_TYPE_PRESETS: Record<ProjectType, {
  label: string;
  build: CommandSpec;
  artifactDirectory: string;
  requiredFiles: string[];
}> = {
  web: {
    label: 'Web 前端站点',
    build: { program: 'npm', args: ['run', 'build'] },
    artifactDirectory: 'build',
    requiredFiles: ['index.html'],
  },
  nextjs: {
    label: 'Next.js',
    build: { program: 'npm', args: ['run', 'build'] },
    // 类型模板默认 standalone 形态；静态导出模板由 applyNextjsOutputMode 应用。
    artifactDirectory: '.next',
    requiredFiles: ['server.js'],
  },
  reactNative: {
    label: 'React Native（APK）',
    build: { program: 'gradlew', args: ['assembleRelease'], cwd: 'android' },
    artifactDirectory: 'android/app/build/outputs/apk/release',
    requiredFiles: ['app-release.apk'],
  },
};

/** Next.js 两种输出形态的产物模板；构建命令与 PROJECT_TYPE_PRESETS.nextjs 相同。 */
export const NEXTJS_OUTPUT_PRESETS: Record<NextjsOutputMode, {
  label: string;
  artifactDirectory: string;
  requiredFiles: string[];
}> = {
  standalone: {
    label: 'standalone（Node 服务）',
    artifactDirectory: '.next',
    requiredFiles: ['server.js'],
  },
  staticExport: {
    label: "静态导出（output: 'export'）",
    artifactDirectory: 'out',
    requiredFiles: ['index.html'],
  },
};

/** nextOutputMode 的解析规则：仅 nextjs 类型生效，缺省为 standalone。 */
export function resolveNextjsOutputMode(
  project: Pick<ProjectConfig, 'type' | 'nextOutputMode'>,
): NextjsOutputMode {
  return project.type === 'nextjs' ? (project.nextOutputMode || 'standalone') : 'standalone';
}

/**
 * 将项目配置切换为指定类型：type、构建命令、产物目录、必需文件应用模板，
 * 其余字段（目录、包管理器、安装命令等）保持不变。
 */
export function applyProjectTypePreset(
  project: ProjectConfig,
  type: ProjectType,
): ProjectConfig {
  const preset = PROJECT_TYPE_PRESETS[type];
  return {
    ...project,
    type,
    nextOutputMode: type === 'nextjs' ? 'standalone' : undefined,
    build: structuredClone(preset.build),
    artifactDirectory: preset.artifactDirectory,
    requiredFiles: [...preset.requiredFiles],
  };
}

/** 切换 Next.js 输出模式：更新产物目录和必需文件，构建命令保持 npm run build。 */
export function applyNextjsOutputMode(
  project: ProjectConfig,
  mode: NextjsOutputMode,
): ProjectConfig {
  const preset = NEXTJS_OUTPUT_PRESETS[mode];
  return {
    ...project,
    nextOutputMode: mode,
    artifactDirectory: preset.artifactDirectory,
    requiredFiles: [...preset.requiredFiles],
  };
}
