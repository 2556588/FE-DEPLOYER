import { z } from 'zod';
import type {
  CommandSpec,
  DeploymentConfig,
  DeploymentStrategy,
  ProjectConfig,
  SourceConfig,
  StoredDeployConfig,
} from './config-types';

export const CURRENT_CONFIG_SCHEMA_VERSION = 2;
export const MIN_SUPPORTED_CONFIG_SCHEMA_VERSION = 1;

const commandSchema = z.object({
  program: z.string().min(1),
  args: z.array(z.string()),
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
  dependencyInstallPolicy: z.enum(['always', 'ifMissing', 'ifLockChanged']).default('always'),
  allowTemporaryChange: z.boolean().default(true),
  includeUncommittedChanges: z.boolean().default(false),
  submodules: z.boolean().default(false),
  allowedRefs: z.array(z.string()).optional(),
}).strip();

const projectSchema = z.object({
  directory: z.string().default(''),
  packageManager: z.enum(['auto', 'npm', 'pnpm', 'yarn', 'bun']).default('auto'),
  installDependencies: z.boolean().default(true),
  install: commandSchema.default({ program: 'npm', args: ['ci'] }),
  build: commandSchema.default({ program: 'npm', args: ['run', 'build'] }),
  artifactDirectory: z.string().default('build'),
  requiredFiles: z.array(z.string()).default(['index.html']),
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
}).passthrough();

const healthCheckSchema = z.object({
  enabled: z.boolean().default(false),
  url: z.string().optional(),
  timeoutMs: z.number().int().positive().default(15000),
  expectedStatus: z.number().int().min(100).max(599).default(200),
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
    directory: '',
    packageManager: 'auto',
    installDependencies: true,
    install: { program: 'npm', args: ['ci'] },
    build: { program: 'npm', args: ['run', 'build'] },
    artifactDirectory: 'build',
    requiredFiles: ['index.html'],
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
