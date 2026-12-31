import type {
  DashboardConfigCard,
  DashboardOverview,
  DashboardRemoteRefreshResult,
} from '../../shared/dashboard-types';
import { dashboardRemoteKeyOf } from '../../shared/dashboard-types';
import type { BranchMonitorStatus, DeploymentResult } from '../../shared/config-types';

const STATUS_LABEL: Record<DeploymentResult['status'], string> = {
  success: '成功',
  failed: '失败',
  rolledBack: '已回滚',
  partialSuccess: '部分成功',
  cancelled: '已取消',
  uncertain: '结果未知',
};

const MONITOR_PHASE_META: Record<BranchMonitorStatus['phase'], { label: string; tone: 'ok' | 'error' | 'warn' | 'neutral' }> = {
  idle: { label: '监听中', tone: 'ok' },
  checking: { label: '检查中', tone: 'neutral' },
  updateAvailable: { label: '待发布', tone: 'warn' },
  deploying: { label: '发布中', tone: 'neutral' },
  error: { label: '检查失败', tone: 'error' },
};

/** remoteStates：环境行键 → 最近一次远程读取结果；缺省表示「未读取」。 */
export type OverviewRemoteStates = Record<string, DashboardRemoteRefreshResult | undefined>;

function shortSha(commit: string | undefined): string {
  return commit && commit.length >= 7 ? commit.slice(0, 7) : commit || '';
}

function formatTime(value: string | undefined): string {
  if (!value) return '';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

function MonitorPill({ monitor }: { monitor?: BranchMonitorStatus }): JSX.Element | null {
  if (!monitor) return <span className="overview-pill muted">监听未开启</span>;
  const meta = MONITOR_PHASE_META[monitor.phase];
  const label = monitor.phase === 'updateAvailable'
    ? `待发布 ${monitor.commits.length} 条提交`
    : meta.label;
  return <span className={`overview-pill ${meta.tone}`} title={monitor.lastError || undefined}>{label}</span>;
}

function RemoteVersionCell({ state }: { state: DashboardRemoteRefreshResult | undefined }): JSX.Element {
  if (!state) return <span className="overview-muted">未读取</span>;
  if (state.status === 'checking') return <span className="overview-muted">读取中…</span>;
  if (state.status === 'error') return <span className="overview-error" title={state.error}>{state.error || '读取失败'}</span>;
  const current = state.current;
  if (!current) return <span className="overview-muted">无版本记录（尚未发布过或指针缺失）</span>;
  const parts = [
    current.releaseId,
    shortSha(current.commit),
    formatTime(current.deployedAt),
  ].filter(Boolean);
  return <span className="overview-version" title={current.releaseNotes || undefined}>{parts.join(' · ')}</span>;
}

function LastDeployCell({ row }: { row: DashboardConfigCard['environments'][number] }): JSX.Element {
  const record = row.lastDeploy;
  if (!record) return <span className="overview-muted">无记录</span>;
  const parts = [
    formatTime(record.recordedAt),
    STATUS_LABEL[record.status],
    shortSha(record.commit),
  ].filter(Boolean);
  return <span className="overview-version">{parts.join(' · ')}</span>;
}

export function OverviewView({ overview, loading, refreshing, remoteStates, onRefresh, onOpenConfig, onBack }: {
  overview: DashboardOverview | undefined;
  loading: boolean;
  refreshing: boolean;
  remoteStates: OverviewRemoteStates;
  onRefresh: () => void;
  onOpenConfig: (configId: string) => void;
  onBack: () => void;
}): JSX.Element {
  const cards = overview?.configs ?? [];
  return <main className="overview-view" aria-label="发布总览">
    <div className="overview-header">
      <div>
        <span className="eyebrow">OVERVIEW</span>
        <h2>发布总览</h2>
        <p className="overview-subtitle">
          全部配置的线上版本、最近发布与远端分支监听状态。
          {overview?.generatedAt ? `生成于 ${formatTime(overview.generatedAt)}；` : ''}
          线上版本需点击「刷新线上版本」按需读取（只读 SSH）。
        </p>
      </div>
      <div className="overview-actions">
        <button type="button" className="button secondary" onClick={onBack}>返回工作台</button>
        <button type="button" className="button primary" disabled={refreshing || loading} onClick={onRefresh}>
          {refreshing ? '正在读取…' : '刷新线上版本'}
        </button>
      </div>
    </div>
    {loading && <div className="loading preview-loading"><span className="loading-spinner" aria-hidden="true" /><span>正在读取配置与发布记录…</span></div>}
    {!loading && cards.map((card) => <section className="card overview-card" key={card.configId}>
      <div className="overview-card-heading">
        <div className="overview-card-title">
          <h3>{card.displayName}</h3>
          {!card.valid && <span className="overview-pill error">配置无效</span>}
          <MonitorPill monitor={card.monitor} />
        </div>
        <button type="button" className="text-button" onClick={() => onOpenConfig(card.configId)}>打开配置</button>
      </div>
      {!card.valid && card.validationErrors.length > 0 && <p className="overview-error">{card.validationErrors.join('；')}</p>}
      {card.environments.length > 0 ? <table className="overview-table">
        <thead>
          <tr><th scope="col">环境</th><th scope="col">服务器</th><th scope="col">线上版本</th><th scope="col">最近发布</th></tr>
        </thead>
        <tbody>
          {card.environments.map((row) => (
            <tr key={row.environmentId}>
              <td>{row.environmentName}</td>
              <td>
                <div className="overview-server">{row.host}:{row.port}</div>
                <div className="overview-muted">{row.remotePath}</div>
              </td>
              <td><RemoteVersionCell state={remoteStates[dashboardRemoteKeyOf({ configId: card.configId, environmentId: row.environmentId })]} /></td>
              <td><LastDeployCell row={row} /></td>
            </tr>
          ))}
        </tbody>
      </table> : <p className="overview-muted">没有可展示的环境行（配置无效或读取失败）。</p>}
    </section>)}
    {!loading && cards.length === 0 && <p className="overview-muted">还没有发布配置，先回到工作台新增一个。</p>}
  </main>;
}
