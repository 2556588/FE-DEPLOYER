import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { restoreDirectoryFromBackup } from '../src/main/services/recovery-paths';

describe('restoreDirectoryFromBackup', () => {
  it('does not remove current data when the backup is missing', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fe-deployer-recovery-paths-'));
    const current = path.join(root, 'current');
    try {
      await fs.mkdir(current, { recursive: true });
      await fs.writeFile(path.join(current, 'keep.txt'), 'keep');
      await expect(restoreDirectoryFromBackup(current, path.join(root, 'missing'))).resolves.toBe(false);
      expect(await fs.readFile(path.join(current, 'keep.txt'), 'utf8')).toBe('keep');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('restores the backup and remains safe when repeated', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fe-deployer-recovery-paths-'));
    const current = path.join(root, 'current');
    const backup = path.join(root, 'backup');
    try {
      await fs.mkdir(current, { recursive: true });
      await fs.mkdir(backup, { recursive: true });
      await fs.writeFile(path.join(current, 'value.txt'), 'generated');
      await fs.writeFile(path.join(backup, 'value.txt'), 'original');
      await expect(restoreDirectoryFromBackup(current, backup)).resolves.toBe(true);
      expect(await fs.readFile(path.join(current, 'value.txt'), 'utf8')).toBe('original');
      await expect(restoreDirectoryFromBackup(current, backup)).resolves.toBe(false);
      expect(await fs.readFile(path.join(current, 'value.txt'), 'utf8')).toBe('original');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
