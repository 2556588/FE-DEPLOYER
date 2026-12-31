import { useEffect, useState } from 'react';
import type { PublicProjectRecord, DevCommandPresetInput } from '../../../shared/project-types';
import type { PublicVaultEntry } from '../../../shared/vault-types';
import type { Notice } from '../../notice';
import { DevCommandEditor } from './DevCommandEditor';

interface ProjectDetailProps {
  project: PublicProjectRecord;
  /** 传项目 id：详情内嵌该项目关联的 Vault 条目。 */
  vaultEntriesLinked: string;
  onOpenConfig: (configId: string) => void;
  onSaveCommands: (commands: DevCommandPresetInput[]) => void;
  onNotice: (kind: Notice['kind'], text: string) => void;
}

/** 项目详情：关联发布配置一键跳转、开发命令编辑、关联 Vault 条目。 */
export function ProjectDetail({ project, vaultEntriesLinked, onOpenConfig, onSaveCommands, onNotice }: ProjectDetailProps): JSX.Element {
  const [vaultEntries, setVaultEntries] = useState<PublicVaultEntry[]>([]);

  useEffect(() => {
    let disposed = false;
    void window.feDeployer.vault.list().then((entries) => {
      if (!disposed) setVaultEntries(entries.filter((entry) => entry.scope === 'project' && entry.projectId === vaultEntriesLinked));
    }).catch(() => undefined);
    return () => { disposed = true; };
  }, [vaultEntriesLinked]);

  return (
    <div className="project-detail">
      <div className="project-detail-section">
        <div className="field-label">关联发布配置</div>
        {project.deployConfigIds.length === 0
          ? <span className="hint">未关联；可在发布中心保存包含该目录的配置后自动关联。</span>
          : (
            <div className="project-config-chips">
              {project.deployConfigIds.map((configId) => (
                <button key={configId} type="button" className="button secondary config-chip" onClick={() => onOpenConfig(configId)}>打开配置 {configId} →</button>
              ))}
            </div>
          )}
      </div>
      <div className="project-detail-section">
        <div className="field-label">开发命令预设</div>
        <DevCommandEditor
          presets={project.devCommands.map((preset) => ({ id: preset.id, label: preset.label, program: preset.program, args: preset.args, source: preset.source, isDefault: preset.isDefault }))}
          onSave={(commands) => onSaveCommands(commands)}
          onNotice={onNotice}
        />
      </div>
      <div className="project-detail-section">
        <div className="field-label">关联的 Vault 条目</div>
        {vaultEntries.length === 0
          ? <span className="hint">该项目名下暂无环境入口/凭证/命令片段；可在「环境与片段」模块添加项目级条目。</span>
          : (
            <ul className="project-vault-list">
              {vaultEntries.map((entry) => (
                <li key={entry.id}>{entry.title}{entry.kind === 'link' && ' · 链接'}{entry.kind === 'credential' && ' · 凭证'}{entry.kind === 'command' && ' · 命令'}{entry.kind === 'snippet' && ' · 片段'}</li>
              ))}
            </ul>
          )}
      </div>
    </div>
  );
}
