import { useState } from 'react';
import type { AppSettings, UpdateStatus } from '../../shared/update-types';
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
  const [message, setMessage] = useState('');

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
      <div className="action-row modal-actions">
        <button type="button" className="button secondary" onClick={() => {
          setMessage('');
          void Promise.resolve(onSave({ ...settings, updateFeedUrl: feedUrl.trim() || undefined, autoCheckUpdates, closeToTray, launchAtLogin }))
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
