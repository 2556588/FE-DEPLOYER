import { DEFAULT_APP_SETTINGS } from '../services/app-settings';
import type { AppSettingsService } from '../services/app-settings';
import type { ProjectRegistry } from '../services/project-registry';
import type { VaultService } from '../services/vault-service';
import type { ClipboardGuard } from '../services/clipboard-guard';
import type { PlatformAdapter } from '../platform/platform-adapter';
import { UserFacingError } from '../../shared/errors';
import { vaultRunCommandArgsSchema, vaultSaveArgsSchema } from './workbench-schemas';
import { idArgsSchema, noArgsSchema } from './schemas';
import type { WorkbenchHandle } from './project-handlers';

export interface VaultHandlersDeps {
  vault?: VaultService;
  projects?: ProjectRegistry;
  clipboardGuard?: ClipboardGuard;
  platform?: PlatformAdapter;
  appSettings?: AppSettingsService;
}

/** 环境与凭证库的 IPC 通道注册：密文永不离开主进程，明文仅在显式 reveal/copy 时解密。 */
export function registerVaultHandlers(handle: WorkbenchHandle, deps: VaultHandlersDeps): void {
  const vault = (): VaultService => {
    if (!deps.vault) throw new UserFacingError('workbench-unavailable', '凭证库服务未初始化');
    return deps.vault;
  };
  const platform = (): PlatformAdapter => {
    if (!deps.platform) throw new UserFacingError('workbench-unavailable', '平台适配服务未初始化');
    return deps.platform;
  };

  handle('vault:list', noArgsSchema, () => deps.vault?.list() ?? []);
  handle('vault:save', vaultSaveArgsSchema, (args) => vault().save(args[0] as never, args[1] as never));
  handle('vault:delete', idArgsSchema, (args) => vault().delete(args[0] as string));
  handle('vault:reveal-secret', idArgsSchema, (args) => vault().revealSecret(args[0] as string));
  handle('vault:copy-secret', idArgsSchema, async (args) => {
    const revealed = await vault().revealSecret(args[0] as string);
    const secret = revealed.secret ?? '';
    if (!secret) return { ok: false, message: '该凭据尚未保存密文，无内容可复制' };
    if (!deps.clipboardGuard) throw new UserFacingError('workbench-unavailable', '剪贴板守卫未初始化');
    const seconds = deps.appSettings ? (await deps.appSettings.get()).clipboardClearSeconds : DEFAULT_APP_SETTINGS.clipboardClearSeconds;
    await deps.clipboardGuard.copySecret(secret, seconds);
    return { ok: true, clearedAfterSeconds: seconds };
  });
  handle('vault:run-command', vaultRunCommandArgsSchema, async (args) => {
    const request = args[0] as { entryId: string; projectId?: string; confirmed: true };
    const entries = await vault().list();
    const entry = entries.find((item) => item.id === request.entryId);
    if (!entry || entry.kind !== 'command') {
      throw new UserFacingError('vault-not-found', `命令条目不存在：${request.entryId}`);
    }
    const settings = deps.appSettings ? await deps.appSettings.get() : DEFAULT_APP_SETTINGS;
    // 结构化命令 → 可见外部终端；cwd 按作用域解析（global+project 必须先选定项目）。
    const cwd = entry.cwdScope === 'custom'
      ? entry.customCwd
      : await resolveProjectCwd(deps.projects, request.projectId ?? entry.projectId);
    if (!cwd) {
      throw new UserFacingError('vault-cwd-missing', '命令缺少工作目录：请先绑定项目目录，或在条目中补全自定义目录');
    }
    await platform().openCommandInTerminal(cwd, { program: entry.program, args: entry.args }, settings.preferredTerminal);
    return { ok: true, cwd };
  });
}

async function resolveProjectCwd(projects: ProjectRegistry | undefined, projectId: string | undefined): Promise<string | undefined> {
  if (!projectId) return undefined;
  if (!projects) return undefined;
  const project = await projects.get(projectId);
  return project.directory.trim() || undefined;
}
