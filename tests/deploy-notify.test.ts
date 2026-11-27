import { describe, expect, it } from 'vitest';
import type { DeploymentResult } from '../src/shared/config-types';
import { buildDeployNotificationContent, shouldNotifyDeployResult } from '../src/main/services/deploy-notify-content';

function makeResult(overrides: Partial<DeploymentResult> = {}): DeploymentResult {
  return {
    sessionId: 'session-1',
    releaseId: 'release-1',
    status: 'success',
    message: '构建、上传、解压和健康检查均已完成',
    ...overrides,
  };
}

describe('shouldNotifyDeployResult', () => {
  it('对用户主动取消不发送通知', () => {
    expect(shouldNotifyDeployResult('cancelled')).toBe(false);
  });

  it('对其余终态都发送通知', () => {
    const statuses: DeploymentResult['status'][] = ['success', 'failed', 'partialSuccess', 'rolledBack', 'uncertain'];
    for (const status of statuses) expect(shouldNotifyDeployResult(status)).toBe(true);
  });
});

describe('buildDeployNotificationContent', () => {
  it('成功通知包含分支与耗时', () => {
    const content = buildDeployNotificationContent(makeResult({
      branch: 'main',
      metrics: { phaseMs: { building: 83_000, uploading: 40_000 } },
    }));
    expect(content.title).toContain('发布成功');
    expect(content.body).toContain('分支 main');
    expect(content.body).toContain('耗时 2 分 3 秒');
  });

  it('成功但缺少分支时使用工作区描述', () => {
    const content = buildDeployNotificationContent(makeResult({ branch: undefined }));
    expect(content.body).toContain('当前工作区');
  });

  it('失败通知包含错误信息', () => {
    const content = buildDeployNotificationContent(makeResult({ status: 'failed', message: '构建命令退出码 1' }));
    expect(content.title).toContain('发布失败');
    expect(content.body).toContain('构建命令退出码 1');
  });

  it('部分成功、已回滚和结果不确定归为需确认', () => {
    for (const status of ['partialSuccess', 'rolledBack', 'uncertain'] as const) {
      const content = buildDeployNotificationContent(makeResult({ status, message: '健康检查失败' }));
      expect(content.title).toContain('需确认');
      expect(content.body).toContain('健康检查失败');
    }
  });

  it('超长错误信息会被截断并保留省略号', () => {
    const content = buildDeployNotificationContent(makeResult({
      status: 'failed',
      message: '错误'.repeat(200),
    }));
    expect(content.body.length).toBeLessThanOrEqual(200);
    expect(content.body.endsWith('…')).toBe(true);
  });

  it('metrics 缺失时不追加耗时', () => {
    const content = buildDeployNotificationContent(makeResult({ metrics: undefined }));
    expect(content.body).not.toContain('耗时');
  });
});
