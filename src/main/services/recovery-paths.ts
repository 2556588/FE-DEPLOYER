import { promises as fs } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { crossDeviceRename, removeTree } from './build-service';

/**
 * Restore one directory without ever deleting the current path when the
 * recorded backup is absent. The check is repeated after moving the current
 * directory so a concurrent cleanup cannot turn into data loss.
 */
export async function restoreDirectoryFromBackup(currentPath: string, backupPath: string): Promise<boolean> {
  if (!(await pathExists(backupPath))) return false;
  const generatedPath = `${currentPath}.fe-deployer-recovery-${randomUUID().slice(0, 8)}`;
  let currentMoved = false;
  try {
    if (await pathExists(currentPath)) {
      if (await pathExists(generatedPath)) await removeTree(generatedPath);
      await crossDeviceRename(currentPath, generatedPath);
      currentMoved = true;
    }
    if (!(await pathExists(backupPath))) {
      if (currentMoved && !(await pathExists(currentPath)) && await pathExists(generatedPath)) {
        await crossDeviceRename(generatedPath, currentPath);
      }
      return false;
    }
    await crossDeviceRename(backupPath, currentPath);
    if (await pathExists(generatedPath)) await removeTree(generatedPath);
    return true;
  } catch (error) {
    if (currentMoved && !(await pathExists(currentPath)) && await pathExists(generatedPath)) {
      await crossDeviceRename(generatedPath, currentPath).catch(() => undefined);
    }
    throw error;
  }
}

async function pathExists(filePath: string): Promise<boolean> {
  return fs.lstat(filePath).then(() => true).catch(() => false);
}
