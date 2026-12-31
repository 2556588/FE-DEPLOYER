import type { WorkbenchModuleDescriptor } from '../shared/module-types';

/**
 * 工作台模块注册表：侧边栏、命令面板与 enabledModules 开关共用。
 * `available: false` 的模块在 v1 仅占位展示（Task 8 落地 projects / vault 界面）。
 */
export interface WorkbenchModuleRegistration extends WorkbenchModuleDescriptor {
  /** v1 已实现可切换的模块为 true；占位模块为 false。 */
  available: boolean;
}

export const WORKBENCH_MODULES: WorkbenchModuleRegistration[] = [
  { id: 'deploy', title: '发布中心', description: '构建、预览与安全发布到远端服务器', order: 1, available: true },
  { id: 'projects', title: '项目中心', description: '本地项目、Dev Server 托管与端口管理', order: 2, available: false },
  { id: 'vault', title: '环境与片段', description: '环境入口、加密凭证与常用命令', order: 3, available: false },
];

/** enabledModules 缺省键视为开启；显式 false 才隐藏。 */
export function isModuleEnabled(moduleId: string, enabledModules: Record<string, boolean> | undefined): boolean {
  return enabledModules?.[moduleId] !== false;
}

/** 按设置过滤并排序后的模块清单（占位模块保留，供侧边栏展示「即将提供」）。 */
export function visibleModules(enabledModules: Record<string, boolean> | undefined): WorkbenchModuleRegistration[] {
  return WORKBENCH_MODULES
    .filter((module) => isModuleEnabled(module.id, enabledModules))
    .sort((a, b) => a.order - b.order);
}
