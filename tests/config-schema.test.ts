import { readFileSync } from 'node:fs';
import path from 'node:path';
import {
  applyNextjsOutputMode,
  applyProjectTypePreset,
  cloneConfig,
  CURRENT_CONFIG_SCHEMA_VERSION,
  DEFAULT_CONFIG,
  NEXTJS_OUTPUT_PRESETS,
  parseDeployConfig,
  PROJECT_TYPE_PRESETS,
  resolveNextjsOutputMode,
  safeParseDeployConfig,
} from '../src/shared/config-schema';

describe('deploy config schema', () => {
  it('defaults artifact and dependency policies for existing configurations', () => {
    const config = parseDeployConfig({ id: 'demo', displayName: 'Demo' });

    expect(config.source.artifactPolicy).toBe('preserve');
    expect(config.source.dependencyInstallPolicy).toBe('always');
    expect(config.project.installDependencies).toBe(true);
    expect(config.branchMonitor).toEqual({ enabled: false, intervalMinutes: 5, autoDeploy: false });
  });

  it('validates and preserves per-config branch monitoring settings', () => {
    const enabled = parseDeployConfig({
      ...structuredClone(DEFAULT_CONFIG),
      id: 'monitored',
      branchMonitor: { enabled: true, intervalMinutes: 10, autoDeploy: true },
    });
    expect(enabled.branchMonitor).toEqual({ enabled: true, intervalMinutes: 10, autoDeploy: true });
    expect(safeParseDeployConfig({ ...structuredClone(DEFAULT_CONFIG), branchMonitor: { enabled: true, intervalMinutes: 0, autoDeploy: false } }).success).toBe(false);
    expect(safeParseDeployConfig({ ...structuredClone(DEFAULT_CONFIG), branchMonitor: { enabled: true, intervalMinutes: 1441, autoDeploy: false } }).success).toBe(false);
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

  it('round-trips the optional requireDeployConfirm deployment flag', () => {
    const enabled = parseDeployConfig({
      ...structuredClone(DEFAULT_CONFIG),
      id: 'confirm',
      deployment: { ...structuredClone(DEFAULT_CONFIG.deployment), requireDeployConfirm: true },
    });
    expect(enabled.deployment.requireDeployConfirm).toBe(true);
    const fallback = parseDeployConfig({ ...structuredClone(DEFAULT_CONFIG), id: 'confirm' });
    expect(fallback.deployment.requireDeployConfirm).toBeUndefined();
  });

  it('round-trips the optional server download url', () => {
    const configured = parseDeployConfig({
      ...structuredClone(DEFAULT_CONFIG),
      id: 'apk',
      server: { ...structuredClone(DEFAULT_CONFIG.server), downloadUrl: 'http://example.com/apk/app-release.apk' },
    });
    expect(configured.server.downloadUrl).toBe('http://example.com/apk/app-release.apk');
    expect(parseDeployConfig({ ...structuredClone(DEFAULT_CONFIG), id: 'apk' }).server.downloadUrl).toBeUndefined();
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
    expect(sourceProperties.dependencyInstallPolicy?.enum).toEqual(['always', 'ifMissing', 'ifLockChanged', 'never']);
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

describe('project type presets', () => {
  it('accepts command working directories and remote restart commands', () => {
    const config = parseDeployConfig({
      ...DEFAULT_CONFIG,
      id: 'react-native',
      displayName: 'React Native',
      project: {
        ...DEFAULT_CONFIG.project,
        type: 'reactNative',
        build: { program: 'gradlew', args: ['assembleRelease'], cwd: 'android' },
        artifactDirectory: 'android/app/build/outputs/apk/release',
        requiredFiles: ['app-release.apk'],
      },
      deployment: { ...DEFAULT_CONFIG.deployment, remoteRestartCommand: 'pm2 restart app' },
    });

    expect(config.project.type).toBe('reactNative');
    expect(config.project.build.cwd).toBe('android');
    expect(config.deployment.remoteRestartCommand).toBe('pm2 restart app');
  });

  it('round-trips the next.js output mode and defaults it to standalone', () => {
    const parsed = parseDeployConfig({
      ...DEFAULT_CONFIG,
      id: 'next-static',
      displayName: 'Next Static',
      project: { ...DEFAULT_CONFIG.project, type: 'nextjs', nextOutputMode: 'staticExport', artifactDirectory: 'out', requiredFiles: ['index.html'] },
    });
    expect(parsed.project.nextOutputMode).toBe('staticExport');

    const legacy = parseDeployConfig({
      ...DEFAULT_CONFIG,
      id: 'next-legacy',
      displayName: 'Next Legacy',
      project: { ...DEFAULT_CONFIG.project, type: 'nextjs' },
    });
    expect(legacy.project.nextOutputMode).toBeUndefined();
    expect(resolveNextjsOutputMode(legacy.project)).toBe('standalone');
    expect(resolveNextjsOutputMode(parsed.project)).toBe('staticExport');

    const invalid = safeParseDeployConfig({
      ...DEFAULT_CONFIG,
      id: 'next-bad-mode',
      displayName: 'Next Bad Mode',
      project: { ...DEFAULT_CONFIG.project, type: 'nextjs', nextOutputMode: 'server' },
    });
    expect(invalid.success).toBe(false);
  });

  it('rejects unknown project types', () => {
    const result = safeParseDeployConfig({
      ...DEFAULT_CONFIG,
      id: 'bad-type',
      displayName: 'Bad Type',
      project: { ...DEFAULT_CONFIG.project, type: 'flutter' },
    });
    expect(result.success).toBe(false);
  });

  it('applies project type presets while preserving other fields', () => {
    const project = applyProjectTypePreset(
      { ...DEFAULT_CONFIG.project, directory: 'D:\\work\\mes-mobile', install: { program: 'yarn', args: ['install'] } },
      'reactNative',
    );

    expect(project.type).toBe('reactNative');
    expect(project.nextOutputMode).toBeUndefined();
    expect(project.build).toEqual({ program: 'gradlew', args: ['assembleRelease'], cwd: 'android' });
    expect(project.artifactDirectory).toBe('android/app/build/outputs/apk/release');
    expect(project.requiredFiles).toEqual(['app-release.apk']);
    expect(project.directory).toBe('D:\\work\\mes-mobile');
    expect(project.install).toEqual({ program: 'yarn', args: ['install'] });
  });

  it('switches next.js output modes with matching artifact presets', () => {
    expect(PROJECT_TYPE_PRESETS.nextjs.label).toBe('Next.js');
    const project = applyProjectTypePreset({ ...DEFAULT_CONFIG.project, directory: 'D:\\work\\app' }, 'nextjs');
    expect(project.nextOutputMode).toBe('standalone');
    expect(project.artifactDirectory).toBe('.next');
    expect(project.requiredFiles).toEqual(['server.js']);

    const staticExport = applyNextjsOutputMode(project, 'staticExport');
    expect(staticExport.nextOutputMode).toBe('staticExport');
    expect(staticExport.artifactDirectory).toBe('out');
    expect(staticExport.requiredFiles).toEqual(['index.html']);
    expect(staticExport.build).toEqual(project.build);
    expect(staticExport.directory).toBe(project.directory);
    expect(NEXTJS_OUTPUT_PRESETS.staticExport.label).toContain('静态导出');

    const standalone = applyNextjsOutputMode(staticExport, 'standalone');
    expect(standalone.artifactDirectory).toBe('.next');
    expect(standalone.requiredFiles).toEqual(['server.js']);
  });

  it('supports the never dependency install policy', () => {
    const config = parseDeployConfig({
      ...DEFAULT_CONFIG,
      id: 'never-install',
      displayName: 'Never Install',
      source: { ...DEFAULT_CONFIG.source, dependencyInstallPolicy: 'never' },
    });
    expect(config.source.dependencyInstallPolicy).toBe('never');
  });
});
