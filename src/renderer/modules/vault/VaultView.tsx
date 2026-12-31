import { useCallback, useEffect, useState } from 'react';
import type { PublicProjectRecord } from '../../../shared/project-types';
import type { PublicVaultEntry, VaultKind } from '../../../shared/vault-types';
import type { Notice } from '../../notice';
import { VaultEntryModal } from './VaultEntryModal';
import { CommandConfirmModal } from './CommandConfirmModal';

export interface VaultViewProps {
  onNotice: (kind: Notice['kind'], text: string) => void;
}

const KIND_LABEL: Record<VaultKind, string> = { link: '链接', credential: '凭证', command: '命令', snippet: '片段' };

/** 环境与片段：双作用域筛选，凭证默认打码，命令走确认预览后在可见外部终端执行。 */
export function VaultView({ onNotice }: VaultViewProps): JSX.Element {
  const [entries, setEntries] = useState<PublicVaultEntry[]>([]);
  const [projects, setProjects] = useState<PublicProjectRecord[]>([]);
  const [scopeFilter, setScopeFilter] = useState<'all' | 'global' | 'project'>('all');
  const [kindFilter, setKindFilter] = useState<VaultKind | 'all'>('all');
  const [revealed, setRevealed] = useState<{ id: string; secret: string; fields?: Record<string, string> } | undefined>();
  const [commandPreview, setCommandPreview] = useState<PublicVaultEntry | undefined>();
  const [editorOpen, setEditorOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | undefined>();

  const refresh = useCallback(async (): Promise<void> => {
    setEntries(await window.feDeployer.vault.list().catch(() => []));
    setProjects(await window.feDeployer.projects.list().catch(() => []));
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const filtered = entries.filter((entry) => {
    if (scopeFilter === 'global' && entry.scope !== 'global') return false;
    if (scopeFilter === 'project' && entry.scope !== 'project') return false;
    if (kindFilter !== 'all' && entry.kind !== kindFilter) return false;
    return true;
  });

  const copySecret = async (entry: PublicVaultEntry): Promise<void> => {
    const result = await window.feDeployer.vault.copySecret(entry.id);
    onNotice(result.ok ? 'success' : 'error', result.ok
      ? `已复制到剪贴板，${result.clearedAfterSeconds ?? 0} 秒后自动清空（仅当剪贴板未被其他内容占用时）`
      : result.message || '复制失败');
  };

  const revealSecret = async (entry: PublicVaultEntry): Promise<void> => {
    try {
      const revealed = await window.feDeployer.vault.revealSecret(entry.id);
      setRevealed({ id: entry.id, secret: revealed.secret ?? '', fields: revealed.fields });
      window.setTimeout(() => setRevealed(undefined), 10_000);
    } catch (error) {
      onNotice('error', error instanceof Error ? error.message : String(error));
    }
  };

  const runCommand = async (projectId: string | undefined): Promise<void> => {
    const entry = commandPreview;
    if (!entry || entry.kind !== 'command') return;
    const result = await window.feDeployer.vault.runCommand({ entryId: entry.id, projectId, confirmed: true });
    onNotice(result.ok ? 'success' : 'error', result.ok ? `已在可见外部终端执行，工作目录：${result.cwd ?? ''}` : result.message || '执行失败');
    setCommandPreview(undefined);
  };

  const deleteEntry = async (entry: PublicVaultEntry): Promise<void> => {
    try {
      await window.feDeployer.vault.delete(entry.id);
      await refresh();
      onNotice('success', '条目已删除');
    } catch (error) {
      onNotice('error', error instanceof Error ? error.message : String(error));
    }
  };

  return (
    <div className="vault-view">
      <header className="projects-toolbar">
        <div>
          <span className="eyebrow">VAULT</span>
          <h2>环境与片段</h2>
          <p className="projects-subtitle">环境入口、加密凭证与常用命令片段；敏感值默认打码，密文永不离开主进程。</p>
        </div>
        <div className="action-row">
          <select aria-label="作用域筛选" value={scopeFilter} onChange={(event) => setScopeFilter(event.target.value as typeof scopeFilter)}>
            <option value="all">全部作用域</option>
            <option value="global">全局</option>
            <option value="project">项目级</option>
          </select>
          <select aria-label="类型筛选" value={kindFilter} onChange={(event) => setKindFilter(event.target.value as VaultKind | 'all')}>
            <option value="all">全部类型</option>
            <option value="link">链接</option>
            <option value="credential">凭证</option>
            <option value="command">命令</option>
            <option value="snippet">片段</option>
          </select>
          <button type="button" className="button primary" onClick={() => { setEditingId(undefined); setEditorOpen(true); }}>新建条目</button>
        </div>
      </header>

      {filtered.length === 0 && <div className="workbench-empty" role="status">
        <h2>还没有条目</h2>
        <p>添加测试环境链接、账号凭证、常用命令或代码片段；凭证经系统级加密保存，导出分享时自动剥离。</p>
      </div>}

      <div className="projects-list">
        {filtered.map((entry) => (
          <section key={entry.id} className="card project-card-item" aria-label={entry.title}>
            <div className="project-card-head">
              <div>
                <h3>{entry.title}</h3>
                <div className="project-directory">{KIND_LABEL[entry.kind]} · {entry.scope === 'project' ? `项目级${entry.projectId ? `（${projects.find((item) => item.id === entry.projectId)?.name || entry.projectId}）` : ''}` : '全局'}</div>
              </div>
              <div className="action-row">
                {entry.kind === 'link' && <button type="button" className="button primary" onClick={() => { void window.feDeployer.workbench.openExternalUrl(entry.url); }}>打开链接</button>}
                {entry.kind === 'credential' && (
                  <>
                    <button type="button" className="button secondary" onClick={() => void copySecret(entry)}>复制密文</button>
                    <button type="button" className="button secondary" onClick={() => void revealSecret(entry)}>临时显示</button>
                  </>
                )}
                {entry.kind === 'command' && <button type="button" className="button primary" onClick={() => setCommandPreview(entry)}>执行</button>}
                {entry.kind === 'snippet' && <button type="button" className="button secondary" onClick={() => { void navigator.clipboard.writeText(entry.content); onNotice('success', '片段已复制'); }}>复制片段</button>}
                <button type="button" className="button secondary" onClick={() => { setEditingId(entry.id); setEditorOpen(true); }}>编辑</button>
                <button type="button" className="button danger" onClick={() => void deleteEntry(entry)}>删除</button>
              </div>
            </div>
            <div className="vault-entry-body">
              {entry.kind === 'link' && <code>{entry.url}</code>}
              {entry.kind === 'credential' && (
                <div className="vault-credential">
                  <span>账号：{entry.username || '—'}</span>
                  <span>密文：{revealed?.id === entry.id ? <code className="vault-plain">{revealed.secret || '（未保存密文）'}{revealed.fields ? ` · ${Object.entries(revealed.fields).map(([key, value]) => `${key}=${value}`).join(' · ')}` : ''}</code> : <span className="vault-mask" aria-label="已打码">••••••••</span>}</span>
                  {revealed?.id === entry.id && <span className="hint">明文 10 秒后自动隐藏；复制请用「复制密文」走自动清空守卫。</span>}
                </div>
              )}
              {entry.kind === 'command' && <code>{entry.program} {entry.args.join(' ')} · 工作目录：{entry.cwdScope === 'custom' ? entry.customCwd || '（待补全）' : '所选项目目录'}</code>}
              {entry.kind === 'snippet' && <pre className="vault-snippet">{entry.content}</pre>}
            </div>
          </section>
        ))}
      </div>

      {commandPreview && commandPreview.kind === 'command' && <CommandConfirmModal
        entry={commandPreview}
        projects={projects}
        onCancel={() => setCommandPreview(undefined)}
        onConfirm={(projectId) => void runCommand(projectId)}
      />}

      {editorOpen && <VaultEntryModal
        entry={editingId ? entries.find((item) => item.id === editingId) : undefined}
        projects={projects}
        onClose={() => setEditorOpen(false)}
        onSaved={async () => { setEditorOpen(false); await refresh(); onNotice('success', '已保存'); }}
        onNotice={onNotice}
      />}
    </div>
  );
}
