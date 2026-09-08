import { randomUUID } from 'node:crypto';
import { UserFacingError } from '../../shared/errors';

export interface ResourceLockHandle {
  readonly keys: readonly string[];
  release(): void;
}

/** Process-wide serialization for local projects and remote deployment targets. */
export class ResourceLockService {
  private readonly owners = new Map<string, string>();

  acquire(keys: readonly string[]): ResourceLockHandle {
    const uniqueKeys = [...new Set(keys.map((key) => key.trim()).filter(Boolean))].sort();
    if (uniqueKeys.length === 0) throw new UserFacingError('resource-lock', '发布任务缺少可锁定的资源');
    const busy = uniqueKeys.find((key) => this.owners.has(key));
    if (busy) throw new UserFacingError('resource-busy', `资源正在被另一个任务使用：${busy}`);
    const owner = randomUUID();
    uniqueKeys.forEach((key) => this.owners.set(key, owner));
    let released = false;
    return {
      keys: uniqueKeys,
      release: () => {
        if (released) return;
        released = true;
        uniqueKeys.forEach((key) => {
          if (this.owners.get(key) === owner) this.owners.delete(key);
        });
      },
    };
  }

  isLocked(key: string): boolean {
    return this.owners.has(key.trim());
  }
}

export const defaultResourceLockService = new ResourceLockService();
