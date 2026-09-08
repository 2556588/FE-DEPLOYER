import type { ForgeConfig } from '@electron-forge/shared-types';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { MakerSquirrel } from '@electron-forge/maker-squirrel';
import { AutoUnpackNativesPlugin } from '@electron-forge/plugin-auto-unpack-natives';
import { WebpackPlugin } from '@electron-forge/plugin-webpack';
import { FusesPlugin } from '@electron-forge/plugin-fuses';
import { FuseV1Options, FuseVersion } from '@electron/fuses';
import electronChecksums from 'electron/checksums.json';

import { mainConfig } from './webpack.main.config';
import { rendererConfig } from './webpack.renderer.config';

const config: ForgeConfig = {
  packagerConfig: {
    asar: true,
    afterComplete: [pruneElectronLocales],
    // @electron/get bypasses its cache for SHASUMS256.txt even when the
    // Electron ZIP itself is cached. The installed Electron package ships the
    // authoritative checksums, so provide them directly and keep cached
    // packaging independent from a second GitHub request.
    download: { checksums: electronChecksums },
  },
  // ssh2 supports a JavaScript fallback. Do not require a compiler merely for
  // its optional CPU/cipher-order probe on developer or CI machines.
  rebuildConfig: { ignoreModules: ['cpu-features'] },
  makers: [
    new MakerSquirrel({}),
  ],
  plugins: [
    new AutoUnpackNativesPlugin({}),
    new WebpackPlugin({
      mainConfig,
      renderer: {
        config: rendererConfig,
        entryPoints: [
          {
            html: './src/index.html',
            js: './src/renderer.tsx',
            name: 'main_window',
            preload: {
              js: './src/preload.ts',
            },
          },
        ],
      },
    }),
    // Fuses are used to enable/disable various Electron functionality
    // at package time, before code signing the application
    new FusesPlugin({
      version: FuseVersion.V1,
      [FuseV1Options.RunAsNode]: false,
      [FuseV1Options.EnableCookieEncryption]: true,
      [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
      [FuseV1Options.EnableNodeCliInspectArguments]: false,
      [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true,
      [FuseV1Options.OnlyLoadAppFromAsar]: true,
    }),
  ],
};

export function pruneElectronLocales(buildPath: string, _electronVersion: string, platform: string, _arch: string, callback: (error?: Error | null) => void): void {
  if (platform !== 'win32') {
    callback();
    return;
  }
  void (async () => {
    const keep = new Set(['en-US.pak', 'zh-CN.pak']);
    const candidates = [path.join(buildPath, 'locales'), path.join(buildPath, 'resources', 'locales')];
    for (const localesDirectory of candidates) {
      try {
        const entries = await fs.readdir(localesDirectory, { withFileTypes: true });
        await Promise.all(entries
          .filter((entry) => entry.isFile() && !keep.has(entry.name))
          .map((entry) => fs.rm(path.join(localesDirectory, entry.name), { force: true })));
      } catch (error) {
        // Some Forge versions keep locales under a different directory. A
        // missing candidate is not a packaging error.
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
    callback();
  })().catch((error: unknown) => callback(error instanceof Error ? error : new Error(String(error))));
}

export default config;
