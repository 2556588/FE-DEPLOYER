import { useState } from 'react';
import type { PublicProjectRecord } from '../../../shared/project-types';
import type { PublicVaultEntry, VaultEntryInput, VaultKind } from '../../../shared/vault-types';
import type { Notice } from '../../notice';
import { trapModalTab } from '../../components/modal-behavior';

interface VaultEntryModalProps {
  /** 编辑现有条目；缺省为新建。 */
  entry?: PublicVaultEntry;
  projects: PublicProjectRecord[];
  onClose: () => void;
  onSaved: () => void | Promise<void>;
  onNotice: (kind: Notice['kind'], text: string) => void;
}

/** 条目新建/编辑弹窗：链接 / 凭证（明文密文主进程内即刻加密）/ 命令 / 片段。 */
export function VaultEntryModal({ entry, projects, onClose, onSaved, onNotice }: VaultEntryModalProps): JSX.Element {
  const [kind, setKind] = useState<VaultKind>(entry?.kind ?? 'link');
  const [scope, setScope] = useState<'global' | 'project'>(entry?.scope ?? 'global');
  const [projectId, setProjectId] = useState<string>(entry?.projectId ?? projects[0]?.id ?? '');
  const [title, setTitle] = useState(entry?.title ?? '');
  const [group, setGroup] = useState(entry?.group ?? '');
  const [url, setUrl] = useState(entry?.kind === 'link' || entry?.kind === 'credential' ? entry.url ?? '' : '');
  const [envLabel, setEnvLabel] = useState(entry && (entry.kind === 'link' || entry.kind === 'credential') ? entry.envLabel ?? '' : '');
  const [username, setUsername] = useState(entry?.kind === 'credential' ? entry.username ?? '' : '');
  const [secret, setSecret] = useState('');
  const [program, setProgram] = useState(entry?.kind === 'command' ? entry.program : '');
  const [argsText, setArgsText] = useState(entry?.kind === 'command' ? entry.args.join(' ') : '');
  const [cwdScope, setCwdScope] = useState<'project' | 'custom'>(entry?.kind === 'command' ? entry.cwdScope : 'project');
  const [customCwd, setCustomCwd] = useState(entry?.kind === 'command' && entry.customCwd ? entry.customCwd : '');
  const [language, setLanguage] = useState(entry?.kind === 'snippet' ? entry.language ?? '' : '');
  const [content, setContent] = useState(entry?.kind === 'snippet' ? entry.content : '');
  const [saving, setSaving] = useState(false);

  const buildInput = (): VaultEntryInput => {
    const base = {
      ...(entry ? { id: entry.id } : {}),
      kind,
      scope,
      ...(scope === 'project' && projectId ? { projectId } : {}),
      ...(group.trim() ? { group: group.trim() } : {}),
      title: title.trim(),
    };
    if (kind === 'link') return { ...base, kind: 'link', url: url.trim(), envLabel: envLabel.trim() || undefined };
    if (kind === 'credential') {
      return {
        ...base,
        kind: 'credential',
        username: username.trim() || undefined,
        url: url.trim() || undefined,
        envLabel: envLabel.trim() || undefined,
        // 明文密文仅在保存动作中传给主进程，即刻加密；编辑留空表示沿用已存密文。
        ...(secret ? { secret } : {}),
      };
    }
    if (kind === 'command') {
      return {
        ...base,
        kind: 'command',
        program: program.trim(),
        args: argsText.trim() ? argsText.trim().split(/\s+/u) : [],
        cwdScope,
        ...(cwdScope === 'custom' && customCwd.trim() ? { customCwd: customCwd.trim() } : {}),
      };
    }
    return { ...base, kind: 'snippet', language: language.trim() || undefined, content };
  };

  const save = async (): Promise<void> => {
    if (!title.trim()) {
      onNotice('warning', '标题不能为空');
      return;
    }
    setSaving(true);
    try {
      await window.feDeployer.vault.save(buildInput());
      await onSaved();
    } catch (error) {
      onNotice('error', error instanceof Error ? error.message : String(error));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="modal-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget && !saving) onClose(); }} onKeyDown={(event) => { if (event.key === 'Escape' && !saving) onClose(); trapModalTab(event); }}>
      <section className="modal-card" role="dialog" aria-modal="true" aria-label={entry ? '编辑条目' : '新建条目'}>
        <div className="card-heading">
          <div><span className="eyebrow">{entry ? 'EDIT' : 'NEW'}</span><h2>{entry ? '编辑条目' : '新建条目'}</h2></div>
        </div>
        <div className="bundle-section">
          <Fieldish label="类型">
            <select aria-label="类型" value={kind} onChange={(event) => setKind(event.target.value as VaultKind)}>
              <option value="link">链接</option>
              <option value="credential">凭证</option>
              <option value="command">命令</option>
              <option value="snippet">片段</option>
            </select>
          </Fieldish>
          <Fieldish label="作用域">
            <select aria-label="作用域" value={scope} onChange={(event) => setScope(event.target.value as 'global' | 'project')}>
              <option value="global">全局</option>
              <option value="project">项目级</option>
            </select>
          </Fieldish>
          {scope === 'project' && (
            <Fieldish label="所属项目">
              <select aria-label="所属项目" value={projectId} onChange={(event) => setProjectId(event.target.value)}>
                {projects.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}
              </select>
            </Fieldish>
          )}
          <Fieldish label="标题">
            <input aria-label="标题" value={title} onChange={(event) => setTitle(event.target.value)} />
          </Fieldish>
          <Fieldish label="分组（可选）">
            <input aria-label="分组" placeholder="开发 / 测试 / 预发 / 线上 / 文档" value={group} onChange={(event) => setGroup(event.target.value)} />
          </Fieldish>
          {kind === 'link' && (
            <>
              <Fieldish label="链接（仅 http/https）">
                <input aria-label="链接地址" value={url} onChange={(event) => setUrl(event.target.value)} />
              </Fieldish>
              <Fieldish label="环境标签（可选，如 dev / test / prod）">
                <input aria-label="环境标签" value={envLabel} onChange={(event) => setEnvLabel(event.target.value)} />
              </Fieldish>
            </>
          )}
          {kind === 'credential' && (
            <>
              <Fieldish label="用户名">
                <input aria-label="用户名" value={username} onChange={(event) => setUsername(event.target.value)} />
              </Fieldish>
              <Fieldish label="密文（保存后立即加密，永不明文落盘）">
                <input aria-label="密文（保存后立即加密，永不明文落盘）" type="password" value={secret} placeholder={entry?.kind === 'credential' && entry.hasSecret ? '留空沿用已保存密文' : ''} onChange={(event) => setSecret(event.target.value)} />
              </Fieldish>
              <Fieldish label="环境标签（可选）">
                <input aria-label="凭证环境标签" value={envLabel} onChange={(event) => setEnvLabel(event.target.value)} />
              </Fieldish>
            </>
          )}
          {kind === 'command' && (
            <>
              <Fieldish label="程序">
                <input aria-label="程序" value={program} placeholder="npm.cmd" onChange={(event) => setProgram(event.target.value)} />
              </Fieldish>
              <Fieldish label="参数（空格分隔）">
                <input aria-label="命令参数" value={argsText} placeholder="run dev" onChange={(event) => setArgsText(event.target.value)} />
              </Fieldish>
              <Fieldish label="工作目录">
                <select aria-label="工作目录作用域" value={cwdScope} onChange={(event) => setCwdScope(event.target.value as 'project' | 'custom')}>
                  <option value="project">执行时选定项目目录</option>
                  <option value="custom">自定义目录</option>
                </select>
              </Fieldish>
              {cwdScope === 'custom' && (
                <Fieldish label="自定义目录">
                  <input aria-label="自定义目录" value={customCwd} onChange={(event) => setCustomCwd(event.target.value)} />
                </Fieldish>
              )}
            </>
          )}
          {kind === 'snippet' && (
            <>
              <Fieldish label="语言（可选）">
                <input aria-label="语言" value={language} onChange={(event) => setLanguage(event.target.value)} />
              </Fieldish>
              <Fieldish label="内容">
                <textarea rows={5} aria-label="片段内容" value={content} onChange={(event) => setContent(event.target.value)} />
              </Fieldish>
            </>
          )}
        </div>
        <div className="action-row modal-actions">
          <button type="button" className="button secondary" disabled={saving} onClick={onClose}>取消</button>
          <button type="button" className="button primary" disabled={saving} onClick={() => void save()}>{saving ? '保存中…' : '保存'}</button>
        </div>
      </section>
    </div>
  );
}

function Fieldish({ label, children }: { label: string; children: React.ReactNode }): JSX.Element {
  return <label className="field modal-field"><span className="field-label">{label}</span>{children}</label>;
}
