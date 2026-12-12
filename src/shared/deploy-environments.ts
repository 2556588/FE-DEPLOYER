/**
 * 单配置多环境的运行时解析与校验。
 * 独立于 config-schema：config-schema 会被 verify:config-schema 脚本以原生 ESM 加载，
 * 不能引入除 zod 之外的运行时依赖；本模块则供主进程与渲染层共用。
 */
import type {
  DeployEnvironment,
  ProjectConfig,
  SourceConfig,
  StoredDeployConfig,
} from './config-types';
import { UserFacingError } from './errors';
import { cloneConfig } from './config-schema';

/** 默认环境的标识：顶层 server/deployment/source 充当默认环境。 */
export const DEFAULT_ENVIRONMENT_ID = 'default';

/** 列出全部环境（默认环境在前），用于界面环境选择器。 */
export function listEnvironments(config: Pick<StoredDeployConfig, 'environments'>): Array<{ id: string; name: string }> {
  return [
    { id: DEFAULT_ENVIRONMENT_ID, name: '默认环境' },
    ...(config.environments ?? []).map((environment) => ({ id: environment.id, name: environment.name })),
  ];
}

/**
 * 解析环境并生成运行时配置：server 整体替换为环境的 server，
 * source/deployment 按覆盖项合并（未填字段沿用共享配置）。
 * environmentId 为空或默认环境时原样返回。找不到环境时抛出用户可读错误。
 */
export function resolveEnvironment(config: StoredDeployConfig, environmentId?: string): StoredDeployConfig {
  if (!environmentId || environmentId === DEFAULT_ENVIRONMENT_ID) return config;
  const environment = config.environments?.find((item) => item.id === environmentId);
  if (!environment) {
    throw new UserFacingError('environment-not-found', `找不到环境「${environmentId}」，请保存配置后重试`);
  }
  const resolved = cloneConfig(config);
  resolved.server = structuredClone(environment.server);
  resolved.source = { ...resolved.source, ...(environment.sourceOverrides as Partial<SourceConfig> | undefined) };
  resolved.deployment = { ...resolved.deployment, ...(environment.deploymentOverrides ?? {}) };
  if (resolved.deployment.strategy === 'inplace') {
    resolved.deployment.keepReleases = Math.max(2, resolved.deployment.keepReleases);
  }
  return resolved;
}

/**
 * 发布前安全校验 excludeFiles：路径合法性 + 不得与 requiredFiles 冲突。
 * 在 validateConfig（发布时）调用。
 */
export function validateExcludeFiles(project: ProjectConfig): void {
  const excludeFiles = project.excludeFiles ?? [];
  for (const file of excludeFiles) {
    if (!file.trim()) continue;
    assertSafeExcludePath(file);
  }
  for (const required of project.requiredFiles) {
    const matched = excludeFiles.find((file) => matchesExcludePattern(required, file));
    if (matched) {
      throw new UserFacingError('exclude-conflict', `发布排除文件「${matched}」与产物必需文件「${required}」冲突，会导致远端校验必然失败`);
    }
  }
}

/** 排除匹配：精确相对路径或 * 通配符（* 不匹配 /，不支持跨目录 **）。 */
export function matchesExcludePattern(relativePath: string, pattern: string): boolean {
  const normalizedPath = relativePath.replaceAll('\\', '/').replace(/^\.\//u, '');
  const normalizedPattern = pattern.trim().replaceAll('\\', '/').replace(/^\.\//u, '');
  if (!normalizedPattern) return false;
  const escaped = normalizedPattern.replace(/[.+^${}()|[\]\\]/gu, '\\$&').replace(/\*/gu, '[^/]*');
  return new RegExp(`^${escaped}$`, 'u').test(normalizedPath);
}

function assertSafeExcludePath(value: string): void {
  if (value.includes('..') || /^([a-zA-Z]:)?[\\/]/u.test(value)) {
    throw new UserFacingError('exclude-path-invalid', `发布排除文件必须是产物目录内的相对路径：${value}`);
  }
}

/**
 * 环境定义的结构校验：id/name 唯一，host+port+remotePath 不得完全相同
 * （完全相同会导致两个环境发布互相覆盖且 current 指针串台）。保存配置时调用。
 */
export function validateEnvironmentDefinitions(config: StoredDeployConfig): void {
  const environments = config.environments ?? [];
  const seenIds = new Set<string>();
  const seenNames = new Set<string>();
  const endpoints = new Map<string, string>();
  endpoints.set(endpointKey(config.server), '默认环境');
  for (const environment of environments) {
    if (seenIds.has(environment.id)) throw new UserFacingError('environment-duplicate', `环境 id「${environment.id}」重复，请保存前修正`);
    seenIds.add(environment.id);
    if (seenNames.has(environment.name)) throw new UserFacingError('environment-duplicate', `环境名称「${environment.name}」重复，请保存前修正`);
    seenNames.add(environment.name);
    const key = endpointKey(environment.server);
    const owner = endpoints.get(key);
    if (owner) {
      throw new UserFacingError('environment-conflict', `环境「${environment.name}」与${owner}的服务器地址和远程目录完全相同（${environment.server.host}:${environment.server.port}${environment.server.remotePath}），发布会互相覆盖；请修改 remotePath 加以区分`);
    }
    endpoints.set(key, `环境「${environment.name}」`);
  }
}

function endpointKey(server: { host: string; port: number; remotePath: string }): string {
  return `${server.host.trim().toLowerCase()}:${server.port}:${server.remotePath.trim()}`;
}

export type { DeployEnvironment };
