import type { BranchMonitorNotificationEvent } from './branch-monitor-service';

const MAX_BODY_LENGTH = 180;

export interface BranchMonitorNotificationContent {
  title: string;
  body: string;
}

/** 构建监听相关的系统通知文案。纯函数、无 electron 依赖，便于单元测试。 */
export function buildMonitorNotificationContent(event: BranchMonitorNotificationEvent): BranchMonitorNotificationContent {
  if (event.kind === 'updateAvailable') {
    const environmentNames = event.environments.map((item) => item.name).join('、') || '未指定环境';
    const subject = event.branch.trim() ? `分支 ${event.branch.trim()}` : '当前分支';
    return {
      title: '🔄 发现远端分支更新',
      body: truncate(`${event.configName} · ${subject} · ${event.commitCount ?? event.commits.length} 条新提交 · 发布到：${environmentNames}`),
    };
  }
  const title = event.kind === 'deploySuccess'
    ? event.trigger === 'auto' ? '✅ 监听自动发布成功' : '✅ 监听发布成功'
    : event.trigger === 'auto' ? '❌ 监听自动发布失败' : '❌ 监听发布失败';
  const environmentNames = event.environments.map((item) => item.name).join('、') || '未指定环境';
  const detail = event.message?.trim() || `${event.configName}：${environmentNames}`;
  return { title, body: truncate(detail) };
}

export interface MonitorNotificationLike {
  on(event: 'click', listener: () => void): unknown;
  show(): void;
}

export interface BranchMonitorNotifierOptions {
  isSupported: () => boolean;
  /** 应用是否有可见且聚焦的窗口；自动发布结果通知仅在后台（失焦/最小化）时弹。 */
  isWindowForeground: () => boolean;
  platform?: string;
  createNotification: (options: {
    title: string;
    body: string;
    silent: boolean;
    timeoutType?: 'never';
  }) => MonitorNotificationLike;
  onClick: (target: { configId: string; pendingCommit: string }) => void;
}

/**
 * 监听事件 → 系统通知：
 * - 发现更新：无论前台/后台都弹（点击进入对应配置的更新弹窗）；
 * - 自动/确认发布结果：仅窗口不在前台时弹（与手动发布结果通知一致）。
 */
export class BranchMonitorNotifier {
  constructor(private readonly options: BranchMonitorNotifierOptions) {}

  handle(event: BranchMonitorNotificationEvent): void {
    if (event.kind !== 'updateAvailable' && this.options.isWindowForeground()) return;
    if (!this.options.isSupported()) return;
    const { title, body } = buildMonitorNotificationContent(event);
    const notification = this.options.createNotification({
      title,
      body,
      silent: false,
      ...((this.options.platform ?? process.platform) === 'win32' ? { timeoutType: 'never' as const } : {}),
    });
    notification.on('click', () => {
      this.options.onClick({ configId: event.configId, pendingCommit: event.pendingCommit });
    });
    notification.show();
  }
}

function truncate(text: string): string {
  const normalized = text.trim();
  if (normalized.length <= MAX_BODY_LENGTH) return normalized;
  return `${normalized.slice(0, MAX_BODY_LENGTH)}…`;
}
