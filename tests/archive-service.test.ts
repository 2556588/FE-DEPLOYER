import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ArchiveService } from '../src/main/services/archive-service';

describe('ArchiveService', () => {
  it('creates a gzipped archive with metadata and checksum', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fe-deployer-archive-'));
    try {
      const output = path.join(root, 'build');
      await fs.mkdir(output, { recursive: true });
      await fs.writeFile(path.join(output, 'index.html'), '<h1>ok</h1>');
      const artifact = await new ArchiveService().create({
        outputDirectory: output,
        stagingDirectory: path.join(root, 'staging'),
        archiveDirectory: path.join(root, 'archives'),
        archiveName: 'release.tar.gz',
        releaseId: 'release',
        metadata: { branch: 'main' },
      });
      expect(artifact.sizeBytes).toBeGreaterThan(0);
      expect(artifact.sha256).toMatch(/^[a-f0-9]{64}$/);
      expect(await fs.stat(artifact.archivePath)).toBeTruthy();
      expect(await fs.readFile(path.join(root, 'staging', 'release.json'), 'utf8')).toContain('main');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
