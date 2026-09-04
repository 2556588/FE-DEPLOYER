import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  ConfigSummary,
  DeployProgress,
  GitRef,
  ProjectInspection,
  PublicDeployConfig,
  RecoverySession,
  RuntimeCredentials,
} from '../shared/config-types';

type Notice = { kind: 'success' | 'error' | 'warning' | 'info'; text: string };
type NameDialogState = { mode: 'create' | 'duplicate'; value: string };
type ConfirmDialogState =
  | { mode: 'discard' }
  | { mode: 'switch'; nextId: string }
  | { mode: 'delete'; configId: string; displayName: string };

const emptyInspection: ProjectInspection = {
  exists: false,
  isDirectory: false,
  packageJsonExists: false,
  isGitRepository: false,
  availableBuildScripts: [],
  detectedArtifactDirectories: [],
  dirty: false,
  warnings: [],
};

export function App(): JSX.Element {
  const [summaries, setSummaries] = useState<ConfigSummary[]>([]);
  const [config, setConfig] = useState<PublicDeployConfig | undefined>();
  const [selectedId, setSelectedId] = useState('');
  const [credentials, setCredentials] = useState<RuntimeCredentials>({});
  const [inspection, setInspection] = useState<ProjectInspection>(emptyInspection);
  const [refs, setRefs] = useState<GitRef[]>([]);
  const [recoverySessions, setRecoverySessions] = useState<RecoverySession[]>([]);
  const [logs, setLogs] = useState<string[]>([]);
  const [progress, setProgress] = useState<DeployProgress | undefined>();
  const [busy, setBusy] = useState(false);
  const [deploying, setDeploying] = useState(false);
  const [notice, setNotice] = useState<Notice | undefined>();
  const [trustUnknownHost, setTrustUnknownHost] = useState(false);
  const [pendingFingerprint, setPendingFingerprint] = useState('');
  const [nameDialog, setNameDialog] = useState<NameDialogState | undefined>();
  const [confirmDialog, setConfirmDialog] = useState<ConfirmDialogState | undefined>();
  const [showPassword, setShowPassword] = useState(false);
  const [configMenuOpen, setConfigMenuOpen] = useState(false);
  const [isDirty, setIsDirty] = useState(false);

  const getStageForPhase = (phase: DeployProgress['phase']): number => {
    const buildPhases: DeployProgress['phase'][] = ['validating', 'recording-state', 'fetching', 'switching-branch', 'backing-up-artifact', 'installing', 'building', 'packaging', 'restoring-local'];
    const uploadPhases: DeployProgress['phase'][] = ['connecting', 'uploading'];
    const deployPhases: DeployProgress['phase'][] = ['deploying'];
    const checkPhases: DeployProgress['phase'][] = ['health-checking', 'rolling-back', 'completed', 'failed', 'cancelled'];
    if (buildPhases.includes(phase)) return 1;
    if (uploadPhases.includes(phase)) return 2;
    if (deployPhases.includes(phase)) return 3;
    if (checkPhases.includes(phase)) return 4;
    return 0;
  };

  const getStageStatus = (stage: number, currentPhase: DeployProgress['phase'] | undefined): 'pending' | 'active' | 'completed' | 'failed' => {
    if (!currentPhase) return 'pending';
    const currentStage = getStageForPhase(currentPhase);
    if (currentPhase === 'failed' || currentPhase === 'cancelled') return stage === currentStage ? 'failed' : stage < currentStage ? 'completed' : 'pending';
    if (currentPhase === 'completed') return 'completed';
    if (stage < currentStage) return 'completed';
    if (stage === currentStage) return 'active';
    return 'pending';
  };

  const refreshSummaries = useCallback(async (): Promise<ConfigSummary[]> => {
    const result = await window.feDeployer.config.list();
    setSummaries(result);
    return result;
  }, []);

  const loadConfig = useCallback(async (id: string): Promise<void> => {
    if (!id) return;
    const loaded = await window.feDeployer.config.load(id);
    setConfig(loaded);
    setSelectedId(id);
    setCredentials({});
    setPendingFingerprint('');
    setTrustUnknownHost(false);
    setRefs([]);
    setInspection(emptyInspection);
    setLogs([]);
    setNotice(undefined);
    if (loaded.project.directory) {
      void inspectProject(loaded.project.directory, setInspection, setNotice);
    }
  }, []);

  useEffect(() => {
    let disposed = false;
    void (async () => {
      try {
        let result = await refreshSummaries();
        if (!result.length) {
          const created = await window.feDeployer.config.create();
          result = await refreshSummaries();
          if (!disposed) {
            setConfig(created);
            setSelectedId(created.id);
          }
        } else if (!disposed) {
          const first = result[0];
          if (first) await loadConfig(first.id);
        }
        const recoveries = await window.feDeployer.recovery.list();
        if (!disposed) setRecoverySessions(recoveries);
      } catch (error) {
        if (!disposed) setNotice({ kind: 'error', text: getErrorMessage(error) });
      }
    })();
    return () => { disposed = true; };
  }, [loadConfig, refreshSummaries]);

  useEffect(() => window.feDeployer.deploy.onProgress((next) => {
    setProgress(next);
    setLogs((previous) => [...previous, `[${next.phase}] ${next.message}`].slice(-300));
  }), []);

  useEffect(() => {
    const handleBeforeUnload = (event: BeforeUnloadEvent): void => {
      if (isDirty) {
        event.preventDefault();
        event.returnValue = '';
      }
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => window.removeEventListener('beforeunload', handleBeforeUnload);
  }, [isDirty]);

  const branchRefs = useMemo(() => refs.filter((item) => item.type === 'localBranch' || item.type === 'remoteBranch'), [refs]);

  const updateConfig = useCallback((updater: (previous: PublicDeployConfig) => PublicDeployConfig): void => {
    setConfig((previous) => previous ? updater(previous) : previous);
    setIsDirty(true);
  }, []);

  const chooseProjectDirectory = async (): Promise<void> => {
    const directory = await window.feDeployer.dialog.chooseDirectory(config?.project.directory);
    if (!directory || !config) return;
    updateConfig((previous) => ({ ...previous, project: { ...previous.project, directory } }));
    await inspectProject(directory, setInspection, setNotice);
  };

  const inspectCurrentProject = async (): Promise<void> => {
    if (!config?.project.directory) return;
    await inspectProject(config.project.directory, setInspection, setNotice);
  };

  const refreshBranches = async (): Promise<void> => {
    if (!config?.project.directory) return;
    try {
      const nextRefs = await window.feDeployer.git.refs(config.project.directory, config.source.remote || 'origin');
      setRefs(nextRefs);
      const status = await window.feDeployer.git.status(config.project.directory);
      setInspection((previous) => ({ ...previous, currentBranch: status.currentBranch, currentCommit: status.currentCommit, dirty: status.dirty, isGitRepository: true }));
      setNotice({ kind: 'success', text: `已读取 ${nextRefs.length} 个分支/标签引用，当前分支：${status.currentBranch || '分离 HEAD'}` });
    } catch (error) {
      setNotice({ kind: 'error', text: getErrorMessage(error) });
    }
  };

  const saveConfig = async (): Promise<void> => {
    if (!config) return;
    setBusy(true);
    try {
      const saved = await window.feDeployer.config.save({ config, credentials });
      setConfig(saved);
      setSelectedId(saved.id);
      setCredentials({});
      setPendingFingerprint('');
      setTrustUnknownHost(false);
      setIsDirty(false);
      await refreshSummaries();
      setNotice({ kind: 'success', text: '配置已保存；未保存的界面修改不会自动写入文件。' });
    } catch (error) {
      setNotice({ kind: 'error', text: getErrorMessage(error) });
    } finally {
      setBusy(false);
    }
  };

  const discardChanges = (): void => {
    if (!isDirty || !selectedId || busy) return;
    setConfirmDialog({ mode: 'discard' });
  };

  const requestConfigSwitch = (nextId: string): void => {
    if (nextId === selectedId || busy) return;
    if (isDirty) {
      setConfirmDialog({ mode: 'switch', nextId });
      return;
    }
    setIsDirty(false);
    void loadConfig(nextId);
  };

  const submitConfirmDialog = async (): Promise<void> => {
    const dialog = confirmDialog;
    if (!dialog || busy) return;
    setConfirmDialog(undefined);
    setIsDirty(false);
    if (dialog.mode === 'discard') {
      await loadConfig(selectedId);
    } else if (dialog.mode === 'switch') {
      await loadConfig(dialog.nextId);
    } else {
      await deleteConfig(dialog.configId, dialog.displayName);
    }
  };

  const createConfig = async (displayName: string): Promise<void> => {
    setBusy(true);
    try {
      const created = await window.feDeployer.config.create(displayName);
      await refreshSummaries();
      setConfig(created);
      setSelectedId(created.id);
      setCredentials({});
      setPendingFingerprint('');
      setTrustUnknownHost(false);
      setIsDirty(false);
      setNotice({ kind: 'success', text: '已新增配置文件，可继续填写并保存。' });
    } catch (error) {
      setNotice({ kind: 'error', text: getErrorMessage(error) });
    } finally {
      setBusy(false);
    }
  };

  const duplicateConfig = async (displayName: string): Promise<void> => {
    if (!config) return;
    setBusy(true);
    try {
      const copy = await window.feDeployer.config.duplicate(config.id, displayName);
      await refreshSummaries();
      setConfig(copy);
      setSelectedId(copy.id);
      setCredentials({});
      setPendingFingerprint('');
      setTrustUnknownHost(false);
      setIsDirty(false);
      setNotice({ kind: 'success', text: '已创建配置副本。' });
    } catch (error) {
      setNotice({ kind: 'error', text: getErrorMessage(error) });
    } finally {
      setBusy(false);
    }
  };

  const deleteConfig = async (id: string, displayName: string): Promise<void> => {
    setBusy(true);
    try {
      await window.feDeployer.config.delete(id);
      const remaining = await refreshSummaries();
      const next = remaining.find((item) => item.valid);
      if (next) {
        await loadConfig(next.id);
      } else {
        const created = await window.feDeployer.config.create();
        await refreshSummaries();
        await loadConfig(created.id);
      }
      setIsDirty(false);
      setNotice({ kind: 'success', text: `配置“${displayName}”已删除。` });
    } catch (error) {
      setNotice({ kind: 'error', text: getErrorMessage(error) });
    } finally {
      setBusy(false);
    }
  };

  const openCreateConfigDialog = (): void => {
    if (busy) return;
    setNameDialog({ mode: 'create', value: '新建前端项目' });
  };

  const openDuplicateConfigDialog = (): void => {
    if (busy || !config) return;
    setNameDialog({ mode: 'duplicate', value: `${config.displayName}（副本）` });
  };

  const requestDeleteConfig = (): void => {
    if (busy || !config) return;
    if (summaries.length <= 1) {
      setNotice({ kind: 'warning', text: '至少保留一个配置文件，当前配置不能删除。' });
      return;
    }
    setConfirmDialog({ mode: 'delete', configId: config.id, displayName: config.displayName });
  };

  const submitNameDialog = async (): Promise<void> => {
    const dialog = nameDialog;
    if (!dialog || busy) return;
    if (dialog.mode === 'duplicate' && !config) {
      setNameDialog(undefined);
      return;
    }
    const fallback = dialog.mode === 'create' ? '新建前端项目' : `${config?.displayName || '配置'}（副本）`;
    const displayName = dialog.value.trim() || fallback;
    setNameDialog(undefined);
    if (dialog.mode === 'create') {
      await createConfig(displayName);
    } else {
      await duplicateConfig(displayName);
    }
  };

  const importConfig = async (): Promise<void> => {
    const filePath = await window.feDeployer.dialog.chooseFile();
    if (!filePath) return;
    try {
      const imported = await window.feDeployer.config.importFile(filePath);
      await refreshSummaries();
      setConfig(imported);
      setSelectedId(imported.id);
      setCredentials({});
      setPendingFingerprint('');
      setTrustUnknownHost(false);
      setIsDirty(false);
      setNotice({ kind: 'success', text: '配置文件已导入。' });
    } catch (error) {
      setNotice({ kind: 'error', text: getErrorMessage(error) });
    }
  };

  const testSsh = async (): Promise<void> => {
    if (!config) return;
    setBusy(true);
    try {
      const result = await window.feDeployer.ssh.test(config, credentials, trustUnknownHost);
      if (result.ok) {
        setPendingFingerprint(result.fingerprint && !config.server.hostFingerprint ? result.fingerprint : '');
        setNotice({ kind: 'success', text: `${result.message}${result.fingerprint ? `；指纹：${result.fingerprint}` : ''}` });
        if (result.fingerprint && !config.server.hostFingerprint) {
          setNotice({ kind: 'warning', text: `连接成功。建议点击“信任并保存此指纹”，避免中间人攻击：${result.fingerprint}` });
        }
      } else {
        setPendingFingerprint(result.fingerprint && !config.server.hostFingerprint ? result.fingerprint : '');
        setNotice({ kind: 'error', text: `${result.message}${result.fingerprint ? `（检测到指纹：${result.fingerprint}）` : ''}` });
      }
    } catch (error) {
      setNotice({ kind: 'error', text: getErrorMessage(error) });
    } finally {
      setBusy(false);
    }
  };

  const startDeploy = async (): Promise<void> => {
    if (!config) return;
    setBusy(true);
    setDeploying(true);
    setLogs([]);
    setProgress(undefined);
    setNotice({ kind: 'info', text: '发布任务已开始。界面临时修改会用于本次任务，但不会自动写入配置文件。' });
    try {
      const result = await window.feDeployer.deploy.start({ config, credentials, trustUnknownHost });
      setNotice({
        kind: result.status === 'success' ? 'success' : result.status === 'cancelled' ? 'warning' : 'error',
        text: result.message,
      });
      setCredentials({});
      const recoveries = await window.feDeployer.recovery.list();
      setRecoverySessions(recoveries);
    } catch (error) {
      setNotice({ kind: 'error', text: getErrorMessage(error) });
    } finally {
      setDeploying(false);
      setBusy(false);
    }
  };

  const cancelDeploy = async (): Promise<void> => {
    if (!deploying) return;
    try {
      await window.feDeployer.deploy.cancel();
      setNotice({ kind: 'info', text: '已请求取消，正在停止当前步骤并恢复本地状态…' });
    } catch (error) {
      setNotice({ kind: 'error', text: getErrorMessage(error) });
    }
  };

  const restoreRecovery = async (session: RecoverySession): Promise<void> => {
    try {
      const result = await window.feDeployer.recovery.restore(session.sessionId);
      setNotice({ kind: result.ok ? 'success' : 'error', text: result.message });
      setRecoverySessions(await window.feDeployer.recovery.list());
    } catch (error) {
      setNotice({ kind: 'error', text: getErrorMessage(error) });
    }
  };

  if (!config) return <div className="loading">正在读取发布配置…</div>;
  const inplaceDeployment = config.deployment.strategy === 'inplace';

  const auth = config.server.authentication;
  return (
    <div className="app-shell">
      <header className="topbar">
        <div>
          <div className="eyebrow">FE DEPLOYER</div>
          <h1>前端构建发布台</h1>
          <p>选择一个项目配置，临时调整参数，构建后通过 SSH 安全发布到服务器。</p>
        </div>
        <div className="top-actions">
          <label className="config-picker">
            <span>当前配置{isDirty && <span className="unsaved-dot" title="有未保存的修改" />}</span>
            <select value={selectedId} onChange={(event) => {
              requestConfigSwitch(event.target.value);
            }}>
              {summaries.map((item) => <option key={item.id} value={item.id}>{item.displayName}</option>)}
            </select>
          </label>
          <div className="config-menu">
            <button className="button secondary config-menu-trigger" disabled={busy} onClick={() => setConfigMenuOpen((v) => !v)}>
              管理配置
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><path d="M6 9l6 6 6-6"/></svg>
            </button>
            {configMenuOpen && <div className="config-menu-dropdown">
              <button className="config-menu-item" disabled={busy} onClick={() => { setConfigMenuOpen(false); openCreateConfigDialog(); }}>新增配置</button>
              <button className="config-menu-item" disabled={busy || !config} onClick={() => { setConfigMenuOpen(false); openDuplicateConfigDialog(); }}>复制配置</button>
              <button className="config-menu-item" disabled={busy} onClick={() => { setConfigMenuOpen(false); void importConfig(); }}>导入配置</button>
              <button className="config-menu-item danger" disabled={busy || summaries.length <= 1} title={summaries.length <= 1 ? '至少保留一个配置文件' : '删除当前配置文件'} onClick={() => { setConfigMenuOpen(false); requestDeleteConfig(); }}>删除配置</button>
            </div>}
          </div>
        </div>
      </header>

      {recoverySessions.length > 0 && <section className="recovery-banner">
        <div><strong>发现未完成的本地恢复任务</strong><span>上次发布可能在切换分支或构建期间中断，请先恢复本地状态。</span></div>
        <div className="recovery-list">{recoverySessions.map((session) => <button key={session.sessionId} className="button warning" onClick={() => void restoreRecovery(session)}>恢复 {session.state.originalBranch || session.state.originalCommit.slice(0, 8)}</button>)}</div>
      </section>}

      {notice && <div className={`notice ${notice.kind}`} role="status">{notice.text}</div>}

      <main className="content-grid">
        <section className="card project-card">
          <SectionTitle number="01" title="项目与构建" subtitle="任意本地前端项目；默认切换当前项目分支后再构建。" />
          <Field label="项目目录" hint="可以是 React、Vue、Angular、Vite 或静态项目">
            <div className="input-with-button"><input value={config.project.directory} placeholder="例如 D:\\work\\mes-web" onChange={(event) => updateConfig((previous) => ({ ...previous, project: { ...previous.project, directory: event.target.value } }))} onBlur={() => void inspectCurrentProject()} /><button className="button secondary" onClick={() => void chooseProjectDirectory()}>选择</button></div>
          </Field>
          <div className="inspection-row">
            <StatusPill ok={inspection.exists && inspection.isDirectory} text={inspection.exists && inspection.isDirectory ? '目录可用' : '等待选择目录'} />
            <StatusPill ok={inspection.isGitRepository} text={inspection.isGitRepository ? `Git：${inspection.currentBranch || '分离 HEAD'}` : '非 Git 项目'} />
            {inspection.dirty && <StatusPill ok={false} text="工作区有未提交变更" />}
            <button className="text-button" onClick={() => void inspectCurrentProject()}>重新检测</button>
          </div>
          {inspection.warnings.map((warning) => <div className="hint warning-text" key={warning}>{warning}</div>)}

          <div className="two-columns">
            <Field label="包管理器"><select value={config.project.packageManager} onChange={(event) => updateConfig((previous) => ({ ...previous, project: { ...previous.project, packageManager: event.target.value as PublicDeployConfig['project']['packageManager'] } }))}><option value="auto">自动检测</option><option value="npm">npm</option><option value="pnpm">pnpm</option><option value="yarn">Yarn</option><option value="bun">Bun</option></select></Field>
            <Field label="产物目录" hint="相对于项目目录，默认 build"><input value={config.project.artifactDirectory} onChange={(event) => updateConfig((previous) => ({ ...previous, project: { ...previous.project, artifactDirectory: event.target.value } }))} /></Field>
          </div>
          <Toggle label="构建前安装项目依赖" checked={config.project.installDependencies} onChange={(checked) => updateConfig((previous) => ({ ...previous, project: { ...previous.project, installDependencies: checked } }))} />
          <div className="hint">关闭后将跳过安装命令，直接使用项目现有的 node_modules 构建（“依赖安装策略”同时失效）。</div>
          <div className="two-columns">
            <Field label="安装命令"><CommandEditor command={config.project.install} disabled={!config.project.installDependencies} onChange={(command) => updateConfig((previous) => ({ ...previous, project: { ...previous.project, install: command } }))} /></Field>
            <Field label="构建命令"><CommandEditor command={config.project.build} onChange={(command) => updateConfig((previous) => ({ ...previous, project: { ...previous.project, build: command } }))} /></Field>
          </div>
          <Field label="产物必需文件" hint="多个文件用英文逗号分隔，用于构建完成校验"><input value={config.project.requiredFiles.join(', ')} onChange={(event) => updateConfig((previous) => ({ ...previous, project: { ...previous.project, requiredFiles: event.target.value.split(',').map((item) => item.trim()).filter(Boolean) } }))} /></Field>
        </section>

        <section className="card source-card">
          <SectionTitle number="02" title="分支与 Codeup" subtitle="默认选择“当前项目分支”；选择目标分支时会安全切换并在完成后恢复。" />
          <div className="two-columns">
            <Field label="来源类型"><select value={config.source.provider} onChange={(event) => updateConfig((previous) => ({ ...previous, source: { ...previous.source, provider: event.target.value as PublicDeployConfig['source']['provider'] } }))}><option value="localGit">本地 Git 仓库</option><option value="codeup">Codeup 仓库（本地已克隆）</option></select></Field>
            <Field label="远程名称"><input value={config.source.remote} placeholder="origin" onChange={(event) => updateConfig((previous) => ({ ...previous, source: { ...previous.source, remote: event.target.value } }))} /></Field>
          </div>
          <div className="two-columns">
            <Field label="打包引用类型"><select value={config.source.refType} onChange={(event) => updateConfig((previous) => ({ ...previous, source: { ...previous.source, refType: event.target.value as PublicDeployConfig['source']['refType'] } }))}><option value="branch">分支</option><option value="tag">标签</option><option value="commit">提交</option><option value="workspace">工作区当前状态</option></select></Field>
            <Field label="目标分支 / 标签 / 提交"><div className="input-with-button">{config.source.refType === 'workspace' ? <input value="当前工作区" disabled /> : config.source.refType === 'branch' ? <BranchPicker value={config.source.defaultRef} refs={branchRefs} currentBranch={inspection.currentBranch} onChange={(value) => updateConfig((previous) => ({ ...previous, source: { ...previous.source, defaultRef: value } }))} onRefresh={() => void refreshBranches()} /> : <input value={config.source.defaultRef} placeholder="请输入标签或提交号" onChange={(event) => updateConfig((previous) => ({ ...previous, source: { ...previous.source, defaultRef: event.target.value } }))} />} {config.source.refType !== 'branch' && config.source.refType !== 'workspace' && <button className="button secondary" onClick={() => void refreshBranches()}>读取分支</button>}</div></Field>
          </div>
          <div className="option-grid">
            <div className="toggle-group">
              <div className="toggle-group-title">分支切换</div>
              <Toggle label="切换前获取远端更新" checked={config.source.fetchBeforeBuild} onChange={(checked) => updateConfig((previous) => ({ ...previous, source: { ...previous.source, fetchBeforeBuild: checked } }))} />
              <Toggle label="只允许 fast-forward 更新" checked={config.source.updateStrategy === 'fastForwardOnly'} onChange={(checked) => updateConfig((previous) => ({ ...previous, source: { ...previous.source, updateStrategy: checked ? 'fastForwardOnly' : 'none' } }))} />
              <Toggle label="工作区有修改时仍允许切换" checked={config.source.dirtyWorkspacePolicy === 'allow'} onChange={(checked) => updateConfig((previous) => ({ ...previous, source: { ...previous.source, dirtyWorkspacePolicy: checked ? 'allow' : 'block' } }))} />
              <Toggle label="发布后恢复原分支" checked={config.source.restoreOriginalBranch} onChange={(checked) => updateConfig((previous) => ({ ...previous, source: { ...previous.source, restoreOriginalBranch: checked } }))} />
            </div>
            <div className="toggle-group">
              <div className="toggle-group-title">构建缓存</div>
              <Toggle label="构建前暂存旧产物" checked={config.source.artifactPolicy === 'preserve'} onChange={(checked) => updateConfig((previous) => ({ ...previous, source: { ...previous.source, artifactPolicy: checked ? 'preserve' : 'clean' } }))} />
              <Toggle label="构建后恢复原 node_modules" checked={config.source.restoreDependencies} onChange={(checked) => updateConfig((previous) => ({ ...previous, source: { ...previous.source, restoreDependencies: checked } }))} />
            </div>
          </div>
          <div className="two-columns compact-fields">
            <Field label="依赖安装策略" hint="锁文件未变化时可跳过 npm ci；请确保 node_modules 可复用"><select value={config.source.dependencyInstallPolicy} onChange={(event) => updateConfig((previous) => ({ ...previous, source: { ...previous.source, dependencyInstallPolicy: event.target.value as PublicDeployConfig['source']['dependencyInstallPolicy'] } }))}><option value="always">每次安装（最严格）</option><option value="ifMissing">已有依赖即复用</option><option value="ifLockChanged">锁文件未变化时复用</option></select></Field>
          </div>
          <div className="mode-note"><span className="dot green" />关闭旧产物暂存可明显提速，但构建失败时不会保留旧的本地生成目录；生产环境建议配合隔离构建目录使用。</div>
        </section>

        <section className="card server-card">
          <SectionTitle number="03" title="SSH 服务器" subtitle="密码仅在本次任务内使用；点击保存且勾选记住时才加密保存。" />
          <div className="two-columns">
            <Field label="主机 / IP"><input value={config.server.host} placeholder="192.168.1.20" onChange={(event) => updateConfig((previous) => ({ ...previous, server: { ...previous.server, host: event.target.value } }))} /></Field>
            <Field label="端口"><input type="number" min="1" max="65535" value={config.server.port} onChange={(event) => updateConfig((previous) => ({ ...previous, server: { ...previous.server, port: Number(event.target.value) } }))} /></Field>
          </div>
          <div className="two-columns">
            <Field label="用户名"><input value={config.server.username} placeholder="deploy" onChange={(event) => updateConfig((previous) => ({ ...previous, server: { ...previous.server, username: event.target.value } }))} /></Field>
            <Field label="认证方式"><select value={auth.type} onChange={(event) => updateConfig((previous) => ({ ...previous, server: { ...previous.server, authentication: event.target.value === 'password' ? { type: 'password', savePassword: false, hasSavedCredential: false } : { type: 'privateKey', savePassword: false, hasSavedCredential: false } } }))}><option value="password">密码</option><option value="privateKey">私钥</option></select></Field>
          </div>
          {auth.type === 'password' ? <Field label="SSH 密码" hint={auth.hasSavedCredential ? '已保存加密密码；留空表示沿用已保存密码' : '留空则只使用当前任务输入'}><div className="input-with-button"><input type={showPassword ? 'text' : 'password'} value={credentials.password || ''} autoComplete="off" onChange={(event) => setCredentials((previous) => ({ ...previous, password: event.target.value }))} /><button type="button" className="button secondary" aria-label={showPassword ? '隐藏密码' : '显示密码'} onClick={() => setShowPassword((v) => !v)}><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg></button></div></Field> : <><Field label="私钥内容" hint={auth.hasSavedCredential ? '已保存加密私钥；留空表示沿用已保存私钥' : '可粘贴 OpenSSH 私钥'}><textarea value={credentials.privateKey || ''} rows={4} onChange={(event) => setCredentials((previous) => ({ ...previous, privateKey: event.target.value }))} /></Field><Field label="私钥口令（可选）"><div className="input-with-button"><input type={showPassword ? 'text' : 'password'} value={credentials.passphrase || ''} autoComplete="off" onChange={(event) => setCredentials((previous) => ({ ...previous, passphrase: event.target.value }))} /><button type="button" className="button secondary" aria-label={showPassword ? '隐藏密码' : '显示密码'} onClick={() => setShowPassword((v) => !v)}><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg></button></div></Field></>}
          <Toggle label="保存凭据（使用系统安全存储加密）" checked={auth.savePassword} onChange={(checked) => updateConfig((previous) => ({ ...previous, server: { ...previous.server, authentication: { ...previous.server.authentication, savePassword: checked } } }))} />
          <Field label="远程发布目录" hint="必须是绝对路径，例如 /home/mes-sass/mes.bc"><input value={config.server.remotePath} placeholder="/home/mes-sass/mes.bc" onChange={(event) => updateConfig((previous) => ({ ...previous, server: { ...previous.server, remotePath: event.target.value } }))} /></Field>
          <Field label="服务器主机指纹" hint="首次测试连接后确认并保存，防止连接到伪装服务器"><div className="input-with-button"><input className="fingerprint-input" value={config.server.hostFingerprint || ''} placeholder="SHA256:..." onChange={(event) => updateConfig((previous) => ({ ...previous, server: { ...previous.server, hostFingerprint: event.target.value || undefined } }))} /><button className="button secondary" onClick={() => { if (config.server.hostFingerprint) { void navigator.clipboard.writeText(config.server.hostFingerprint); } else { void testSsh(); } }}>{config.server.hostFingerprint ? '复制' : '测试连接'}</button></div></Field>
          {pendingFingerprint && <div className="fingerprint-confirm"><span>检测到指纹：{pendingFingerprint}</span><button className="button secondary" onClick={() => { updateConfig((previous) => ({ ...previous, server: { ...previous.server, hostFingerprint: pendingFingerprint } })); setTrustUnknownHost(false); setPendingFingerprint(''); }}>信任并保存此指纹</button></div>}
          <label className="checkbox-row"><input type="checkbox" checked={trustUnknownHost} onChange={(event) => setTrustUnknownHost(event.target.checked)} /><span>本次允许未保存的主机指纹（仅建议首次测试，确认后请保存指纹）</span></label>
        </section>

        <section className="card deploy-card">
          <SectionTitle number="04" title="发布策略与健康检查" subtitle={inplaceDeployment ? '上传包到发布目录内，校验后叠加解压；同名文件会覆盖，旧文件和历史包会保留，健康检查失败无法精确自动回滚。' : '上传 tar.gz，远端校验后以临时目录切换，健康检查失败自动回滚。'} />
          <div className="two-columns">
            <Field label="替换策略"><select value={config.deployment.strategy} onChange={(event) => { const strategy = event.target.value as PublicDeployConfig['deployment']['strategy']; updateConfig((previous) => ({ ...previous, deployment: { ...previous.deployment, strategy, keepReleases: strategy === 'inplace' ? Math.max(2, previous.deployment.keepReleases) : previous.deployment.keepReleases } })); }}><option value="replace">安全替换（推荐）</option><option value="atomic">原子切换</option><option value="merge">合并到现有目录</option><option value="inplace">原地解压（叠加解压、保留压缩包）</option></select></Field>
            <Field label={inplaceDeployment ? '保留压缩包个数（含本次）' : '保留历史版本数'}><input type="number" min={inplaceDeployment ? 2 : 0} value={inplaceDeployment ? Math.max(2, config.deployment.keepReleases) : config.deployment.keepReleases} onChange={(event) => updateConfig((previous) => ({ ...previous, deployment: { ...previous.deployment, keepReleases: previous.deployment.strategy === 'inplace' ? Math.max(2, Number(event.target.value)) : Number(event.target.value) } }))} /></Field>
          </div>
          <Toggle label="启用发布后健康检查" checked={config.deployment.healthCheck.enabled} onChange={(checked) => updateConfig((previous) => ({ ...previous, deployment: { ...previous.deployment, healthCheck: { ...previous.deployment.healthCheck, enabled: checked } } }))} />
          {config.deployment.healthCheck.enabled && <div className="two-columns"><Field label="检查 URL"><input value={config.deployment.healthCheck.url || ''} placeholder="https://example.com/health" onChange={(event) => updateConfig((previous) => ({ ...previous, deployment: { ...previous.deployment, healthCheck: { ...previous.deployment.healthCheck, url: event.target.value } } }))} /></Field><Field label="预期 HTTP 状态"><input type="number" value={config.deployment.healthCheck.expectedStatus} onChange={(event) => updateConfig((previous) => ({ ...previous, deployment: { ...previous.deployment, healthCheck: { ...previous.deployment.healthCheck, expectedStatus: Number(event.target.value) } } }))} /></Field></div>}
          <div className="action-row"><button className="button secondary" disabled={busy || !isDirty} onClick={discardChanges}>放弃临时修改</button><button className={`button secondary${isDirty ? ' warning-pulse' : ''}`} disabled={busy} onClick={() => void saveConfig()}>保存配置</button></div>
          {isDirty && <div className="unsaved">● 当前有未保存的临时修改</div>}
        </section>
      </main>

      <section className="bottom-grid">
        <div className="card progress-card"><div className="card-heading"><div><span className="eyebrow">LIVE</span><h2>执行进度</h2></div>{progress && <span className="phase-label">{phaseLabel(progress.phase)}{progress.percent !== undefined ? ` · ${progress.percent}%` : ''}</span>}</div><div className="progress-track"><div className="progress-value" style={{ width: `${progress?.percent || 0}%` }} /></div><div className="log-window">{logs.length ? logs.map((line, index) => <div key={`${index}-${line}`}>{line}</div>) : <span className="muted">任务日志会显示在这里</span>}</div></div>
        <div className="card checklist-card"><div className="card-heading"><div><span className="eyebrow">SAFE FLOW</span><h2>发布检查点</h2></div></div><ChecklistItem ok={Boolean(config.project.directory)} text="项目目录已配置" /><ChecklistItem ok={Boolean(config.project.artifactDirectory)} text="产物目录已配置" /><ChecklistItem ok={inspection.isGitRepository || config.source.defaultRef === '' || config.source.refType === 'workspace'} text="分支模式可执行" /><ChecklistItem ok={Boolean(config.server.host && config.server.username && config.server.remotePath)} text="SSH 目标已配置" /><ChecklistItem ok={Boolean(config.server.hostFingerprint) || trustUnknownHost} text="主机指纹已确认" /></div>
      </section>

      <div className="sticky-execution-bar">
        <div className="stage-stepper">
          {[{ label: '构建' }, { label: '上传' }, { label: '部署' }, { label: '检查' }].map((stage, index) => {
            const stageNum = index + 1;
            const status = getStageStatus(stageNum, progress?.phase);
            return (
              <div key={stage.label} style={{ display: 'flex', alignItems: 'center' }}>
                <div className="stage-node">
                  <div className={`stage-dot ${status}`}>
                    {status === 'completed' ? '✓' : status === 'failed' ? '✗' : status === 'active' ? '…' : stageNum}
                  </div>
                  <div className={`stage-label ${status}`}>{stage.label}</div>
                </div>
                {index < 3 && <div className={`stage-connector ${status === 'completed' ? 'completed' : ''}`} />}
              </div>
            );
          })}
        </div>
        <div style={{ display: 'flex', gap: '8px' }}>
          {deploying && <button className="button danger" onClick={() => void cancelDeploy()}>取消任务</button>}
          <button className="button primary" disabled={busy} onClick={() => void startDeploy()}>{deploying ? '任务执行中…' : '开始构建并发布'}</button>
        </div>
      </div>

      {nameDialog && <div className="modal-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget && !busy) setNameDialog(undefined); }}>
        <div className="modal-card" role="dialog" aria-modal="true" aria-labelledby="name-dialog-title">
          <div className="card-heading">
            <div><span className="eyebrow">CONFIG</span><h2 id="name-dialog-title">{nameDialog.mode === 'create' ? '新增配置文件' : '复制配置文件'}</h2></div>
          </div>
          <form onSubmit={(event) => { event.preventDefault(); void submitNameDialog(); }}>
            <label className="field modal-field">
              <span className="field-label">配置名称</span>
              <input autoFocus value={nameDialog.value} placeholder="例如 MES 测试环境" onChange={(event) => setNameDialog((previous) => previous ? { ...previous, value: event.target.value } : previous)} onKeyDown={(event) => { if (event.key === 'Escape' && !busy) setNameDialog(undefined); }} />
              <span className="hint">名称会用于配置文件和顶部选择器，留空将使用默认名称。</span>
            </label>
            <div className="action-row modal-actions">
              <button type="button" className="button secondary" disabled={busy} onClick={() => setNameDialog(undefined)}>取消</button>
              <button type="submit" className="button primary" disabled={busy}>{busy ? '处理中…' : '确认'}</button>
            </div>
          </form>
        </div>
      </div>}

      {confirmDialog && <div className="modal-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget && !busy) setConfirmDialog(undefined); }}>
        <div className="modal-card" role="dialog" aria-modal="true" aria-labelledby="confirm-dialog-title">
          <div className="card-heading">
            <div><span className="eyebrow">{confirmDialog.mode === 'delete' ? 'DELETE CONFIG' : 'UNSAVED CHANGES'}</span><h2 id="confirm-dialog-title">{confirmDialog.mode === 'discard' ? '放弃临时修改？' : confirmDialog.mode === 'switch' ? '切换配置文件？' : '删除配置文件？'}</h2></div>
          </div>
          <p className="modal-message">{confirmDialog.mode === 'discard' ? '当前界面的修改尚未保存，确认重新读取配置文件吗？' : confirmDialog.mode === 'switch' ? '切换后会放弃当前界面的临时修改，确认继续吗？' : `配置“${confirmDialog.displayName}”及其本地配置文件将被删除，且无法通过本工具恢复，确认继续吗？`}</p>
          <div className="action-row modal-actions">
            <button type="button" className="button secondary" disabled={busy} onClick={() => setConfirmDialog(undefined)}>取消</button>
            <button type="button" className={confirmDialog.mode === 'delete' ? 'button danger' : 'button primary'} disabled={busy} onClick={() => void submitConfirmDialog()}>{confirmDialog.mode === 'delete' ? '删除' : '确认'}</button>
          </div>
        </div>
      </div>}
    </div>
  );
}

function SectionTitle({ number, title, subtitle }: { number: string; title: string; subtitle: string }): JSX.Element {
  return <div className="section-title"><span className="section-number">{number}</span><div><h2>{title}</h2><p>{subtitle}</p></div></div>;
}

function BranchPicker({
  value,
  refs,
  currentBranch,
  onChange,
  onRefresh,
}: {
  value: string;
  refs: GitRef[];
  currentBranch?: string;
  onChange: (value: string) => void;
  onRefresh: () => void;
}): JSX.Element {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState(value);
  const pickerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) setQuery(value);
  }, [value, open]);
  useEffect(() => {
    const closeOnOutsideClick = (event: MouseEvent): void => {
      if (pickerRef.current && !pickerRef.current.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', closeOnOutsideClick);
    return () => document.removeEventListener('mousedown', closeOnOutsideClick);
  }, []);

  const filteredRefs = refs.filter((item) => item.displayName.toLowerCase().includes(query.trim().toLowerCase()));
  const selectRef = (nextValue: string): void => {
    onChange(nextValue);
    setQuery(nextValue);
    setOpen(false);
  };

  return <div className="branch-picker" ref={pickerRef}>
    <div className={`branch-input-shell ${open ? 'is-open' : ''}`}>
      <input
        value={open ? query : value}
        placeholder={open ? '输入关键字筛选分支' : '留空 = 当前项目分支'}
        aria-label="目标分支"
        onFocus={() => { setQuery(''); setOpen(true); }}
        onChange={(event) => { setQuery(event.target.value); onChange(event.target.value); setOpen(true); }}
        onKeyDown={(event) => { if (event.key === 'Escape') setOpen(false); if (event.key === 'Enter' && filteredRefs[0]) selectRef(filteredRefs[0].displayName); }}
      />
      <button type="button" className="branch-toggle" aria-label={open ? '收起分支列表' : '展开分支列表'} aria-expanded={open} onMouseDown={(event) => event.preventDefault()} onClick={() => { if (open) setOpen(false); else { setQuery(''); setOpen(true); } }}>⌄</button>
    </div>
    {open && <div className="branch-menu" role="listbox" aria-label="分支列表">
      <div className="branch-menu-head"><span>可用分支</span><button type="button" className="text-button" onClick={onRefresh}>刷新</button></div>
      <button type="button" className={`branch-option current-choice ${value === '' ? 'selected' : ''}`} onClick={() => selectRef('')}>
        <span className="branch-option-name">当前项目分支{currentBranch ? `（${currentBranch}）` : ''}</span><span className="branch-badge">默认</span>
      </button>
      <div className="branch-options-scroll">
        {filteredRefs.length ? filteredRefs.map((item) => {
          const isCurrent = item.type === 'localBranch' && item.displayName === currentBranch;
          const isSelected = value === item.displayName;
          return <button type="button" role="option" aria-selected={isSelected} className={`branch-option ${isSelected ? 'selected' : ''} ${isCurrent ? 'current-branch' : ''}`} key={`${item.type}-${item.name}`} onClick={() => selectRef(item.displayName)}>
            <span className="branch-option-name"><span className="branch-kind">{item.type === 'remoteBranch' ? '远程' : '本地'}</span>{item.displayName}</span>{isCurrent && <span className="branch-badge current">当前</span>}
          </button>;
        }) : <div className="branch-empty">没有匹配的分支，可直接输入分支名。</div>}
      </div>
      <div className="branch-menu-foot">共 {refs.length} 个分支 · 列表可滚动</div>
    </div>}
  </div>;
}

function Field({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }): JSX.Element {
  return <label className="field"><span className="field-label">{label}</span>{children}{hint && <span className="hint">{hint}</span>}</label>;
}

function CommandEditor({ command, onChange, disabled }: { command: { program: string; args: string[] }; onChange: (value: { program: string; args: string[] }) => void; disabled?: boolean }): JSX.Element {
  return <div className="command-editor"><input value={command.program} disabled={disabled} onChange={(event) => onChange({ ...command, program: event.target.value })} title="可执行程序，例如 npm" /><input value={command.args.join(' ')} disabled={disabled} placeholder="参数，例如 run build" onChange={(event) => onChange({ ...command, args: splitArgs(event.target.value) })} title="程序参数" /></div>;
}

function Toggle({ label, checked, onChange }: { label: string; checked: boolean; onChange: (value: boolean) => void }): JSX.Element {
  return <label className="toggle-row"><input type="checkbox" checked={checked} onChange={(event) => onChange(event.target.checked)} /><span className="switch" /><span>{label}</span></label>;
}

function StatusPill({ ok, text }: { ok: boolean; text: string }): JSX.Element {
  return <span className={`status-pill ${ok ? 'ok' : 'not-ok'}`}><span />{text}</span>;
}

function ChecklistItem({ ok, text }: { ok: boolean; text: string }): JSX.Element {
  return <div className="check-item"><span className={ok ? 'check ok' : 'check'}>{ok ? '✓' : '!'}</span>{text}</div>;
}

function phaseLabel(phase: DeployProgress['phase']): string {
  const labels: Partial<Record<DeployProgress['phase'], string>> = { validating: '参数校验', 'recording-state': '记录本地状态', fetching: '获取远端更新', 'switching-branch': '切换分支', 'backing-up-artifact': '暂存旧产物', installing: '安装依赖', building: '构建项目', packaging: '打包产物', 'restoring-local': '恢复本地', connecting: '连接 SSH', uploading: '上传产物', deploying: '切换远程目录', 'health-checking': '健康检查', 'rolling-back': '远程回滚', completed: '已完成', failed: '失败', cancelled: '已取消' };
  return labels[phase] || phase;
}

async function inspectProject(directory: string, setInspection: (value: ProjectInspection) => void, setNotice: (value: Notice) => void): Promise<void> {
  try {
    setInspection(await window.feDeployer.project.inspect(directory));
  } catch (error) {
    setNotice({ kind: 'error', text: getErrorMessage(error) });
  }
}

function splitArgs(value: string): string[] {
  const matches = value.match(/(?:[^\s"]+|"[^"]*")+/gu) || [];
  return matches.map((item) => item.replace(/^"|"$/g, ''));
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
