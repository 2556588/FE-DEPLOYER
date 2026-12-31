import path from 'node:path';
import { DEFAULT_APP_SETTINGS } from '../services/app-settings';
import type { AppSettingsService } from '../services/app-settings';
import type { ConfigRegistry } from '../services/config-registry';
import type { DevServerManager } from '../services/dev-server-manager';
import type { ProjectRegistry } from '../services/project-registry';
import { readPackageScripts, scanProjectRoots } from '../services/project-scanner';
import type { PlatformAdapter } from '../platform/platform-adapter';
import type { HotkeyManager } from '../hotkey-manager';
import { UserFacingError } from '../../shared/errors';
import {
  devServerIdArgsSchema,
  devServerStartArgsSchema,
  hotkeyStatusArgsSchema,
  pidArgsSchema,
  projectFindArgsSchema,
  projectSaveArgsSchema,
  revealEnvArgsSchema,
  workbenchLauncherArgsSchema,
  workbenchUrlArgsSchema,
} from './workbench-schemas';
import { idArgsSchema, noArgsSchema } from './schemas';

export type WorkbenchHandle = (
  channel: string,
  schema: Parameters<typeof import('./schemas').parseIpcArgs>[0],
  handler: (args: unknown[]) => unknown,
) => void;

export interface ProjectHandlersDeps {
  configs: ConfigRegistry;
  projects?: ProjectRegistry;
  vault?: { unlinkProject(projectId: string): Promise<void> };
  devServer?: DevServerManager;
  platform?: PlatformAdapter;
  appSettings?: AppSettingsService;
  hotkey?: HotkeyManager;
}

const requireService = <T>(service: T | undefined, label: string): T => {
  if (!service) throw new UserFacingError('workbench-unavailable', `${label}服务未初始化`);
  return service;
};

/** 项目中心 / Dev Server / 端口 / 工作台工具的 IPC 通道注册。 */
export function registerProjectHandlers(handle: WorkbenchHandle, deps: ProjectHandlersDeps): void {
  const projects = () => requireService(deps.projects, '项目中心');
  const devServer = () => requireService(deps.devServer, '托管服务');
  const platform = () => requireService(deps.platform, '平台适配');

  handle('projects:list', noArgsSchema, () => deps.projects?.list() ?? []);
  handle('projects:get', idArgsSchema, (args) => projects().get(args[0] as string));
  handle('projects:save', projectSaveArgsSchema, (args) => projects().save(args[0] as never, args[1] as never, args[2] as never));
  handle('projects:delete', idArgsSchema, async (args) => {
    const id = args[0] as string;
    await projects().delete(id);
    // 删除项目时同步迁移其名下 Vault 条目到全局作用域（绝不静默删除）。
    await deps.vault?.unlinkProject(id);
  });
  handle('projects:find-by-directory', projectFindArgsSchema, (args) => deps.projects?.findByDirectory(args[0] as string) ?? Promise.resolve(undefined));
  handle('projects:reveal-env', revealEnvArgsSchema, (args) => projects().revealEnv(args[0] as string, args[1] as string));
  handle('projects:discover-scripts', projectFindArgsSchema, (args) => {
    const directory = args[0] as string;
    return deps.projects ? projects().discoverScripts(directory) : readPackageScripts(directory);
  });
  handle('projects:suggest', noArgsSchema, async () => {
    const summaries = await deps.configs.list();
    return deps.projects ? projects().suggestFromDeployConfigs(summaries) : [];
  });
  handle('projects:scan', noArgsSchema, async () => {
    const settings = deps.appSettings ? await deps.appSettings.get() : DEFAULT_APP_SETTINGS;
    return scanProjectRoots(settings.scanRoots);
  });

  handle('dev-server:list', noArgsSchema, () => deps.devServer?.list() ?? []);
  handle('dev-server:start', devServerStartArgsSchema, async (args) => {
    const request = args[0] as { directory: string; program: string; args?: string[]; label?: string; projectId?: string; presetId?: string };
    // 环境变量只能来自主进程内解密（渲染层不可传入明文/密文）。
    const env = request.projectId && request.presetId
      ? await projects().revealEnv(request.projectId, request.presetId)
      : undefined;
    return devServer().start({ ...request, env });
  });
  handle('dev-server:stop', devServerIdArgsSchema, (args) => devServer().stop(args[0] as string));
  handle('dev-server:restart', devServerIdArgsSchema, (args) => devServer().restart(args[0] as string));
  handle('dev-server:logs', devServerIdArgsSchema, (args) => deps.devServer?.getLogs(args[0] as string) ?? []);

  handle('ports:list', noArgsSchema, () => deps.platform?.listListeningPorts() ?? []);
  handle('ports:kill', pidArgsSchema, (args) => platform().killProcessTree(args[0] as number));

  handle('workbench:launchers', noArgsSchema, () => deps.platform?.detectLaunchers() ?? []);
  handle('workbench:open-in-launcher', workbenchLauncherArgsSchema, (args) => platform().openInLauncher(args[0] as never, args[1] as string, args[2] as string | undefined));
  handle('workbench:open-url', workbenchUrlArgsSchema, (args) => platform().openExternalUrl(args[0] as string));
  handle('workbench:hotkey-status', hotkeyStatusArgsSchema, () => ({
    accelerator: deps.hotkey?.current(),
    registered: Boolean(deps.hotkey?.current()),
  }));
}

/** bundle 导出包默认文件名（时间戳命名，写入用户选择的目录）。 */
export function bundleExportFileName(now = new Date()): string {
  return `fe-workbench-bundle-${now.toISOString().replace(/[:.]/gu, '-')}.json`;
}

export function joinBundleExportPath(directory: string, now = new Date()): string {
  return path.join(directory, bundleExportFileName(now));
}
