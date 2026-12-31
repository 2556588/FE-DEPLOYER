import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RecoveryService } from '../src/main/services/recovery-service';

describe('RecoveryService', () => {
  it('removes the journal file so a discarded recovery task disappears from the banner', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fe-deployer-recovery-'));
    const journalDirectory = path.join(root, 'journals');
    try {
      const service = new RecoveryService(journalDirectory);
      const session = await service.create('session-discard', {
        projectDirectory: path.join(root, 'project'),
        sessionDirectory: path.join(root, 'app-sessions', 'session-discard'),
        originalCommit: '',
        originalDetached: false,
        targetRef: '',
        phase: 'recorded',
      });
      expect((await service.listActive()).map((item) => item.sessionId)).toContain('session-discard');

      await service.remove(session);

      expect(await fs.stat(session.filePath).catch(() => undefined)).toBeUndefined();
      expect((await service.listActive()).map((item) => item.sessionId)).not.toContain('session-discard');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('removes orphaned session directories from extra project-side roots during cleanup', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fe-deployer-recovery-extra-'));
    const fallbackWorkDirectory = path.join(root, 'app-sessions');
    const projectRoot = path.join(root, '.fe-deployer-sessions');
    const orphanDirectory = path.join(projectRoot, 'orphan-session');
    try {
      await fs.mkdir(orphanDirectory, { recursive: true });
      await fs.writeFile(path.join(orphanDirectory, 'archive.tar.gz'), 'temporary');

      await new RecoveryService(path.join(root, 'journals')).cleanupStale(fallbackWorkDirectory, [projectRoot]);

      expect(await fs.stat(orphanDirectory).catch(() => undefined)).toBeUndefined();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('removes a completed project-side session directory during stale cleanup', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fe-deployer-recovery-'));
    const journalDirectory = path.join(root, 'journals');
    const fallbackWorkDirectory = path.join(root, 'app-sessions');
    const projectSessionDirectory = path.join(root, '.fe-deployer-sessions', 'session-1');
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

  it('does not remove a terminal journal path outside managed session roots', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fe-deployer-recovery-'));
    const journalDirectory = path.join(root, 'journals');
    const fallbackWorkDirectory = path.join(root, 'app-sessions');
    const outsideDirectory = path.join(root, 'user-data');
    try {
      await fs.mkdir(outsideDirectory, { recursive: true });
      await fs.writeFile(path.join(outsideDirectory, 'keep.txt'), 'keep');
      const service = new RecoveryService(journalDirectory);
      const session = await service.create('session-2', {
        projectDirectory: path.join(root, 'project'),
        sessionDirectory: outsideDirectory,
        originalCommit: '',
        originalDetached: false,
        targetRef: '',
        phase: 'recorded',
      });
      await service.markCompleted(session);

      await service.cleanupStale(fallbackWorkDirectory);

      expect(await fs.readFile(path.join(outsideDirectory, 'keep.txt'), 'utf8')).toBe('keep');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
