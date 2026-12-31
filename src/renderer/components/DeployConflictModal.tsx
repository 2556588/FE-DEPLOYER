import type { DevServerInstance } from '../../shared/dev-server-types';

interface DeployConflictModalProps {
  conflicts: DevServerInstance[];
  onCancel: () => void;
  /** 先停止再发布（推荐）：等待进程树退出后重新发起发布。 */
  onStopThenPublish: () => void;
  /** 强制继续：忽略冲突直接发布（托管服务仍占用文件时可能失败）。 */
  onForceIgnore: () => void;
}

/** 发布冲突确认弹窗：项目目录存在运行中的托管 Dev Server 时由主进程门禁触发。 */
export function DeployConflictModal({ conflicts, onCancel, onStopThenPublish, onForceIgnore }: DeployConflictModalProps): JSX.Element {
  return (
    <div className="modal-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) onCancel(); }} onKeyDown={(event) => { if (event.key === 'Escape') onCancel(); }}>
      <section className="modal-card" role="dialog" aria-modal="true" aria-label="发布冲突确认">
        <div className="card-heading">
          <div>
            <span className="eyebrow">CONFLICT</span>
            <h2>项目目录有托管服务正在运行</h2>
          </div>
        </div>
        <p className="modal-hint">继续发布可能与运行中的开发服务争用构建产物与文件锁。建议先停止托管服务再发布。</p>
        <ul className="conflict-list">
          {conflicts.map((conflict) => (
            <li key={conflict.id} className="conflict-item">
              <span className="conflict-label">{conflict.label}</span>
              <span className="conflict-meta">{conflict.directory} · {conflict.program} {conflict.args.join(' ')}</span>
            </li>
          ))}
        </ul>
        <div className="action-row modal-actions">
          <button type="button" className="button secondary" onClick={onCancel}>取消</button>
          <button type="button" className="button secondary" onClick={onForceIgnore}>强制继续</button>
          <button type="button" className="button primary" onClick={onStopThenPublish}>先停止再发布（推荐）</button>
        </div>
      </section>
    </div>
  );
}
