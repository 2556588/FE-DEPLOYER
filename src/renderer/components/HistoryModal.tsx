import { useMemo, useState } from 'react';
import type { DeploymentHistoryRecord } from '../../shared/config-types';

export type HistoryDialogState = {
  loading: boolean;
  error?: string;
  records?: DeploymentHistoryRecord[];
};

const UNKNOWN_CONFIG_LABEL = '未知配置（旧版本程序发布）';

const STATUS_META: Record<DeploymentHistoryRecord['status'], { label: string; tone: 'ok' | 'error' | 'warn' | 'neutral' }> = {
  success: { label: '成功', tone: 'ok' },
  failed: { label: '失败', tone: 'error' },
  rolledBack: { label: '已回滚', tone: 'warn' },
  partialSuccess: { label: '部分成功', tone: 'warn' },
  cancelled: { label: '已取消', tone: 'neutral' },
  uncertain: { label: '结果不确定', tone: 'warn' },
};

/** 「仅异常」快捷筛选覆盖的状态：需要人工确认或失败的结果。 */
const PROBLEM_STATUSES: ReadonlySet<DeploymentHistoryRecord['status']> = new Set(['failed', 'partialSuccess', 'uncertain']);

export function HistoryModal({ state, onClose, onRefresh }: {
  state: HistoryDialogState;
  onClose: () => void;
  onRefresh: () => void;
}): JSX.Element {
  const [configFilter, setConfigFilter] = useState('all');
  const [problemsOnly, setProblemsOnly] = useState(false);
  const [expandedId, setExpandedId] = useState('');

  const records = state.records ?? [];
  const configOptions = useMemo(() => {
    const groups = new Map<string, string>();
    for (const record of records) {
      const key = record.configId || 'unknown';
      if (!groups.has(key)) groups.set(key, record.configName || UNKNOWN_CONFIG_LABEL);
    }
    return [...groups.entries()];
  }, [records]);

  const filtered = records.filter((record) => {
    if (configFilter !== 'all' && (record.configId || 'unknown') !== configFilter) return false;
    if (problemsOnly && !PROBLEM_STATUSES.has(record.status)) return false;
    return true;
  });

  return <div className="modal-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }} onKeyDown={(event) => { if (event.key === 'Escape') onClose(); else if (event.key === 'Tab') trapModalTab(event); }}>
    <div className="modal-card modal-wide" role="dialog" aria-modal="true" aria-labelledby="history-dialog-title">
      <div className="card-heading">
        <div><span className="eyebrow">HISTORY</span><h2 id="history-dialog-title">发布历史</h2></div>
      </div>
      {state.loading && <div className="loading preview-loading"><span className="loading-spinner" aria-hidden="true" /><span>正在读取本地发布记录…</span></div>}
      {!state.loading && state.error && <p className="modal-message preview-error">{state.error}</p>}
      {!state.loading && !state.error && <>
        <p className="modal-message">本机保留的最近发布记录（只读，含脱敏后的状态与过程日志；最多 500 条 / 90 天）。远端可回滚的版本请使用「回滚到历史版本」。</p>
        {records.length > 0 && <div className="history-filters">
          <select aria-label="按配置筛选" value={configFilter} onChange={(event) => { setConfigFilter(event.target.value); setExpandedId(''); }}>
            <option value="all">全部配置</option>
            {configOptions.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
          </select>
          <label className="checkbox-row history-filter-toggle">
            <input type="checkbox" checked={problemsOnly} onChange={(event) => { setProblemsOnly(event.target.checked); setExpandedId(''); }} />
            <span>仅看异常（失败 / 部分成功 / 结果不确定）</span>
          </label>
        </div>}
        {filtered.length > 0 && <div className="history-record-list">
          {filtered.map((record) => <HistoryRecordRow key={`${record.sessionId}-${record.recordedAt}`} record={record} expanded={expandedId === `${record.sessionId}-${record.recordedAt}`} onToggle={() => setExpandedId((previous) => previous === `${record.sessionId}-${record.recordedAt}` ? '' : `${record.sessionId}-${record.recordedAt}`)} />)}
        </div>}
        {records.length === 0 && <p className="modal-message">本地还没有发布记录，完成一次发布会在这里保留状态、耗时与过程日志。</p>}
        {records.length > 0 && filtered.length === 0 && <p className="modal-message">没有符合条件的发布记录。</p>}
        <div className="action-row modal-actions">
          <button type="button" className="button secondary" onClick={onRefresh}>刷新</button>
          <button type="button" className="button primary" onClick={onClose}>关闭</button>
        </div>
      </>}
    </div>
  </div>;
}

function HistoryRecordRow({ record, expanded, onToggle }: { record: DeploymentHistoryRecord; expanded: boolean; onToggle: () => void }): JSX.Element {
  const status = STATUS_META[record.status] ?? { label: record.status, tone: 'neutral' as const };
  const recordedAt = new Date(record.recordedAt);
  const duration = totalPhaseMs(record);
  return <div className="history-record">
    <button type="button" className="history-record-summary" aria-expanded={expanded} onClick={onToggle}>
      <span className="history-record-time">{Number.isFinite(recordedAt.getTime()) ? recordedAt.toLocaleString() : record.recordedAt}</span>
      <span className={`history-badge ${status.tone}`}>{status.label}</span>
      <span className="history-record-config">{record.configName || UNKNOWN_CONFIG_LABEL}{record.environmentName ? ` · ${record.environmentName}` : ''}</span>
      <span className="commit-meta">
        {record.branch && <>{record.branch} </>}
        {record.commit && <>commit {record.commit.slice(0, 8)}</>}
      </span>
      <span className="history-record-metrics">
        {duration > 0 && <>{formatDuration(duration)} </>}
        {record.artifact && <>{formatSize(record.artifact.sizeBytes)}</>}
      </span>
    </button>
    {expanded && <div className="history-record-detail">
      <div className="rollback-notes">{record.message || '（无结果信息）'}</div>
      {record.releaseNotes && <div className="rollback-notes">{record.releaseNotes}</div>}
      <div className="commit-meta">
        releaseId {record.releaseId}
        {record.artifact && <> · sha256 {record.artifact.sha256.slice(0, 16)}… · 包 {formatSize(record.artifact.sizeBytes)}</>}
        {record.metrics && Object.keys(record.metrics.phaseMs).length > 0 && <> · {Object.entries(record.metrics.phaseMs).map(([phase, ms]) => `${phase} ${formatDuration(ms ?? 0)}`).join(' / ')}</>}
      </div>
      {record.events?.length
        ? <div className="history-events">{record.events.map((event, index) => <div className="history-event-line" key={`${index}-${event}`}>{event}</div>)}</div>
        : <div className="rollback-notes empty">无过程日志（发布自旧版本程序时未记录）</div>}
    </div>}
  </div>;
}

function totalPhaseMs(record: DeploymentHistoryRecord): number {
  return Object.values(record.metrics?.phaseMs || {}).reduce((total, value) => total + Math.max(0, value ?? 0), 0);
}

function formatDuration(totalMs: number): string {
  if (totalMs <= 0) return '';
  const totalSeconds = Math.floor(totalMs / 1000);
  if (totalSeconds < 60) return `${totalSeconds} 秒`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60) return seconds ? `${minutes} 分 ${seconds} 秒` : `${minutes} 分`;
  return `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分`;
}

function formatSize(bytes?: number): string {
  if (!bytes || bytes <= 0) return '';
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  const mb = bytes / (1024 * 1024);
  if (mb < 1024) return `${mb.toFixed(1)} MB`;
  return `${(mb / 1024).toFixed(2)} GB`;
}

const FOCUSABLE_SELECTOR = 'button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [href]';

function trapModalTab(event: React.KeyboardEvent<HTMLDivElement>): void {
  const container = event.currentTarget;
  const focusable = Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
  if (!focusable.length) return;
  const first = focusable[0] as HTMLElement;
  const last = focusable[focusable.length - 1] as HTMLElement;
  const active = document.activeElement;
  if (event.shiftKey && (active === first || !(active instanceof Node) || !container.contains(active))) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && active === last) {
    event.preventDefault();
    first.focus();
  }
}
