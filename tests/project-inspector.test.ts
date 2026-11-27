import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ProjectInspector } from '../src/main/services/project-inspector';

describe('ProjectInspector', () => {
  it('suggests the react-native type for projects with the react-native dependency', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fe-deployer-inspect-rn-'));
    try {
      await fs.writeFile(path.join(root, 'package.json'), JSON.stringify({
        scripts: { build: 'cd android && ./gradlew assembleRelease' },
        dependencies: { 'react-native': '0.71.4', react: '18.2.0' },
      }));

      const inspection = await new ProjectInspector().inspect(root);

      expect(inspection.suggestedType).toBe('reactNative');
    } finally {
      // Windows 上刚结束的 git 子进程/杀毒扫描可能短暂锁定临时目录，加重试避免 EBUSY。
      await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  it('suggests the nextjs type for projects with next.config and the next dependency', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fe-deployer-inspect-next-'));
    try {
      await fs.writeFile(path.join(root, 'package.json'), JSON.stringify({
        scripts: { build: 'next build' },
        dependencies: { next: '14.2.35', react: '18.2.0' },
      }));
      await fs.writeFile(path.join(root, 'next.config.mjs'), 'export default {}');

      const inspection = await new ProjectInspector().inspect(root);

      expect(inspection.suggestedType).toBe('nextjs');
      expect(inspection.suggestedNextOutputMode).toBeUndefined();
    } finally {
      await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  it('suggests the static-export output mode when next.config declares output export', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fe-deployer-inspect-next-export-'));
    try {
      await fs.writeFile(path.join(root, 'package.json'), JSON.stringify({
        scripts: { build: 'next build' },
        dependencies: { next: '14.2.35', react: '18.2.0' },
      }));
      await fs.writeFile(path.join(root, 'next.config.mjs'), "const nextConfig = { output: 'export' };\nexport default nextConfig;");

      const inspection = await new ProjectInspector().inspect(root);

      expect(inspection.suggestedType).toBe('nextjs');
      expect(inspection.suggestedNextOutputMode).toBe('staticExport');
    } finally {
      await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  it('leaves the type undetected for plain web projects', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fe-deployer-inspect-web-'));
    try {
      await fs.writeFile(path.join(root, 'package.json'), JSON.stringify({
        scripts: { build: 'vite build' },
        dependencies: { vite: '^5.0.0' },
      }));

      const inspection = await new ProjectInspector().inspect(root);

      expect(inspection.suggestedType).toBeUndefined();
    } finally {
      await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});
