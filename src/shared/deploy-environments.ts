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

/** 发布前置必填字段检查：缺失时报告字段路径（发布触发前拦截，待补全状态不可发布）。 */
export function incompleteDeployFields(config: Pick<StoredDeployConfig, 'project' | 'server'>): string[] {
  const missing: string[] = [];
  if (!config.project.directory.trim()) missing.push('project.directory');
  if (!config.server.host.trim()) missing.push('server.host');
  if (!config.server.username.trim()) missing.push('server.username');
  if (!config.server.remotePath.trim()) missing.push('server.remotePath');
  return missing;
}

/**
 * 环境定义的结构校验：id/name 唯一，host+port+remotePath 不得完全相同
 * （完全相同会导致两个环境发布互相覆盖且 current 指针串台）。保存配置时调用。
 */
export function validateEnvironmentDefinitions(config: StoredDeployConfig): void {  const environments = config.environments ?? [];
  const seenIds = new Set<string>();
  const seenNames = new Set<string>();
  const endpoints = new Map<string, string>();
  // host 为空 = 待补全状态（导入副本/新建中），无法发布也不构成覆盖风险，跳过端点重复检查。
  if (config.server.host.trim()) endpoints.set(endpointKey(config.server), '默认环境');
  for (const environment of environments) {
    if (seenIds.has(environment.id)) throw new UserFacingError('environment-duplicate', `环境 id「${environment.id}」重复，请保存前修正`);
    seenIds.add(environment.id);
    if (seenNames.has(environment.name)) throw new UserFacingError('environment-duplicate', `环境名称「${environment.name}」重复，请保存前修正`);
    seenNames.add(environment.name);
    if (!environment.server.host.trim()) continue;
    const key = endpointKey(environment.server);
    const owner = endpoints.get(key);
    if (owner) {
      throw new UserFacingError('environment-conflict', `环境「${environment.name}」与${owner}的服务器地址和远程目录完全相同（${environment.server.host}:${environment.server.port}${environment.server.remotePath}），发布会互相覆盖；请修改 remotePath 加以区分`);
    }
    endpoints.set(key, `环境「${environment.name}」`);
  }
}

export interface MonitorEnvironmentOption {
  id: string;
  name: string;
  /** 生效目标分支是否与配置共享目标分支一致（仅一致的环境可被监听发布到）。 */
  monitorable: boolean;
  /** 生效部署配置是否要求输入配置名称二次确认。 */
  requiresDeployConfirm: boolean;
  /** 不可监听时的原因说明。 */
  reason?: string;
}

/**
 * 列出监听发布可选环境：默认环境在前，随后按 environments 定义顺序。
 * 生效分支/引用与共享配置不一致的环境不可勾选（避免盯着一个分支却发布另一个分支的内容）。
 */
export function listMonitorEnvironmentOptions(
  config: Pick<StoredDeployConfig, 'source' | 'deployment' | 'environments'>,
): MonitorEnvironmentOption[] {
  const sharedBranchValid = config.source.refType === 'branch' && config.source.defaultRef.trim().length > 0;
  return listEnvironments(config).map(({ id, name }) => {
    const environment = id === DEFAULT_ENVIRONMENT_ID ? undefined : config.environments?.find((item) => item.id === id);
    const source = environment?.sourceOverrides ? { ...config.source, ...environment.sourceOverrides } : config.source;
    const deployment = environment?.deploymentOverrides ? { ...config.deployment, ...environment.deploymentOverrides } : config.deployment;
    const sameTarget = source.refType === config.source.refType && source.defaultRef === config.source.defaultRef;
    const monitorable = sharedBranchValid && source.refType === 'branch' && sameTarget;
    const reason = monitorable
      ? undefined
      : !sharedBranchValid
        ? '请先设置有效的目标分支'
        : '覆盖了不同的目标分支/引用，不能参与监听';
    return {
      id,
      name,
      monitorable,
      requiresDeployConfirm: Boolean(deployment.requireDeployConfirm),
      ...(reason ? { reason } : {}),
    };
  });
}

/**
 * 保存配置时规整并校验监听目标环境：
 * - 清理不存在的环境 id；
 * - 监听关闭：保留其余有效勾选（空则移除字段）；
 * - 监听开启：缺省回退为默认环境；要求至少一个环境、共享目标分支有效、且所选环境未被覆盖成不同目标分支。
 * 不满足时抛 UserFacingError（由配置保存返回给界面），不静默改动用户的选择。
 */
export function normalizeAndValidateBranchMonitor(config: StoredDeployConfig): void {
  const publishWindow = config.branchMonitor.publishWindow;
  if (publishWindow) {
    const start = parsePublishWindowMinutes(publishWindow.start);
    const end = parsePublishWindowMinutes(publishWindow.end);
    if (start === undefined || end === undefined || start === end) {
      throw new UserFacingError('branch-monitor-window-invalid', '自动发布窗口无效：起止时间需为 HH:mm 且不能相同（支持跨零点，例如 22:00–08:00）');
    }
  }
  const options = listMonitorEnvironmentOptions(config);
  const byId = new Map(options.map((option) => [option.id, option]));
  const raw = config.branchMonitor.environmentIds;
  if (raw === undefined) {
    if (!config.branchMonitor.enabled) return;
    if (config.source.refType !== 'branch' || !config.source.defaultRef.trim()) {
      throw new UserFacingError('branch-monitor-target-invalid', '开启远端更新监听前，请先设置有效的目标分支');
    }
    config.branchMonitor.environmentIds = [DEFAULT_ENVIRONMENT_ID];
    return;
  }
  const cleaned = [...new Set(raw)].filter((id) => byId.has(id));
  if (!config.branchMonitor.enabled) {
    if (cleaned.length) config.branchMonitor.environmentIds = cleaned;
    else delete config.branchMonitor.environmentIds;
    return;
  }
  if (config.source.refType !== 'branch' || !config.source.defaultRef.trim()) {
    throw new UserFacingError('branch-monitor-target-invalid', '开启远端更新监听前，请先设置有效的目标分支');
  }
  if (!cleaned.length) {
    throw new UserFacingError('branch-monitor-env-empty', '开启远端更新监听时至少需要选择一个可监听的目标环境');
  }
  const invalid = cleaned.filter((id) => !byId.get(id)?.monitorable);
  if (invalid.length) {
    const names = invalid.map((id) => {
      const option = byId.get(id)!;
      return `「${option.name}」${option.reason ? `（${option.reason}）` : ''}`;
    });
    throw new UserFacingError(
      'branch-monitor-env-invalid',
      `以下环境无法参与监听：${names.join('、')}；请取消勾选或修改其目标分支覆盖后再保存`,
    );
  }
  config.branchMonitor.environmentIds = cleaned;
}

function endpointKey(server: { host: string; port: number; remotePath: string }): string {
  return `${server.host.trim().toLowerCase()}:${server.port}:${server.remotePath.trim()}`;
}

/** 解析 HH:mm 为当天分钟数；非法格式返回 undefined。 */
export function parsePublishWindowMinutes(value: string): number | undefined {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/u.exec(value.trim());
  if (!match) return undefined;
  return Number(match[1]) * 60 + Number(match[2]);
}

/**
 * 判断当前时间是否落在自动发布窗口内（本机时间；窗口为 [start, end)，支持跨零点）。
 * 起止相同或格式非法时视为全天可发布（保存校验已拦截非法配置，这里只做防御）。
 */
export function isInPublishWindow(publishWindow: { start: string; end: string }, now: Date): boolean {
  const start = parsePublishWindowMinutes(publishWindow.start);
  const end = parsePublishWindowMinutes(publishWindow.end);
  if (start === undefined || end === undefined) return true;
  if (start === end) return true;
  const minute = now.getHours() * 60 + now.getMinutes();
  if (start < end) return minute >= start && minute < end;
  return minute >= start || minute < end;
}

export type { DeployEnvironment };
