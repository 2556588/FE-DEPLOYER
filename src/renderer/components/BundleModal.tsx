import { useState } from 'react';
import type { PublicProjectRecord } from '../../shared/project-types';
import type { BundleExportOptions, BundleImportPreview } from '../../shared/bundle-types';
import { trapModalTab } from './modal-behavior';

export type BundleModalTab = 'export' | 'import';

interface BundleModalProps {
  open: boolean;
  initialTab: BundleModalTab;
  projects: PublicProjectRecord[];
  onClose: () => void;
  onNotice: (kind: 'success' | 'error' | 'info' | 'warning', text: string) => void;
  /** 导入完成后刷新数据（如项目/配置列表）。 */
  onImported?: () => void;
}

type ExportState = { running: boolean };
type ImportState = { filePath?: string; preview?: BundleImportPreview; running: boolean };

/** 脱敏导出/导入弹窗：导出走白名单脱敏包（默认剥离全部敏感信息），导入支持 skip / duplicate 策略。 */
export function BundleModal({ open, initialTab, projects, onClose, onNotice, onImported }: BundleModalProps): JSX.Element | null {
  const [tab, setTab] = useState<BundleModalTab>(initialTab);
  const [scope, setScope] = useState<BundleExportOptions['scope']>('all');
  const [selectedProjectIds, setSelectedProjectIds] = useState<string[]>([]);
  const [includeServerInfo, setIncludeServerInfo] = useState(false);
  const [exportState, setExportState] = useState<ExportState>({ running: false });
  const [importState, setImportState] = useState<ImportState>({ running: false });
  const [conflictStrategy, setConflictStrategy] = useState<'skip' | 'duplicate'>('duplicate');

  if (!open) return null;

  const toggleProject = (projectId: string): void => {
    setSelectedProjectIds((current) => current.includes(projectId)
      ? current.filter((item) => item !== projectId)
      : [...current, projectId]);
  };

  const runExport = async (): Promise<void> => {
    if (scope === 'projects' && selectedProjectIds.length === 0) {
      onNotice('warning', '按项目导出前请至少勾选一个项目');
      return;
    }
    setExportState({ running: true });
    try {
      const directory = await window.feDeployer.dialog.chooseDirectory();
      if (!directory) return;
      const { filePath, summary } = await window.feDeployer.bundle.export(
        { scope, projectIds: scope === 'projects' ? selectedProjectIds : undefined, includeServerInfo },
        { directory },
      );
      onNotice('success', `已导出脱敏包：${filePath}（项目 ${summary.projects}、配置 ${summary.deployConfigs}、凭证 ${summary.vaultEntries}；已剥离：${summary.strippedCategories[0]} 等）`);
    } catch (error) {
      onNotice('error', error instanceof Error ? error.message : String(error));
    } finally {
      setExportState({ running: false });
    }
  };

  const chooseImportFile = async (): Promise<void> => {
    const filePath = await window.feDeployer.dialog.chooseFile();
    if (!filePath) return;
    try {
      const preview = await window.feDeployer.bundle.previewImport(filePath);
      setImportState({ filePath, preview, running: false });
    } catch (error) {
      onNotice('error', error instanceof Error ? error.message : String(error));
    }
  };

  const runImport = async (): Promise<void> => {
    const { filePath, preview } = importState;
    if (!filePath || !preview) return;
    setImportState((current) => ({ ...current, running: true }));
    try {
      const result = await window.feDeployer.bundle.import(filePath, { conflictStrategy });
      onNotice('success', `导入完成：新增项目 ${result.imported.projects}、配置 ${result.imported.deployConfigs}、凭证 ${result.imported.vaultEntries}；跳过 ${result.skipped.projects + result.skipped.deployConfigs + result.skipped.vaultEntries} 条。`);
      onImported?.();
      onClose();
    } catch (error) {
      onNotice('error', error instanceof Error ? error.message : String(error));
    } finally {
      setImportState((current) => ({ ...current, running: false }));
    }
  };

  return (
    <div className="modal-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }} onKeyDown={(event) => { if (event.key === 'Escape' && !exportState.running && !importState.running) onClose(); trapModalTab(event); }}>
      <section className="modal-card bundle-modal" role="dialog" aria-modal="true" aria-label="脱敏导出与导入">
        <div className="card-heading">
          <div>
            <span className="eyebrow">SHARE</span>
            <h2>脱敏导出与导入</h2>
          </div>
        </div>
        <div className="bundle-tabs" role="tablist" aria-label="导出或导入">
          <button type="button" role="tab" aria-selected={tab === 'export'} className={tab === 'export' ? 'active' : ''} onClick={() => setTab('export')}>导出脱敏包</button>
          <button type="button" role="tab" aria-selected={tab === 'import'} className={tab === 'import' ? 'active' : ''} onClick={() => setTab('import')}>导入脱敏包</button>
        </div>

        {tab === 'export' && (
          <div className="bundle-section">
            <label className="checkbox-row">
              <input type="radio" name="bundle-scope" checked={scope === 'all'} onChange={() => setScope('all')} />
              <span>导出全部项目与配置</span>
            </label>
            <label className="checkbox-row">
              <input type="radio" name="bundle-scope" checked={scope === 'projects'} onChange={() => setScope('projects')} />
              <span>仅导出选中项目（自动附带关联配置与项目级凭证）</span>
            </label>
            {scope === 'projects' && (
              projects.length === 0
                ? <div className="hint warning-text">还没有纳管的项目；可先在发布配置中一键生成项目。</div>
                : (
                  <ul className="bundle-project-list" aria-label="选择要导出的项目">
                    {projects.map((project) => (
                      <li key={project.id}>
                        <label className="checkbox-row">
                          <input type="checkbox" checked={selectedProjectIds.includes(project.id)} onChange={() => toggleProject(project.id)} />
                          <span>{project.name}{project.pendingDirectory ? '（待绑定目录）' : ''}</span>
                        </label>
                      </li>
                    ))}
                  </ul>
                )
            )}
            <label className="checkbox-row">
              <input type="checkbox" checked={includeServerInfo} onChange={(event) => setIncludeServerInfo(event.target.checked)} />
              <span>团队内网分享：保留非敏感服务器信息（主机/端口/账号/远端路径/健康检查地址/远端重启命令）</span>
            </label>
            <p className="modal-hint">默认一律剥离：全部 SSH 凭据密文、环境变量值（保留键名）、本机路径、主机指纹、Vault 凭证密文。接收方导入后按「待补全」状态重新填写。</p>
            <div className="action-row modal-actions">
              <button type="button" className="button secondary" disabled={exportState.running} onClick={onClose}>关闭</button>
              <button type="button" className="button primary" disabled={exportState.running} onClick={() => void runExport()}>{exportState.running ? '导出中…' : '选择目录并导出'}</button>
            </div>
          </div>
        )}

        {tab === 'import' && (
          <div className="bundle-section">
            <div className="action-row">
              <button type="button" className="button secondary" disabled={importState.running} onClick={() => void chooseImportFile()}>选择导出包文件</button>
              {importState.filePath && <span className="bundle-file-path" title={importState.filePath}>{importState.filePath.split(/[\\/]/).pop()}</span>}
            </div>
            {importState.preview && (
              <>
                <p className="modal-hint">
                  包内含项目 {importState.preview.totals.projects}、发布配置 {importState.preview.totals.deployConfigs}、凭证 {importState.preview.totals.vaultEntries}；
                  与本机冲突：项目 {importState.preview.conflicts.projects}、配置 {importState.preview.conflicts.deployConfigs}、凭证 {importState.preview.conflicts.vaultEntries}。
                </p>
                <Fieldish label="冲突处理">
                  <select aria-label="冲突处理策略" value={conflictStrategy} onChange={(event) => setConflictStrategy(event.target.value as 'skip' | 'duplicate')}>
                    <option value="duplicate">另建副本（重映射引用，绝不覆盖现有数据）</option>
                    <option value="skip">跳过同 id 条目</option>
                  </select>
                </Fieldish>
                <p className="modal-hint">导入的缺项条目（本机路径/服务器信息/凭据）进入「待补全」状态，补全前不可发布。</p>
                <div className="action-row modal-actions">
                  <button type="button" className="button secondary" disabled={importState.running} onClick={onClose}>关闭</button>
                  <button type="button" className="button primary" disabled={importState.running} onClick={() => void runImport()}>{importState.running ? '导入中…' : '确认导入'}</button>
                </div>
              </>
            )}
          </div>
        )}
      </section>
    </div>
  );
}

/** 弹窗内复用的简易字段行（避免依赖 App 内部 Field 组件造成循环）。 */
function Fieldish({ label, children }: { label: string; children: React.ReactNode }): JSX.Element {
  return <label className="field modal-field"><span className="field-label">{label}</span>{children}</label>;
}
