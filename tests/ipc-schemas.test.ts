import { deployStartArgsSchema, parseIpcArgs, runtimeCredentialsSchema } from '../src/main/ipc/schemas';
import { DEFAULT_CONFIG } from '../src/shared/config-schema';

describe('IPC input schemas', () => {
  it('accepts a complete deploy request and rejects unknown credential fields', () => {
    const config = { ...structuredClone(DEFAULT_CONFIG), id: 'demo', displayName: 'Demo' };
    expect(deployStartArgsSchema.safeParse([{ config, credentials: { password: 'secret' }, trustUnknownHost: false }]).success).toBe(true);
    expect(runtimeCredentialsSchema.safeParse({ password: 'secret', injected: true }).success).toBe(false);
  });

  it('turns malformed arguments into a user-facing IPC error', () => {
    expect(() => parseIpcArgs(deployStartArgsSchema, [{ config: { id: '../bad' } }])).toThrow('IPC 输入无效');
  });
});
