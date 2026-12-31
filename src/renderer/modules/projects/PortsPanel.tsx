import { useEffect } from 'react';
import type { ListeningPortInfo } from '../../../shared/module-types';
import { trapModalTab } from '../../components/modal-behavior';

interface PortsPanelProps {
  ports: ListeningPortInfo[] | undefined;
  onLoad: () => void | Promise<void>;
  onKill: (pid: number) => void | Promise<void>;
  onClose: () => void;
}

/** 本机端口占用面板：列出 TCP LISTENING 端口，非托管进程可确认后终止进程树。 */
export function PortsPanel({ ports, onLoad, onKill, onClose }: PortsPanelProps): JSX.Element {
  // 仅挂载时加载一次；onLoad 由父组件每次渲染重建，不能作为依赖（否则无限重渲染）。
  useEffect(() => { void onLoad(); }, []);

  return (
    <div className="modal-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }} onKeyDown={(event) => { if (event.key === 'Escape') onClose(); trapModalTab(event); }}>
      <section className="modal-card" role="dialog" aria-modal="true" aria-label="本机端口占用">
        <div className="card-heading">
          <div><span className="eyebrow">PORTS</span><h2>本机端口占用</h2></div>
          <button type="button" className="button secondary" onClick={() => void onLoad()}>重新加载</button>
        </div>
        <p className="modal-hint">仅展示 TCP LISTENING；终止进程树用于释放被外部进程占用的端口，操作前请确认不是系统关键进程。</p>
        {ports === undefined && <div className="log-empty">正在读取…</div>}
        {ports?.length === 0 && <div className="log-empty">当前没有任何 TCP 监听端口。</div>}
        {ports && ports.length > 0 && (
          <table className="ports-table">
            <thead><tr><th>地址</th><th>端口</th><th>PID</th><th>操作</th></tr></thead>
            <tbody>
              {ports.map((item) => (
                <tr key={`${item.address}:${item.port}:${item.pid}`}>
                  <td>{item.address}</td>
                  <td>{item.port}</td>
                  <td>{item.pid}</td>
                  <td><button type="button" className="button danger" onClick={() => void onKill(item.pid)}>终止进程 {item.pid}</button></td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        <div className="action-row modal-actions">
          <button type="button" className="button secondary" onClick={onClose}>关闭</button>
        </div>
      </section>
    </div>
  );
}
