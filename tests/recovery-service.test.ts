import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RecoveryService } from '../src/main/services/recovery-service';

describe('RecoveryService', () => {
  it('removes a completed project-side session directory during stale cleanup', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fe-deployer-recovery-'));
    const journalDirectory = path.join(root, 'journals');
    const fallbackWorkDirectory = path.join(root, 'app-sessions');
    const projectSessionDirectory = path.join(root, 'project-sessions', 'session-1');
    try {
      await fs.mkdir(projectSessionDirectory, { recursive: true });
      await fs.writeFile(path.join(projectSessionDirectory, 'archive.tar.gz'), 'temporary');
      const service = new RecoveryService(journalDirectory);
      const session = await service.create('session-1', {
        projectDirectory: path.join(root, 'project'),
        sessionDirectory: projectSessionDirectory,
        originalCommit: '',
        originalDetached: false,
        targetRef: '',
        phase: 'recorded',
      });
      await service.markCompleted(session);

      await service.cleanupStale(fallbackWorkDirectory);

      expect(await fs.stat(projectSessionDirectory).catch(() => undefined)).toBeUndefined();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
