import type {
  PublicDeployConfig,
  RuntimeCredentials,
  ServerAuthentication,
  StoredDeployConfig,
} from '../../shared/config-types';
import { parseDeployConfig } from '../../shared/config-schema';
import type { SecretStorageAdapter } from '../services/secret-storage';

/**
 * 把界面提交的配置与已保存的加密凭据合并为可落盘的存储配置。
 *
 * 凭据归属规则（由 environmentId 决定）：
 * - environmentId 为空或 'default'：本次输入的凭据写入顶层 server.authentication（默认环境）；
 * - environmentId 指向某个附加环境：仅该环境的 server.authentication 接收本次输入，
 *   其余环境与顶层沿用各自已保存的加密凭据，互不串台。
 */
export async function editableToStored(
  editable: PublicDeployConfig,
  existing: StoredDeployConfig | undefined,
  credentials: RuntimeCredentials | undefined,
  secretStorage: SecretStorageAdapter,
  persistCredential = true,
  environmentId?: string,
): Promise<StoredDeployConfig> {
  const credentialEnvironmentId = environmentId && environmentId !== 'default' ? environmentId : undefined;
  // 附加环境选中时，顶层不接收本次输入，避免把 staging 的密码写进默认环境。
  const topLevelCredentials = credentialEnvironmentId ? undefined : credentials;
  const stored = {
    ...editable,
    server: {
      ...editable.server,
      authentication: await wireAuthentication(editable.server.authentication, existing?.server.authentication, topLevelCredentials, persistCredential, secretStorage),
    },
  } as unknown as StoredDeployConfig;
  // 各环境的凭据独立挂靠在环境的 authentication 里；当前选中环境才接收本次输入的凭据。
  if (editable.environments?.length) {
    stored.environments = await Promise.all(editable.environments.map(async (environment) => {
      const existingEnvironment = existing?.environments?.find((item) => item.id === environment.id);
      const environmentCredentials = environment.id === credentialEnvironmentId ? credentials : undefined;
      return {
        ...environment,
        server: {
          ...environment.server,
          authentication: await wireAuthentication(environment.server.authentication, existingEnvironment?.server.authentication, environmentCredentials, persistCredential, secretStorage),
        },
      } as NonNullable<StoredDeployConfig['environments']>[number];
    }));
  }
  return parseDeployConfig(stored);
}

/** 把界面提交的认证配置与已保存的加密凭据合并：勾选记住且本次有输入则加密，否则沿用已保存凭据。 */
async function wireAuthentication(
  authenticationInput: PublicDeployConfig['server']['authentication'],
  existingAuthentication: StoredDeployConfig['server']['authentication'] | undefined,
  credentials: RuntimeCredentials | undefined,
  persistCredential: boolean,
  secretStorage: SecretStorageAdapter,
): Promise<ServerAuthentication> {
  const authentication: ServerAuthentication = authenticationInput.type === 'password'
    ? { type: 'password', savePassword: authenticationInput.savePassword }
    : { type: 'privateKey', savePassword: authenticationInput.savePassword };
  if (persistCredential && authentication.savePassword && credentials) {
    if (authentication.type === 'password' && credentials.password) authentication.encryptedPassword = await secretStorage.encrypt(credentials.password);
    if (authentication.type === 'privateKey' && credentials.privateKey) authentication.encryptedPrivateKey = await secretStorage.encrypt(credentials.privateKey);
  } else if (persistCredential && authentication.savePassword && existingAuthentication?.type === authentication.type) {
    if (authentication.type === 'password' && existingAuthentication.type === 'password') authentication.encryptedPassword = existingAuthentication.encryptedPassword;
    if (authentication.type === 'privateKey' && existingAuthentication.type === 'privateKey') authentication.encryptedPrivateKey = existingAuthentication.encryptedPrivateKey;
  } else if (!persistCredential && existingAuthentication?.type === authentication.type) {
    if (authentication.type === 'password' && existingAuthentication.type === 'password') authentication.encryptedPassword = existingAuthentication.encryptedPassword;
    if (authentication.type === 'privateKey' && existingAuthentication.type === 'privateKey') authentication.encryptedPrivateKey = existingAuthentication.encryptedPrivateKey;
  }
  return authentication;
}
