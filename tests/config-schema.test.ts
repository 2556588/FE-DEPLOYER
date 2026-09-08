import { readFileSync } from 'node:fs';
import path from 'node:path';
import { cloneConfig, CURRENT_CONFIG_SCHEMA_VERSION, DEFAULT_CONFIG, parseDeployConfig, safeParseDeployConfig } from '../src/shared/config-schema';

describe('deploy config schema', () => {
  it('defaults artifact and dependency policies for existing configurations', () => {
    const config = parseDeployConfig({ id: 'demo', displayName: 'Demo' });

    expect(config.source.artifactPolicy).toBe('preserve');
    expect(config.source.dependencyInstallPolicy).toBe('always');
    expect(config.project.installDependencies).toBe(true);
  });

  it('provides the requested safe defaults', () => {
    const config = parseDeployConfig({ ...DEFAULT_CONFIG, id: 'demo', displayName: 'Demo' });
    expect(config.project.artifactDirectory).toBe('build');
    expect(config.source.checkoutMode).toBe('switchCurrent');
    expect(config.source.dirtyWorkspacePolicy).toBe('block');
    expect(config.project.install).toEqual({ program: 'npm', args: ['ci'] });
    expect(config.schemaVersion).toBe(CURRENT_CONFIG_SCHEMA_VERSION);
  });

  it('migrates away the legacy source provider field because every source is a local Git checkout', () => {
    const config = parseDeployConfig({
      ...DEFAULT_CONFIG,
      source: {
        ...DEFAULT_CONFIG.source,
        provider: 'codeup',
      },
    });

    expect(config.source).not.toHaveProperty('provider');
  });

  it('rejects schema versions newer than the runtime authority', () => {
    expect(safeParseDeployConfig({ ...DEFAULT_CONFIG, schemaVersion: CURRENT_CONFIG_SCHEMA_VERSION + 1 }).success).toBe(false);
  });

  it('keeps the checked-in JSON Schema aligned with the Zod authority', () => {
    const jsonSchema = JSON.parse(readFileSync(path.join(process.cwd(), 'schemas', 'fe-deploy.schema.json'), 'utf8')) as {
      properties: Record<string, { default?: unknown; type?: string; minimum?: number; maximum?: number; enum?: string[] }>;
    };
    expect(jsonSchema.properties.schemaVersion).toMatchObject({
      type: 'integer',
      minimum: 1,
      maximum: CURRENT_CONFIG_SCHEMA_VERSION,
      default: CURRENT_CONFIG_SCHEMA_VERSION,
    });
    const sourceProperties = (jsonSchema as { properties: { source: { properties: Record<string, { enum?: string[] }> } } }).properties.source.properties;
    expect(sourceProperties).not.toHaveProperty('provider');
    expect(sourceProperties.checkoutMode?.enum).toEqual(['switchCurrent', 'temporaryWorktree', 'currentWorkspace']);
    expect(sourceProperties.dependencyInstallPolicy?.enum).toEqual(['always', 'ifMissing', 'ifLockChanged']);
    const deploymentProperties = (jsonSchema as { properties: { deployment: { properties: Record<string, { enum?: string[] }> } } }).properties.deployment.properties;
    expect(deploymentProperties.strategy?.enum).toEqual(['replace', 'atomic', 'merge', 'inplace']);
    expect(parseDeployConfig(DEFAULT_CONFIG).schemaVersion).toBe(jsonSchema.properties.schemaVersion?.default);
  });

  it('normalizes in-place package retention to the current and previous package', () => {
    const config = parseDeployConfig({
      ...DEFAULT_CONFIG,
      id: 'inplace-retention',
      displayName: 'In-place retention',
      deployment: {
        ...DEFAULT_CONFIG.deployment,
        strategy: 'inplace',
        keepReleases: 0,
      },
    });

    expect(config.deployment.keepReleases).toBe(2);
  });

  it('rejects unsafe ids and keeps clone isolated', () => {
    const invalid = safeParseDeployConfig({ ...DEFAULT_CONFIG, id: '../bad', displayName: 'Bad' });
    expect(invalid.success).toBe(false);
    const copy = cloneConfig(DEFAULT_CONFIG);
    copy.project.requiredFiles.push('release.json');
    expect(DEFAULT_CONFIG.project.requiredFiles).not.toContain('release.json');
  });
});
