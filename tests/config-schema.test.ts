import { cloneConfig, DEFAULT_CONFIG, parseDeployConfig, safeParseDeployConfig } from '../src/shared/config-schema';

describe('deploy config schema', () => {
  it('defaults artifact and dependency policies for existing configurations', () => {
    const config = parseDeployConfig({ id: 'demo', displayName: 'Demo' });

    expect(config.source.artifactPolicy).toBe('preserve');
    expect(config.source.dependencyInstallPolicy).toBe('always');
  });

  it('provides the requested safe defaults', () => {
    const config = parseDeployConfig({ ...DEFAULT_CONFIG, id: 'demo', displayName: 'Demo' });
    expect(config.project.artifactDirectory).toBe('build');
    expect(config.source.checkoutMode).toBe('switchCurrent');
    expect(config.source.dirtyWorkspacePolicy).toBe('block');
    expect(config.project.install).toEqual({ program: 'npm', args: ['ci'] });
  });

  it('rejects unsafe ids and keeps clone isolated', () => {
    const invalid = safeParseDeployConfig({ ...DEFAULT_CONFIG, id: '../bad', displayName: 'Bad' });
    expect(invalid.success).toBe(false);
    const copy = cloneConfig(DEFAULT_CONFIG);
    copy.project.requiredFiles.push('release.json');
    expect(DEFAULT_CONFIG.project.requiredFiles).not.toContain('release.json');
  });
});
