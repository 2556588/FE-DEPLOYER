import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import electronChecksums from 'electron/checksums.json';
import electronPackage from 'electron/package.json';
import config, { pruneElectronLocales } from '../forge.config';

describe('Windows packaging configuration', () => {
  it('ships only the Squirrel maker', () => {
    expect(config.makers).toHaveLength(1);
    expect(config.makers?.[0]?.constructor.name).toBe('MakerSquirrel');
  });

  it('supplies the installed Electron checksums so cached packages do not refetch SHASUMS256.txt', () => {
    const fileName = `electron-v${electronPackage.version}-win32-x64.zip`;
    expect(config.packagerConfig?.download?.checksums).toEqual(electronChecksums);
    expect(config.packagerConfig?.download?.checksums?.[fileName]).toMatch(/^[a-f0-9]{64}$/u);
  });

  it('prunes Electron locales while retaining the supported languages', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fe-deployer-locales-'));
    const locales = path.join(root, 'resources', 'locales');
    try {
      await fs.mkdir(locales, { recursive: true });
      await Promise.all(['en-US.pak', 'zh-CN.pak', 'de.pak'].map((name) => fs.writeFile(path.join(locales, name), name)));
      await new Promise<void>((resolve, reject) => pruneElectronLocales(root, '44.0.0', 'win32', 'x64', (error) => error ? reject(error) : resolve()));
      expect(await fs.readdir(locales)).toEqual(['en-US.pak', 'zh-CN.pak']);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
