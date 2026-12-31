/**
 * 发布总览仪表盘：把配置列表、本地发布历史、分支监听状态聚合为总览视图数据。
 * getOverview 是纯本地读取（不发网络请求）；refreshRemote 逐配置逐环境串行
 * 读取远端 current 指针（只读 SSH），单环境失败不影响其余环境。
 */
import type {
  BranchMonitorStatus,
  ConfigSummary,
  DeploymentHistoryRecord,
  RemoteCurrentDeployment,
  StoredDeployConfig,
} from '../../shared/config-types';
import type {
  DashboardConfigCard,
  DashboardEnvironmentRow,
  DashboardOverview,
  DashboardRemoteRefreshResult,
} from '../../shared/dashboard-types';
import { listEnvironments } from '../../shared/deploy-environments';
import { errorMessage } from '../../shared/errors';

export interface DashboardServiceDeps {
  listSummaries(): Promise<ConfigSummary[]>;
  loadConfig(id: string): Promise<StoredDeployConfig>;
  /** 分支监听状态（含 phase / pendingCommit）；读取失败回退空列表。 */
  getMonitorStatuses(): Promise<BranchMonitorStatus[]>;
  /** 本地脱敏发布历史（最多 500 条）。 */
  listHistory(): Promise<DeploymentHistoryRecord[]>;
  /** 只读读取一个环境的远端 current 指针；凭据缺失、指纹未保存或连接失败会抛错。 */
  readRemoteCurrent(configId: string, environmentId: string): Promise<RemoteCurrentDeployment | undefined>;
}

/** 每个配置各环境最近一次本地发布：environmentId（默认环境为 'default'）→ 记录。 */
export function pickLatestDeploymentByEnvironment(history: DeploymentHistoryRecord[]): Map<string, Map<string, DeploymentHistoryRecord>> {
  const latest = new Map<string, Map<string, DeploymentHistoryRecord>>();
  for (const record of history) {
    if (!record.configId) continue;
    let byEnvironment = latest.get(record.configId);
    if (!byEnvironment) {
      byEnvironment = new Map();
      latest.set(record.configId, byEnvironment);
    }
    const environmentId = record.environmentId || 'default';
    const existing = byEnvironment.get(environmentId);
    // 历史列表顺序不保证 newest-first，按 recordedAt（ISO 字符串可直接比较）取最新。
    if (!existing || record.recordedAt > existing.recordedAt) byEnvironment.set(environmentId, record);
  }
  return latest;
}

/** 由已保存配置构建环境行（默认环境在前）；历史摘要截取脱敏展示字段。 */
export function buildEnvironmentRows(
  config: StoredDeployConfig,
  latestByEnvironment: Map<string, DeploymentHistoryRecord> | undefined,
): DashboardEnvironmentRow[] {
  return listEnvironments(config).map(({ id, name }) => {
    const server = id === 'default' ? config.server : config.environments?.find((item) => item.id === id)?.server ?? config.server;
    const record = latestByEnvironment?.get(id);
    return {
      environmentId: id,
      environmentName: name,
      host: server.host,
      port: server.port,
      remotePath: server.remotePath,
      hasFingerprint: Boolean(server.hostFingerprint?.trim()),
      ...(record ? {
        lastDeploy: {
          recordedAt: record.recordedAt,
          status: record.status,
          commit: record.commit,
          branch: record.branch,
          releaseNotes: record.releaseNotes,
        },
      } : {}),
    };
  });
}

export class DashboardService {
  constructor(private readonly deps: DashboardServiceDeps) {}

  /** 纯本地聚合总览数据：配置 + 各环境最近发布 + 监听状态。 */
  async getOverview(): Promise<DashboardOverview> {
    const [summaries, monitorStatuses, history] = await Promise.all([
      this.deps.listSummaries(),
      this.deps.getMonitorStatuses().catch(() => [] as BranchMonitorStatus[]),
      this.deps.listHistory().catch(() => [] as DeploymentHistoryRecord[]),
    ]);
    const latest = pickLatestDeploymentByEnvironment(history);
    const monitorById = new Map(monitorStatuses.map((item) => [item.configId, item]));
    const configs: DashboardConfigCard[] = [];
    for (const summary of summaries) {
      let environments: DashboardEnvironmentRow[] = [];
      // 有效配置才构建环境行；读取失败（如文件损坏）按空环境行处理，卡片仍展示校验错误。
      if (summary.valid) {
        try {
          const stored = await this.deps.loadConfig(summary.id);
          environments = buildEnvironmentRows(stored, latest.get(summary.id));
        } catch {
          environments = [];
        }
      }
      const monitor = monitorById.get(summary.id);
      configs.push({
        configId: summary.id,
        displayName: summary.displayName,
        valid: summary.valid,
        validationErrors: summary.validationErrors,
        projectDirectory: summary.projectDirectory,
        defaultRef: summary.defaultRef,
        ...(monitor ? { monitor } : {}),
        environments,
      });
    }
    return { generatedAt: new Date().toISOString(), configs };
  }

  /**
   * 串行刷新各环境线上版本（只读 SSH）。单环境失败记为该环境 error 并继续；
   * 每个环境开始/结束时通过 onProgress 回报，渲染层逐行更新状态。
   */
  async refreshRemote(onProgress: (result: DashboardRemoteRefreshResult) => void): Promise<DashboardRemoteRefreshResult[]> {
    const overview = await this.getOverview();
    const results: DashboardRemoteRefreshResult[] = [];
    for (const card of overview.configs) {
      for (const row of card.environments) {
        onProgress({ configId: card.configId, environmentId: row.environmentId, status: 'checking' });
        const result = await this.readOne(card.configId, row);
        onProgress(result);
        results.push(result);
      }
    }
    return results;
  }

  private async readOne(
    configId: string,
    row: DashboardEnvironmentRow,
  ): Promise<DashboardRemoteRefreshResult> {
    try {
      if (!row.hasFingerprint) {
        throw new Error('尚未保存主机指纹：请先在配置里连接一次并保存指纹');
      }
      const current = await this.deps.readRemoteCurrent(configId, row.environmentId);
      return { configId, environmentId: row.environmentId, status: 'ok', ...(current ? { current } : {}) };
    } catch (error) {
      return { configId, environmentId: row.environmentId, status: 'error', error: errorMessage(error) };
    }
  }
}
