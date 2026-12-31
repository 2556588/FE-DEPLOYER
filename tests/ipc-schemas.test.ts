import { appSettingsSaveArgsSchema, branchMonitorResolveArgsSchema, deployStartArgsSchema, parseIpcArgs, runtimeCredentialsSchema } from '../src/main/ipc/schemas';
import {
  bundleImportArgsSchema,
  devServerStartArgsSchema,
  projectSaveArgsSchema,
  vaultRunCommandArgsSchema,
  vaultSaveArgsSchema,
} from '../src/main/ipc/workbench-schemas';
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

  it('validates workbench channel payloads', () => {
    expect(projectSaveArgsSchema.safeParse([{ name: 'demo', devCommands: [{ label: 'dev', program: 'npm.cmd', source: 'script' }] }]).success).toBe(true);
    expect(projectSaveArgsSchema.safeParse([{ name: 'demo', injected: 1 }]).success).toBe(false);
    expect(projectSaveArgsSchema.safeParse([{ name: 'demo' }, { ['p1']: { TOKEN: 'x' } }]).success).toBe(true);

    // dev-server:start 的 env 只能由主进程解密注入，渲染层传入直接拒绝
    expect(devServerStartArgsSchema.safeParse([{ directory: 'C:/x', program: 'npm.cmd', presetId: 'p', projectId: 'proj' }]).success).toBe(true);
    expect(devServerStartArgsSchema.safeParse([{ directory: 'C:/x', program: 'npm.cmd', env: { A: 'b' } }]).success).toBe(false);

    expect(vaultSaveArgsSchema.safeParse([{ kind: 'link', scope: 'global', title: '入口', url: 'https://example.com' }]).success).toBe(true);
    expect(vaultRunCommandArgsSchema.safeParse([{ entryId: 'e1', confirmed: true }]).success).toBe(true);
    expect(vaultRunCommandArgsSchema.safeParse([{ entryId: 'e1', confirmed: false }]).success).toBe(false);
    expect(vaultRunCommandArgsSchema.safeParse([{ entryId: 'e1' }]).success).toBe(false);

    expect(bundleImportArgsSchema.safeParse(['C:/bundle.json', { conflictStrategy: 'duplicate' }]).success).toBe(true);
    expect(bundleImportArgsSchema.safeParse(['C:/bundle.json', { conflictStrategy: 'overwrite' }]).success).toBe(false);

    // deploy:start 的工作台冲突门禁字段
    const config = { ...structuredClone(DEFAULT_CONFIG), id: 'demo', displayName: 'Demo' };
    expect(deployStartArgsSchema.safeParse([{ config, stopConflictingDevServers: true }]).success).toBe(true);
    expect(deployStartArgsSchema.safeParse([{ config, forceIgnoreDevServer: true }]).success).toBe(true);
  });
});
