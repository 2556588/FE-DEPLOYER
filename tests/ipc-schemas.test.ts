import { appSettingsSaveArgsSchema, branchMonitorResolveArgsSchema, deployStartArgsSchema, parseIpcArgs, runtimeCredentialsSchema } from '../src/main/ipc/schemas';
import { DEFAULT_CONFIG } from '../src/shared/config-schema';

describe('IPC input schemas', () => {
  it('accepts a complete deploy request and rejects unknown credential fields', () => {
    const config = { ...structuredClone(DEFAULT_CONFIG), id: 'demo', displayName: 'Demo' };
    expect(deployStartArgsSchema.safeParse([{ config, credentials: { password: 'secret' }, trustUnknownHost: false }]).success).toBe(true);
    expect(runtimeCredentialsSchema.safeParse({ password: 'secret', injected: true }).success).toBe(false);
  });

  it('validates multi-environment deploy fields', () => {
    const config = { ...structuredClone(DEFAULT_CONFIG), id: 'demo', displayName: 'Demo' };
    expect(deployStartArgsSchema.safeParse([{ config, environmentIds: ['default', 'env-a'], releaseNotesByEnvironment: { 'env-a': '更新说明' } }]).success).toBe(true);
    expect(deployStartArgsSchema.safeParse([{ config, environmentIds: ['../bad'] }]).success).toBe(false);
    expect(deployStartArgsSchema.safeParse([{ config, environmentIds: [] }]).success).toBe(true);
    expect(deployStartArgsSchema.safeParse([{ config, releaseNotesByEnvironment: { 'env-a': 'x'.repeat(4097) } }]).success).toBe(false);
    expect(deployStartArgsSchema.safeParse([{ config, releaseNotesByEnvironment: { 'bad id': '说明' } }]).success).toBe(false);
  });

  it('turns malformed arguments into a user-facing IPC error', () => {
    expect(() => parseIpcArgs(deployStartArgsSchema, [{ config: { id: '../bad' } }])).toThrow('IPC 输入无效');
  });

  it('validates app settings payloads and rejects unknown fields', () => {
    expect(appSettingsSaveArgsSchema.safeParse([{ updateFeedUrl: 'https://github.com/a/b/releases/latest/download', autoCheckUpdates: false }]).success).toBe(true);
    expect(appSettingsSaveArgsSchema.safeParse([{}]).success).toBe(true);
    expect(appSettingsSaveArgsSchema.safeParse([{ injected: true }]).success).toBe(false);
  });

  it('validates branch monitor resolution actions and notes', () => {
    expect(branchMonitorResolveArgsSchema.safeParse(['demo', 'publish', '更新说明']).success).toBe(true);
    expect(branchMonitorResolveArgsSchema.safeParse(['../demo', 'publish']).success).toBe(false);
    expect(branchMonitorResolveArgsSchema.safeParse(['demo', 'unexpected']).success).toBe(false);
    expect(branchMonitorResolveArgsSchema.safeParse(['demo', 'publish', 'x'.repeat(4097)]).success).toBe(false);
  });
});
