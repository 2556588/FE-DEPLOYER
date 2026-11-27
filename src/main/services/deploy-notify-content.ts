import type { DeploymentResult } from '../../shared/config-types';

const MAX_BODY_LENGTH = 180;

/**
 * 用户主动取消时窗口大概率还在前台（取消按钮就在页面上），
 * 不需要系统通知打扰；其余终态（成功/失败/部分成功/已回滚/结果不确定）都提示。
 */
export function shouldNotifyDeployResult(status: DeploymentResult['status']): boolean {
  return status !== 'cancelled';
}

/**
 * 构建发布结果对应的通知文案。纯函数、无 electron 依赖，便于单元测试。
 */
export function buildDeployNotificationContent(result: DeploymentResult): { title: string; body: string } {
  const scope = result.branch?.trim() ? `分支 ${result.branch.trim()}` : '当前工作区';
  switch (result.status) {
    case 'success': {
      const duration = formatDeployDuration(sumPhaseMs(result.metrics));
      const suffix = duration ? `，耗时 ${duration}` : '';
      return { title: '✅ 发布成功', body: `${scope}：${result.message}${suffix}`.slice(0, MAX_BODY_LENGTH) };
    }
    case 'failed':
      return { title: '❌ 发布失败', body: truncate(`${scope}：${result.message}`) };
    case 'partialSuccess':
    case 'rolledBack':
    case 'uncertain':
      return { title: '⚠️ 发布结果需确认', body: truncate(`${scope}：${result.message}`) };
    default:
      return { title: '发布已结束', body: truncate(result.message) };
  }
}

function truncate(text: string): string {
  const normalized = text.trim();
  if (normalized.length <= MAX_BODY_LENGTH) return normalized;
  return `${normalized.slice(0, MAX_BODY_LENGTH)}…`;
}

function sumPhaseMs(metrics: DeploymentResult['metrics']): number {
  return Object.values(metrics?.phaseMs || {}).reduce((total, value) => total + Math.max(0, value || 0), 0);
}

function formatDeployDuration(totalMs: number): string | undefined {
  if (totalMs <= 0) return undefined;
  const totalSeconds = Math.floor(totalMs / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return `${hours} 小时 ${minutes} 分`;
  if (minutes > 0) return `${minutes} 分 ${seconds} 秒`;
  return `${seconds} 秒`;
}
