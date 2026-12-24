import {
  BranchMonitorNotifier,
  buildMonitorNotificationContent,
  type MonitorNotificationLike,
} from '../src/main/services/branch-monitor-notifier';
import type { BranchMonitorNotificationEvent } from '../src/main/services/branch-monitor-service';

function event(overrides: Partial<BranchMonitorNotificationEvent> = {}): BranchMonitorNotificationEvent {
  return {
    kind: 'updateAvailable',
    trigger: 'auto',
    configId: 'multi',
    configName: 'MES 前端',
    branch: 'main',
    pendingCommit: 'b'.repeat(40),
    commits: [
      { sha: 'bbbbbbb', subject: 'feat: add page' },
      { sha: 'ccccccc', subject: 'fix: style' },
    ],
    commitCount: 2,
    environments: [
      { id: 'default', name: '默认环境', requiresDeployConfirm: false },
      { id: 'env-test', name: '测试', requiresDeployConfirm: true },
    ],
    ...overrides,
  };
}

describe('branch monitor notification content', () => {
  it('lists config, branch, commit count and target environments for updates', () => {
    const content = buildMonitorNotificationContent(event({ commitCount: 21, commits: [] }));
    expect(content.title).toBe('🔄 发现远端分支更新');
    expect(content.body).toBe('MES 前端 · 分支 main · 21 条新提交 · 发布到：默认环境、测试');
  });

  it('uses distinct titles for automatic and confirmed deploy results', () => {
    expect(buildMonitorNotificationContent(event({ kind: 'deploySuccess', trigger: 'auto', message: 'MES 前端：自动发布成功：默认环境、测试' }))).toEqual({
      title: '✅ 监听自动发布成功',
      body: 'MES 前端：自动发布成功：默认环境、测试',
    });
    expect(buildMonitorNotificationContent(event({ kind: 'deployFailed', trigger: 'confirm', message: 'MES 前端：测试环境失败' }))).toEqual({
      title: '❌ 监听发布失败',
      body: 'MES 前端：测试环境失败',
    });
  });

  it('truncates bodies over 180 characters', () => {
    const content = buildMonitorNotificationContent(event({ kind: 'deployFailed', trigger: 'auto', message: 'x'.repeat(300) }));
    expect(content.body).toHaveLength(181);
    expect(content.body.endsWith('…')).toBe(true);
  });
});

describe('BranchMonitorNotifier', () => {
  function setup(options: { supported?: boolean; foreground?: boolean } = {}) {
    const shown: Array<{ title: string; body: string; silent: boolean; timeoutType?: 'never' }> = [];
    const clickHandlers: Array<() => void> = [];
    const clicks: Array<{ configId: string; pendingCommit: string }> = [];
    const notifier = new BranchMonitorNotifier({
      isSupported: () => options.supported ?? true,
      isWindowForeground: () => options.foreground ?? false,
      platform: 'win32',
      createNotification: (payload) => {
        shown.push(payload);
        const notification: MonitorNotificationLike = {
          on: (name, listener) => {
            if (name === 'click') clickHandlers.push(listener);
            return notification;
          },
          show: () => undefined,
        };
        return notification;
      },
      onClick: (target) => clicks.push(target),
    });
    return { notifier, shown, clickHandlers, clicks };
  }

  it('shows update notifications even when the window is focused', () => {
    const { notifier, shown } = setup({ foreground: true });
    notifier.handle(event());
    expect(shown).toHaveLength(1);
    expect(shown[0]).toMatchObject({ title: '🔄 发现远端分支更新', timeoutType: 'never', silent: false });
  });

  it('suppresses deploy result notifications while the window is foreground', () => {
    const { notifier, shown } = setup({ foreground: true });
    notifier.handle(event({ kind: 'deploySuccess', message: 'ok' }));
    notifier.handle(event({ kind: 'deployFailed', message: 'failed' }));
    expect(shown).toHaveLength(0);
  });

  it('shows background deploy results and navigates on click', () => {
    const { notifier, shown, clickHandlers, clicks } = setup({ foreground: false });
    notifier.handle(event({ kind: 'deployFailed', trigger: 'auto', message: 'MES 前端：自动发布失败' }));
    expect(shown).toHaveLength(1);
    expect(shown[0]).toMatchObject({ title: '❌ 监听自动发布失败', body: 'MES 前端：自动发布失败' });
    clickHandlers[0]!();
    expect(clicks).toEqual([{ configId: 'multi', pendingCommit: 'b'.repeat(40) }]);
  });

  it('does nothing when system notifications are unsupported', () => {
    const { notifier, shown } = setup({ supported: false });
    notifier.handle(event());
    expect(shown).toHaveLength(0);
  });
});
