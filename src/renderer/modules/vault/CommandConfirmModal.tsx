import { useState } from 'react';
import type { PublicProjectRecord } from '../../../shared/project-types';
import type { PublicVaultEntry } from '../../../shared/vault-types';
import { trapModalTab } from '../../components/modal-behavior';

interface CommandConfirmModalProps {
  entry: PublicVaultEntry;
  projects: PublicProjectRecord[];
  onCancel: () => void;
  /** projectId：cwdScope=project 且条目未绑定项目时由用户在弹窗内选定。 */
  onConfirm: (projectId: string | undefined) => void;
}

/**
 * 结构化命令执行确认：展示完整程序/参数/工作目录，绝不静默后台执行。
 * global + cwdScope=project 时必须先选定目标项目目录。
 */
export function CommandConfirmModal({ entry, projects, onCancel, onConfirm }: CommandConfirmModalProps): JSX.Element | null {
  const [selectedProjectId, setSelectedProjectId] = useState<string>(() => {
    if (entry.kind !== 'command') return '';
    const bound = entry.projectId ? projects.find((item) => item.id === entry.projectId) : undefined;
    return bound?.id ?? projects.find((item) => !item.pendingDirectory)?.id ?? '';
  });
  if (entry.kind !== 'command') return null;

  const boundProject = entry.projectId ? projects.find((item) => item.id === entry.projectId) : undefined;
  const selectedProject = projects.find((item) => item.id === selectedProjectId);
  const cwd = entry.cwdScope === 'custom'
    ? entry.customCwd || ''
    : (boundProject ?? selectedProject)?.directory ?? '';
  const needsSelection = entry.cwdScope === 'project' && !entry.projectId;
  const canRun = Boolean(cwd.trim());

  return (
    <div className="modal-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) onCancel(); }} onKeyDown={(event) => { if (event.key === 'Escape') onCancel(); trapModalTab(event); }}>
      <section className="modal-card" role="dialog" aria-modal="true" aria-label="在外部终端执行命令">
        <div className="card-heading">
          <div><span className="eyebrow">RUN</span><h2>在外部终端执行命令</h2></div>
        </div>
        <p className="modal-hint">命令将在可见的外部终端窗口中执行（绝不后台静默运行）。请核对完整命令与工作目录后确认。</p>
        {needsSelection && (
          <label className="field modal-field">
            <span className="field-label">选择目标项目</span>
            <select aria-label="选择目标项目" value={selectedProjectId} onChange={(event) => setSelectedProjectId(event.target.value)}>
              {projects.map((project) => (
                <option key={project.id} value={project.id} disabled={project.pendingDirectory}>
                  {project.name}{project.pendingDirectory ? '（待绑定目录）' : ` · ${project.directory}`}
                </option>
              ))}
            </select>
          </label>
        )}
        <div className="conflict-item">
          <span className="conflict-label">命令预览</span>
          <code className="vault-plain">{entry.program} {entry.args.join(' ')}</code>
          <span className="conflict-meta">工作目录：{cwd || '（待补全，无法执行）'}</span>
        </div>
        <div className="action-row modal-actions">
          <button type="button" className="button secondary" onClick={onCancel}>取消</button>
          <button type="button" className="button primary" disabled={!canRun} onClick={() => onConfirm(needsSelection ? selectedProjectId || undefined : entry.projectId)}>确认执行</button>
        </div>
      </section>
    </div>
  );
}
