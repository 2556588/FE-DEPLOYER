import { WORKBENCH_MODULES, visibleModules, isModuleEnabled } from '../src/renderer/module-registry';

describe('module registry', () => {
  it('registers the deploy module as available and projects/vault as placeholders', () => {
    const byId = Object.fromEntries(WORKBENCH_MODULES.map((module) => [module.id, module]));
    expect(byId.deploy?.available).toBe(true);
    expect(byId.deploy?.title).toBe('发布中心');
    expect(byId.projects?.available).toBe(false);
    expect(byId.projects?.title).toBe('项目中心');
    expect(byId.vault?.available).toBe(false);
    expect(byId.vault?.title).toBe('环境与片段');
  });

  it('treats missing enabledModules keys as enabled and explicit false as disabled', () => {
    expect(isModuleEnabled('deploy', undefined)).toBe(true);
    expect(isModuleEnabled('deploy', {})).toBe(true);
    expect(isModuleEnabled('deploy', { deploy: false })).toBe(false);
    expect(isModuleEnabled('projects', { deploy: false })).toBe(true);
  });

  it('visibleModules filters disabled modules and keeps the sidebar order', () => {
    expect(visibleModules(undefined).map((module) => module.id)).toEqual(['deploy', 'projects', 'vault']);
    expect(visibleModules({ projects: false, vault: false }).map((module) => module.id)).toEqual(['deploy']);
  });
});
