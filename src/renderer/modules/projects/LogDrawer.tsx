import { useEffect, useState } from 'react';
import type { DevServerInstance } from '../../../shared/dev-server-types';
import { trapModalTab } from '../../components/modal-behavior';

interface LogDrawerProps {
  instance: DevServerInstance;
  onClose: () => void;
}

/** 托管服务日志抽屉：1 秒轮询 dev-server:logs（主进程已剥离 ANSI），自动滚到最新。 */
export function LogDrawer({ instance, onClose }: LogDrawerProps): JSX.Element {
  const [lines, setLines] = useState<string[]>([]);

  useEffect(() => {
    let disposed = false;
    const pull = async (): Promise<void> => {
      const logs = await window.feDeployer.devServer.logs(instance.id).catch(() => []);
      if (!disposed) setLines(logs);
    };
    void pull();
    const timer = window.setInterval(() => { void pull(); }, 1000);
    return () => {
      disposed = true;
      window.clearInterval(timer);
    };
  }, [instance.id]);

  return (
    <div className="modal-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }} onKeyDown={(event) => { if (event.key === 'Escape') onClose(); trapModalTab(event); }}>
      <section className="modal-card log-drawer" role="dialog" aria-modal="true" aria-label="托管服务日志">
        <div className="card-heading">
          <div><span className="eyebrow">LOGS</span><h2>{instance.label} · {instance.status}</h2></div>
          {instance.detectedUrl && <span className="config-health-badge credential">{instance.detectedUrl}</span>}
        </div>
        <div className="log-window" role="log" aria-label="托管服务输出">
          {lines.length
            ? lines.map((line, index) => <div className="log-line" key={`${index}-${line}`}>{line}</div>)
            : <div className="log-empty">暂无输出</div>}
        </div>
        <div className="action-row modal-actions">
          <button type="button" className="button secondary" onClick={onClose}>关闭</button>
        </div>
      </section>
    </div>
  );
}
