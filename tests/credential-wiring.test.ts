import { describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG } from '../src/shared/config-schema';
import type { PublicDeployConfig, ServerAuthentication, StoredDeployConfig } from '../src/shared/config-types';
import { MemorySecretStorage } from '../src/main/services/secret-storage';
import { editableToStored } from '../src/main/ipc/credential-wiring';

/** ServerAuthentication 是判别联合，仅在 password 类型下读取 encryptedPassword。 */
function encryptedPasswordOf(authentication: ServerAuthentication): string | undefined {
  return authentication.type === 'password' ? authentication.encryptedPassword : undefined;
}

/** 构造带一个附加环境（staging）+ 一个附加环境（prod）的公开配置。 */
function makeConfig(): PublicDeployConfig {
  const base = structuredClone(DEFAULT_CONFIG) as unknown as PublicDeployConfig;
  // 顶层认证默认勾选「记住密码」，与附加环境保持一致，便于验证凭据归属路由。
  base.server = {
    ...structuredClone(base.server),
    authentication: { type: 'password', savePassword: true, hasSavedCredential: false },
  };
  const environment = (id: string, host: string): NonNullable<PublicDeployConfig['environments']>[number] => ({
    id,
    name: id.toUpperCase(),
    server: {
      ...structuredClone(base.server),
      host,
      remotePath: `/srv/${id}`,
      authentication: { type: 'password', savePassword: true, hasSavedCredential: false },
    },
  });
  return { ...base, environments: [environment('staging', 'staging.example.com'), environment('prod', 'prod.example.com')] };
}

/** 构造已保存凭据的存储配置：顶层 / staging / prod 各有一份互不相同的加密密码。 */
function makeExisting(): StoredDeployConfig {
  const config = makeConfig() as unknown as StoredDeployConfig;
  const withSaved = (host: string, encrypted: string): StoredDeployConfig['server'] => ({
    ...structuredClone(config.server),
    host,
    authentication: { type: 'password', savePassword: true, encryptedPassword: encrypted },
  });
  return {
    ...config,
    server: withSaved('top.example.com', 'saved-top'),
    environments: [
      { ...config.environments![0]!, server: withSaved('staging.example.com', 'saved-staging') },
      { ...config.environments![1]!, server: withSaved('prod.example.com', 'saved-prod') },
    ],
  };
}

describe('editableToStored 凭据归属', () => {
  it('environmentId 指向附加环境时：仅该环境接收本次输入，顶层不串台', async () => {
    const storage = new MemorySecretStorage();
    const stored = await editableToStored(makeConfig(), undefined, { password: 'staging-pass' }, storage, true, 'staging');
    expect(encryptedPasswordOf(stored.server.authentication)).toBeUndefined();
    const staging = stored.environments!.find((item) => item.id === 'staging')!;
    const prod = stored.environments!.find((item) => item.id === 'prod')!;
    expect(await storage.decrypt(encryptedPasswordOf(staging.server.authentication)!)).toBe('staging-pass');
    expect(encryptedPasswordOf(prod.server.authentication)).toBeUndefined();
  });

  it('无 environmentId 或 environmentId=default 时：本次输入写入顶层，环境不接收', async () => {
    const storage = new MemorySecretStorage();
    const stored = await editableToStored(makeConfig(), undefined, { password: 'top-pass' }, storage, true);
    expect(await storage.decrypt(encryptedPasswordOf(stored.server.authentication)!)).toBe('top-pass');
    for (const environment of stored.environments!) {
      expect(encryptedPasswordOf(environment.server.authentication)).toBeUndefined();
    }
    const byExplicitDefault = await editableToStored(makeConfig(), undefined, { password: 'top-pass' }, storage, true, 'default');
    expect(await storage.decrypt(encryptedPasswordOf(byExplicitDefault.server.authentication)!)).toBe('top-pass');
  });

  it('保存附加环境凭据时：顶层与未选中环境保留各自已保存凭据', async () => {
    const storage = new MemorySecretStorage();
    const stored = await editableToStored(makeConfig(), makeExisting(), { password: 'new-staging-pass' }, storage, true, 'staging');
    expect(encryptedPasswordOf(stored.server.authentication)).toBe('saved-top');
    const staging = stored.environments!.find((item) => item.id === 'staging')!;
    const prod = stored.environments!.find((item) => item.id === 'prod')!;
    expect(await storage.decrypt(encryptedPasswordOf(staging.server.authentication)!)).toBe('new-staging-pass');
    expect(encryptedPasswordOf(prod.server.authentication)).toBe('saved-prod');
  });

  it('已存凭据在本次无输入时被沿用；未勾选记住时不加密', async () => {
    const storage = new MemorySecretStorage();
    const carried = await editableToStored(makeConfig(), makeExisting(), undefined, storage, true, 'staging');
    const staging = carried.environments!.find((item) => item.id === 'staging')!;
    expect(encryptedPasswordOf(staging.server.authentication)).toBe('saved-staging');

    const noPersistConfig = makeConfig();
    noPersistConfig.server.authentication.savePassword = false;
    const notSaved = await editableToStored(noPersistConfig, undefined, { password: 'secret' }, storage, true);
    expect(encryptedPasswordOf(notSaved.server.authentication)).toBeUndefined();
  });
});
