/** 发布总览仪表盘（多配置聚合视图）的类型定义。 */
import type {
  BranchMonitorStatus,
  DeploymentHistoryRecord,
  RemoteCurrentDeployment,
} from './config-types';

/** 总览中的一个环境行：默认环境 environmentId 固定为 'default'。 */
export interface DashboardEnvironmentRow {
  environmentId: string;
  environmentName: string;
  host: string;
  port: number;
  remotePath: string;
  /** 已保存主机指纹（读取线上版本的前置条件；未保存时提示先连接一次）。 */
  hasFingerprint: boolean;
  /** 本地发布历史中该环境最近一次发布的脱敏摘要。 */
  lastDeploy?: Pick<DeploymentHistoryRecord, 'recordedAt' | 'status' | 'commit' | 'branch' | 'releaseNotes'>;
}

/** 总览中的一张配置卡片。 */
export interface DashboardConfigCard {
  configId: string;
  displayName: string;
  valid: boolean;
  validationErrors: string[];
  projectDirectory: string;
  defaultRef: string;
  /** 远端分支监听状态（未开启监听的配置为 undefined）。 */
  monitor?: BranchMonitorStatus;
  environments: DashboardEnvironmentRow[];
}

/** dashboard:overview 返回：纯本地聚合（配置 + 历史 + 监听状态），不发起网络请求。 */
export interface DashboardOverview {
  generatedAt: string;
  configs: DashboardConfigCard[];
}

/** 环境行的线上版本读取状态（按 configId + environmentId 定位）。 */
export interface DashboardRemoteKey {
  configId: string;
  environmentId: string;
}

export type DashboardRemoteState = 'idle' | 'checking' | 'ok' | 'error';

/** dashboard:remote-progress 事件载荷，也是 dashboard:refresh-remote 的返回项。 */
export interface DashboardRemoteRefreshResult extends DashboardRemoteKey {
  status: DashboardRemoteState;
  current?: RemoteCurrentDeployment;
  error?: string;
}

/** 渲染层拼接环境行远程状态的键。 */
export function dashboardRemoteKeyOf(key: DashboardRemoteKey): string {
  return `${key.configId}::${key.environmentId}`;
}
