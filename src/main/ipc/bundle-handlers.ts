import type { BundleService } from '../services/bundle-service';
import { UserFacingError } from '../../shared/errors';
import {
  bundleExportArgsSchema,
  bundleImportArgsSchema,
  bundleFilePathArgsSchema,
  bundlePreviewExportArgsSchema,
} from './workbench-schemas';
import { joinBundleExportPath } from './project-handlers';
import type { WorkbenchHandle } from './project-handlers';

export interface BundleHandlersDeps {
  bundle?: BundleService;
}

/** 脱敏导出/导入包的 IPC 通道注册。 */
export function registerBundleHandlers(handle: WorkbenchHandle, deps: BundleHandlersDeps): void {
  const bundle = (): BundleService => {
    if (!deps.bundle) throw new UserFacingError('workbench-unavailable', '导出包服务未初始化');
    return deps.bundle;
  };

  handle('bundle:preview-export', bundlePreviewExportArgsSchema, (args) => bundle().previewExport(args[0] as never));
  handle('bundle:export', bundleExportArgsSchema, async (args) => {
    const [options, target] = args as [Parameters<BundleService['exportBundle']>[1], { directory: string }];
    return bundle().exportBundle(joinBundleExportPath(target.directory), options);
  });
  handle('bundle:preview-import', bundleFilePathArgsSchema, (args) => bundle().previewImport(args[0] as string));
  handle('bundle:import', bundleImportArgsSchema, (args) => bundle().importBundle(args[0] as string, args[1] as never));
}
