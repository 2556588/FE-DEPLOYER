import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as tar from 'tar';
import { ArchiveService } from '../src/main/services/archive-service';

describe('ArchiveService', () => {
  it('creates a gzipped archive directly from the output without a staging copy', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fe-deployer-archive-'));
    try {
      const output = path.join(root, 'build');
      await fs.mkdir(output, { recursive: true });
      await fs.writeFile(path.join(output, 'index.html'), '<h1>ok</h1>');
      const artifact = await new ArchiveService().create({
        outputDirectory: output,
        archiveDirectory: path.join(root, 'archives'),
        archiveName: 'release.tar.gz',
        releaseId: 'release',
        metadata: { branch: 'main' },
      });
      expect(artifact.sizeBytes).toBeGreaterThan(0);
      expect(artifact.sha256).toMatch(/^[a-f0-9]{64}$/);
      expect(await fs.stat(artifact.archivePath)).toBeTruthy();
      expect(await fs.stat(path.join(root, 'staging')).catch(() => undefined)).toBeUndefined();
      const entries: string[] = [];
      await tar.t({ file: artifact.archivePath, onentry: (entry) => entries.push(entry.path) });
      expect(entries.some((entry) => entry.endsWith('index.html'))).toBe(true);
      expect(entries.some((entry) => entry.endsWith('release.json'))).toBe(true);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
