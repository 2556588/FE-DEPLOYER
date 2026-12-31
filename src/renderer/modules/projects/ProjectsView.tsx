import type { PublicProjectRecord, ScanCandidate, ProjectSuggestion, DevCommandEnvUpdates, ProjectRecordInput } from '../../../shared/project-types';
import type { DevServerInstance } from '../../../shared/dev-server-types';
import type { ListeningPortInfo } from '../../../shared/module-types';
import type { GitStatus } from '../../../shared/config-types';
import type { Notice } from '../../notice';
import { LogDrawer } from './LogDrawer';
import { PortsPanel } from './PortsPanel';
import { ScanProjectsModal } from './ScanProjectsModal';

export interface ProjectsViewProps {
  onOpenConfig: (configId: string) => void;
  onNotice: (kind: Notice['kind'], text: string) => void;
}

export function ProjectsView({ onOpenConfig, onNotice }: ProjectsViewProps): JSX.Element {
  const [projects, setProjects] = useState<PublicProjectRecord[]>([]);
  const [devServers, setDevServers] = useState<DevServerInstance[]>([]);
  const [gitStatuses, setGitStatuses] = useState<Record<string, GitStatus | undefined>>({});
  const [expandedId, setExpandedId] = useState<string | undefined>();
  const [scanOpen, setScanOpen] = useState(false);
  const [scanCandidates, setScanCandidates] = useState<ScanCandidate[] | undefined>();
  const [scanning, setScanning] = useState(false);
  const [suggestions, setSuggestions] = useState<ProjectSuggestion[] | undefined>();
  const [suggesting, setSuggesting] = useState(false);
  const [portsOpen, setPortsOpen] = useState(false);
  const [ports, setPorts] = useState<ListeningPortInfo[] | undefined>();
  const [logDrawer, setLogDrawer] = useState<DevServerInstance | undefined>();

  const notice = onNotice;
  const refreshProjects = useCallback(async (): Promise<void> => {
    setProjects(await window.feDeployer.projects.list().catch(() => []));
  }, []);
  const refreshServers = useCallback(async (): Promise<void> => {
    setDevServers(await window.feDeployer.devServer.list().catch(() => []));
  }, []);
  const refreshGitStatuses = useCallback(async (records: PublicProjectRecord[]): Promise<void> => {
    const next: Record<string, GitStatus | undefined> = {};
    for (const record of records) {
      if (!record.directory) continue;
      next[record.id] = await window.feDeployer.git.status(record.directory).catch(() => undefined);
    }
    setGitStatuses((current) => ({ ...current, ...next }));
  }, []);

  useEffect(() => {
    void refreshProjects().then(() => { void refreshGitStatuses(projects); });
    void refreshServers();
    // 托管服务状态轮询（主进程无推送事件，保持轻量 2 秒轮询）
    const timer = window.setInterval(() => { void refreshServers(); }, 2000);
    return () => window.clearInterval(timer);
  }, []);

  const saveProject = async (input: ProjectRecordInput, envUpdates?: DevCommandEnvUpdates, successText?: string): Promise<void> => {
    try {
      await window.feDeployer.projects.save(input, envUpdates);
      await refreshProjects();
      if (successText) notice('success', successText);
    } catch (error) {
      notice('error', error instanceof Error ? error.message : String(error));
    }
  };

  const refreshStatuses = async (): Promise<void> => {
    await refreshProjects();
    await refreshGitStatuses(projects);
  };

  const runScan = async (): Promise<void> => {
    setScanOpen(true);
    setScanning(true);
    setScanCandidates(undefined);
    try {
      setScanCandidates(await window.feDeployer.projects.scanRoots());
    } catch (error) {
      notice('error', error instanceof Error ? error.message : String(error));
      setScanOpen(false);
    } finally {
      setScanning(false);
    }
  };

  const runSuggest = async (): Promise<void> => {
    setSuggesting(true);
    try {
      const result = await window.feDeployer.projects.suggestFromDeployConfigs();
      if (!result.length) {
        notice('info', '当前发布配置里没有可纳管的目录（或全部已纳管）');
        return;
      }
      setSuggestions(result);
    } catch (error) {
      notice('error', error instanceof Error ? error.message : String(error));
    } finally {
      setSuggesting(false);
    }
  };

  const addManualProject = async (): Promise<void> => {
    const directory = await window.feDeployer.dialog.chooseDirectory();
    if (!directory) return;
    await saveProject({ directory, name: directory.split(/[\\/]/).pop() || '新项目' }, undefined, '项目已纳管');
  };

  const rebindDirectory = async (project: PublicProjectRecord): Promise<void> => {
    const directory = await window.feDeployer.dialog.chooseDirectory();
    if (!directory) return;
    await saveProject({ id: project.id, directory }, undefined, `已重新绑定到 ${directory}`);
  };

  const startServer = async (project: PublicProjectRecord, presetId: string): Promise<void> => {
    const preset = project.devCommands.find((item) => item.id === presetId);
    if (!preset) return;
    try {
      await window.feDeployer.devServer.start({ directory: project.directory, program: preset.program, args: preset.args, label: preset.label, projectId: project.id, presetId: preset.id });
      await refreshServers();
    } catch (error) {
      notice('error', error instanceof Error ? error.message : String(error));
    }
  };

  const stopServer = async (instance: DevServerInstance): Promise<void> => {
    try {
      await window.feDeployer.devServer.stop(instance.id);
      await refreshServers();
    } catch (error) {
      notice('error', error instanceof Error ? error.message : String(error));
    }
  };

  const saveCommands = async (project: PublicProjectRecord, commands: ProjectRecordInput['devCommands']): Promise<void> => {
    await saveProject({ id: project.id, devCommands: commands }, undefined, '开发命令已保存');
  };

  const serversFor = (project: PublicProjectRecord): DevServerInstance[] =>
    devServers.filter((item) => item.projectId === project.id || isSameDirectory(item.directory, project.directory));

  return (
    <div className="projects-view">
      <header className="projects-toolbar">
        <div>
          <span className="eyebrow">PROJECTS</span>
          <h2>项目中心</h2>
          <p className="projects-subtitle">集中管理本地项目、托管 Dev Server 与关联发布配置。</p>
        </div>
        <div className="action-row">
          <button type="button" className="button secondary" onClick={() => void refreshStatuses()}>刷新状态</button>
          <button type="button" className="button secondary" onClick={() => void runScan()}>扫描目录</button>
          <button type="button" className="button secondary" onClick={() => void addManualProject()}>添加项目</button>
          <button type="button" className="button secondary" disabled={suggesting} onClick={() => void runSuggest()}>从现有发布配置一键生成</button>
          <button type="button" className="button secondary" onClick={() => { setPorts(undefined); setPortsOpen(true); }}>端口占用</button>
        </div>
      </header>

      {projects.length === 0 && <div className="workbench-empty" role="status">
        <h2>还没有纳管的项目</h2>
        <p>通过「扫描目录」或「从现有发布配置一键生成」批量纳管；也可以直接「添加项目」。</p>
      </div>}

      <div className="projects-list">
        {projects.map((project) => {
          const status = gitStatuses[project.id];
          const instances = serversFor(project);
          return (
            <section key={project.id} className="card project-card-item" aria-label={project.name}>
              <div className="project-card-head">
                <div>
                  <h3>{project.name}</h3>
                  <div className="project-directory">{project.directory || '（待绑定本机目录）'}</div>
                </div>
                <div className="project-badges">
                  {status?.currentBranch && <span className={`status-pill ${status.dirty ? 'not-ok' : 'ok'}`}>{status.detached ? '分离 HEAD' : status.currentBranch}{status.dirty ? ' · 有变更' : ''}</span>}
                  {status?.dirty && <span className="config-health-badge">工作区有未提交变更</span>}
                  {project.pendingDirectory && <span className="config-health-badge">待绑定目录</span>}
                </div>
                <div className="action-row">
                  {project.pendingDirectory && <button type="button" className="button secondary" onClick={() => void rebindDirectory(project)}>重新绑定目录</button>}
                  <button type="button" className="button secondary" onClick={() => setExpandedId(expandedId === project.id ? undefined : project.id)}>
                    {expandedId === project.id ? '收起详情' : '详情'}
                  </button>
                </div>
              </div>
              <div className="project-config-chips">
                {project.deployConfigIds.length === 0 && <span className="hint">未关联发布配置</span>}
                {project.deployConfigIds.map((configId) => (
                  <button key={configId} type="button" className="button secondary config-chip" onClick={() => onOpenConfig(configId)}>配置 {configId} →</button>
                ))}
              </div>
              <div className="project-dev-commands">
                <div className="field-label">开发命令</div>
                {project.devCommands.length === 0 && <span className="hint">暂无预设；可在详情里添加。</span>}
                {project.devCommands.map((preset) => {
                  const running = instances.find((item) => item.presetId === preset.id && (item.status === 'running' || item.status === 'starting'));
                  return (
                    <div key={preset.id} className="dev-command-row">
                      <span className="dev-command-label">{preset.label}</span>
                      <code className="dev-command-line">{preset.program} {preset.args.join(' ')}</code>
                      {running
                        ? <>
                          <button type="button" className="button warning" onClick={() => void stopServer(running)}>停止 {preset.label}</button>
                          <button type="button" className="button secondary" onClick={() => setLogDrawer(running)}>日志</button>
                        </>
                        : <button type="button" className="button primary" disabled={project.pendingDirectory} onClick={() => void startServer(project, preset.id)}>启动 {preset.label}</button>}
                    </div>
                  );
                })}
              </div>
              {expandedId === project.id && (
                <ProjectDetail
                  project={project}
                  vaultEntriesLinked={project.id}
                  onOpenConfig={onOpenConfig}
                  onSaveCommands={(commands) => void saveCommands(project, commands)}
                  onNotice={notice}
                />
              )}
            </section>
          );
        })}
      </div>

      {scanOpen && <ScanProjectsModal
        scanning={scanning}
        candidates={scanCandidates}
        onClose={() => setScanOpen(false)}
        onAdd={async (selected) => {
          for (const candidate of selected) {
            await saveProject({ directory: candidate.directory, name: candidate.name, deployConfigIds: [] });
          }
          notice('success', `已纳管 ${selected.length} 个项目`);
          setScanOpen(false);
        }}
      />}

      {suggestions && <div className="modal-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) setSuggestions(undefined); }} onKeyDown={(event) => { if (event.key === 'Escape') setSuggestions(undefined); }}>
        <section className="modal-card" role="dialog" aria-modal="true" aria-label="从现有发布配置生成项目">
          <div className="card-heading"><div><span className="eyebrow">IMPORT</span><h2>从现有发布配置生成项目</h2></div></div>
          <p className="modal-hint">按目录合并关联配置并自动发现 package.json scripts；已纳管目录会被跳过。</p>
          <ul className="bundle-project-list">
            {suggestions.filter((item) => !item.alreadyManaged).map((item) => (
              <li key={item.directory}>
                <label className="checkbox-row">
                  <input type="checkbox" defaultChecked data-suggest={item.directory} />
                  <span>{item.name} · {item.directory} · 关联配置 {item.deployConfigIds.join('、')}{item.devScripts.length ? ` · scripts: ${item.devScripts.join('/')}` : ''}</span>
                </label>
              </li>
            ))}
            {suggestions.every((item) => item.alreadyManaged) && <li className="hint">全部目录均已纳管。</li>}
          </ul>
          <div className="action-row modal-actions">
            <button type="button" className="button secondary" onClick={() => setSuggestions(undefined)}>关闭</button>
            <button type="button" className="button primary" onClick={() => {
              const dialog = document.querySelector('[aria-label="从现有发布配置生成项目"]');
              const selected = Array.from(dialog?.querySelectorAll<HTMLInputElement>('input[data-suggest]:checked') ?? [])
                .map((input) => input.dataset.suggest ?? '')
                .map((directory) => suggestions.find((item) => item.directory === directory))
                .filter((item): item is ProjectSuggestion => Boolean(item));
              void (async () => {
                for (const item of selected) {
                  await saveProject({ directory: item.directory, name: item.name, deployConfigIds: item.deployConfigIds, devCommands: item.devScripts.map((script) => ({ label: script, program: 'npm.cmd', args: ['run', script], source: 'script' as const })) });
                }
                notice('success', `已纳管 ${selected.length} 个项目`);
                setSuggestions(undefined);
              })();
            }}>纳管选中项目</button>
          </div>
        </section>
      </div>}

      {portsOpen && <PortsPanel
        ports={ports}
        onLoad={async () => { try { setPorts(await window.feDeployer.ports.list()); } catch (error) { notice('error', error instanceof Error ? error.message : String(error)); } }}
        onKill={async (pid) => {
          const result = await window.feDeployer.ports.kill(pid);
          notice(result.ok ? 'success' : 'error', result.ok ? `已终止进程 ${pid}` : result.message || '终止失败');
          setPorts(await window.feDeployer.ports.list().catch(() => undefined));
        }}
        onClose={() => setPortsOpen(false)}
      />}

      {logDrawer && <LogDrawer instance={logDrawer} onClose={() => setLogDrawer(undefined)} />}
    </div>
  );
}

function isSameDirectory(left: string, right: string): boolean {
  const normalize = (value: string): string => value.trim().toLowerCase();
  return normalize(left) === normalize(right) && Boolean(normalize(left));
}

import { useCallback, useEffect, useState } from 'react';
import { ProjectDetail } from './ProjectDetail';
