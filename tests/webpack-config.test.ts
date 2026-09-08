import { mainConfig } from '../webpack.main.config';
import { rendererConfig } from '../webpack.renderer.config';

describe('webpack configuration isolation', () => {
  it('does not let renderer CSS rules mutate the main-process rules', () => {
    const mainRules = mainConfig.module?.rules || [];
    const rendererRules = rendererConfig.module?.rules || [];
    expect(mainRules.some((rule) => rule && typeof rule === 'object' && 'test' in rule && String(rule.test).includes('css'))).toBe(false);
    expect(rendererRules.some((rule) => rule && typeof rule === 'object' && 'test' in rule && String(rule.test).includes('css'))).toBe(true);
    expect(mainConfig.plugins).not.toBe(rendererConfig.plugins);
    expect(mainRules).not.toBe(rendererRules);
  });

  it('uses an eval-free renderer source map for the strict CSP', () => {
    expect(rendererConfig.devtool).toBe('source-map');
  });
});
