import { useState } from 'react';
import type { ScanCandidate } from '../../../shared/project-types';
import { trapModalTab } from '../../components/modal-behavior';

interface ScanProjectsModalProps {
  scanning: boolean;
  candidates: ScanCandidate[] | undefined;
  onClose: () => void;
  onAdd: (selected: ScanCandidate[]) => void | Promise<void>;
}

/** 扫描项目目录弹窗：展示扫描根目录下的候选项目，勾选后批量纳管。 */
export function ScanProjectsModal({ scanning, candidates, onClose, onAdd }: ScanProjectsModalProps): JSX.Element {
  const [selected, setSelected] = useState<Set<string>>(new Set());

  const toggle = (directory: string): void => {
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(directory)) next.delete(directory);
      else next.add(directory);
      return next;
    });
  };

  const selectedCandidates = (candidates ?? []).filter((item) => selected.has(item.directory));

  return (
    <div className="modal-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }} onKeyDown={(event) => { if (event.key === 'Escape') onClose(); trapModalTab(event); }}>
      <section className="modal-card" role="dialog" aria-modal="true" aria-label="扫描项目目录">
        <div className="card-heading">
          <div><span className="eyebrow">SCAN</span><h2>扫描项目目录</h2></div>
        </div>
        <p className="modal-hint">按设置的扫描根目录自动发现（深度 2 层，跳过 node_modules/dist 等）；可在应用设置里维护扫描根目录。</p>
        {scanning && <div className="log-empty">正在扫描…</div>}
        {!scanning && candidates?.length === 0 && <div className="log-empty">没有发现候选项目（含 package.json 或 .git 的目录）。请先在应用设置中添加扫描根目录。</div>}
        {candidates && candidates.length > 0 && (
          <ul className="bundle-project-list" aria-label="候选项目">
            {candidates.map((candidate) => (
              <li key={candidate.directory}>
                <label className="checkbox-row">
                  <input type="checkbox" checked={selected.has(candidate.directory)} onChange={() => toggle(candidate.directory)} aria-label={candidate.name} />
                  <span>{candidate.name} · {candidate.directory}{candidate.scripts.length ? ` · scripts: ${candidate.scripts.slice(0, 4).join('/')}` : ''}</span>
                </label>
              </li>
            ))}
          </ul>
        )}
        <div className="action-row modal-actions">
          <button type="button" className="button secondary" onClick={onClose}>关闭</button>
          <button type="button" className="button primary" disabled={selectedCandidates.length === 0} onClick={() => void onAdd(selectedCandidates)}>
            添加选中项目（{selectedCandidates.length}）
          </button>
        </div>
      </section>
    </div>
  );
}
