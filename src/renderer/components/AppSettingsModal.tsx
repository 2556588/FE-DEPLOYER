import { useState } from 'react';
import type { AppSettings, UpdateStatus } from '../../shared/update-types';
import type { ThemePreference } from '../../shared/module-types';
import { WORKBENCH_MODULES } from '../module-registry';
import { GITHUB_RELEASES_FEED_URL } from '../../shared/update-types';

export function AppSettingsModal({ settings, status, onSave, onCheck, onInstall, onClose }: {
  settings: AppSettings;
  status: UpdateStatus;
  onSave: (settings: AppSettings) => Promise<void> | void;
  onCheck: () => void;
  onInstall: () => void;
  onClose: () => void;
}): JSX.Element {
  const [feedUrl, setFeedUrl] = useState(settings.updateFeedUrl || '');
  const [autoCheckUpdates, setAutoCheckUpdates] = useState(settings.autoCheckUpdates);
  const [closeToTray, setCloseToTray] = useState(settings.closeToTray !== false);
  const [launchAtLogin, setLaunchAtLogin] = useState(settings.launchAtLogin === true);
  const [theme, setTheme] = useState<ThemePreference>(settings.theme ?? 'system');
  const [globalHotkey, setGlobalHotkey] = useState(settings.globalHotkey || '');
  const [clipboardClearSeconds, setClipboardClearSeconds] = useState(String(settings.clipboardClearSeconds ?? 30));
  const [scanRootsText, setScanRootsText] = useState((settings.scanRoots ?? []).join('\n'));
  const [preferredTerminal, setPreferredTerminal] = useState<'windowsTerminal' | 'powershell'>(settings.preferredTerminal ?? 'windowsTerminal');
  const [vscodePath, setVscodePath] = useState(settings.customLauncherPaths?.vscode ?? '');
  const [cursorPath, setCursorPath] = useState(settings.customLauncherPaths?.cursor ?? '');
  const [webstormPath, setWebstormPath] = useState(settings.customLauncherPaths?.webstorm ?? '');
  const [enabledModules, setEnabledModules] = useState<Record<string, boolean>>(settings.enabledModules ?? {});
  const [message, setMessage] = useState('');

  const toggleModule = (moduleId: string, enabled: boolean): void => {
    setEnabledModules((current) => ({ ...current, [moduleId]: enabled }));
  };

  const buildInput = (): AppSettings => ({
    ...settings,
    updateFeedUrl: feedUrl.trim() || undefined,
    autoCheckUpdates,
    closeToTray,
    launchAtLogin,
    theme,
    globalHotkey: globalHotkey.trim() || undefined,
    clipboardClearSeconds: Math.max(0, Math.floor(Number(clipboardClearSeconds) || 0)),
    scanRoots: scanRootsText.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean),
    preferredTerminal,
    customLauncherPaths: {
      ...(vscodePath.trim() ? { vscode: vscodePath.trim() } : {}),
      ...(cursorPath.trim() ? { cursor: cursorPath.trim() } : {}),
      ...(webstormPath.trim() ? { webstorm: webstormPath.trim() } : {}),
    },
    enabledModules,
  });

  return <div className="modal-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }} onKeyDown={(event) => { if (event.key === 'Escape') onClose(); }}>
    <div className="modal-card" role="dialog" aria-modal="true" aria-labelledby="app-settings-dialog-title">
      <div className="card-heading">
        <div><span className="eyebrow">SETTINGS</span><h2 id="app-settings-dialog-title">应用设置</h2></div>
        <span className="settings-version">当前版本 {status.currentVersion}</span>
      </div>
      {!status.supported && <p className="modal-message preview-warning">{status.reason || '当前环境不支持自动更新'}</p>}
      <label className="field modal-field">
        <span className="field-label">更新源地址</span>
        <input value={feedUrl} placeholder="https://github.com/owner/repo/releases/latest/download" onChange={(event) => setFeedUrl(event.target.value)} />
      </label>
      <div className="action-row">
        <button type="button" className="button secondary" onClick={() => setFeedUrl(GITHUB_RELEASES_FEED_URL)}>填入本项目 GitHub Releases 地址</button>
        <button type="button" className="button secondary" onClick={() => setFeedUrl('')}>清空（关闭更新检查）</button>
      </div>
      <label className="checkbox-row settings-checkbox">
        <input type="checkbox" checked={autoCheckUpdates} onChange={(event) => setAutoCheckUpdates(event.target.checked)} />
        <span>启动后自动检查更新（延迟 30 秒，静默执行）</span>
      </label>
      <label className="checkbox-row settings-checkbox">
        <input type="checkbox" checked={closeToTray} onChange={(event) => setCloseToTray(event.target.checked)} />
        <span>关闭窗口时最小化到系统托盘（分支监听、系统通知继续运行）</span>
      </label>
      <label className="checkbox-row settings-checkbox">
        <input type="checkbox" checked={launchAtLogin} onChange={(event) => setLaunchAtLogin(event.target.checked)} />
        <span>开机自启动（仅对安装版生效）</span>
      </label>

      <div className="settings-divider" aria-hidden="true" />
      <div className="card-heading"><div><span className="eyebrow">WORKBENCH</span><h2>工作台</h2></div></div>
      <label className="field modal-field">
        <span className="field-label">界面主题</span>
        <select aria-label="界面主题" value={theme} onChange={(event) => setTheme(event.target.value as ThemePreference)}>
          <option value="system">跟随系统</option>
          <option value="light">浅色</option>
          <option value="dark">深色</option>
        </select>
      </label>
      <label className="field modal-field">
        <span className="field-label">全局快捷键（唤起主窗口并打开命令面板；留空关闭）</span>
        <input value={globalHotkey} placeholder="例如 Alt+Space" onChange={(event) => setGlobalHotkey(event.target.value)} />
      </label>
      <label className="field modal-field">
        <span className="field-label">复制敏感值后自动清空剪贴板（秒，0 关闭）</span>
        <input type="number" min={0} max={86400} value={clipboardClearSeconds} aria-label="剪贴板自动清空秒数" onChange={(event) => setClipboardClearSeconds(event.target.value)} />
      </label>
      <label className="field modal-field">
        <span className="field-label">外部终端偏好（命令片段在可见外部终端执行时优先使用）</span>
        <select aria-label="外部终端偏好" value={preferredTerminal} onChange={(event) => setPreferredTerminal(event.target.value as 'windowsTerminal' | 'powershell')}>
          <option value="windowsTerminal">Windows Terminal（缺失时回退 PowerShell）</option>
          <option value="powershell">PowerShell</option>
        </select>
      </label>
      <div className="field modal-field">
        <span className="field-label">项目扫描根目录（每行一个；项目中心按其自动发现候选项目）</span>
        <textarea rows={3} aria-label="项目扫描根目录" placeholder={'D:\\work\\project'} value={scanRootsText} onChange={(event) => setScanRootsText(event.target.value)} />
      </div>
      <div className="field modal-field">
        <span className="field-label">外部启动器自定义路径（留空自动探测）</span>
        <input value={vscodePath} placeholder="VS Code 路径，例如 C:\Users\you\AppData\Local\Programs\Microsoft VS Code\Code.exe" aria-label="VS Code 自定义路径" onChange={(event) => setVscodePath(event.target.value)} />
        <input value={cursorPath} placeholder="Cursor 路径" aria-label="Cursor 自定义路径" onChange={(event) => setCursorPath(event.target.value)} />
        <input value={webstormPath} placeholder="WebStorm 路径" aria-label="WebStorm 自定义路径" onChange={(event) => setWebstormPath(event.target.value)} />
      </div>
      <div className="field modal-field">
        <span className="field-label">模块开关</span>
        {WORKBENCH_MODULES.map((module) => (
          <label key={module.id} className="checkbox-row settings-checkbox">
            <input
              type="checkbox"
              checked={enabledModules[module.id] !== false}
              disabled={!module.available}
              title={module.available ? undefined : '该模块将在后续版本提供'}
              onChange={(event) => toggleModule(module.id, event.target.checked)}
            />
            <span>{module.title} · {module.description}{module.available ? '' : '（即将提供）'}</span>
          </label>
        ))}
      </div>

      <div className="action-row modal-actions">
        <button type="button" className="button secondary" onClick={() => {
          setMessage('');
          void Promise.resolve(onSave(buildInput()))
            .then(() => setMessage('设置已保存'))
            .catch((error: unknown) => setMessage(error instanceof Error ? error.message : String(error)));
        }}>
          保存设置
        </button>
        <button type="button" className="button secondary" disabled={!feedUrl.trim() || !status.supported || status.checking} onClick={() => { setMessage(''); onCheck(); }}>
          {status.checking ? '检查中…' : '检查更新'}
        </button>
        {status.downloaded && <button type="button" className="button primary" onClick={onInstall}>立即更新并重启</button>}
      </div>
      {message && <p className="modal-message">{message}</p>}
      <p className="modal-message">
        {status.error
          ? `上次检查失败：${status.error}`
          : status.latestVersion
            ? `发现新版本 ${status.latestVersion}${status.downloaded ? '，已下载完成，点击上方按钮重启安装。' : '，正在下载中。'}`
            : status.lastCheckedAt
              ? `上次检查：${new Date(status.lastCheckedAt).toLocaleString()}，当前已是最新版本。`
              : '更新源为静态文件目录：需包含 RELEASES 与 *.nupkg；留空则完全不检查更新。'}
      </p>
    </div>
  </div>;
}
