import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { GitSessionState, RecoverySession } from '../../shared/config-types';
import { removeTree } from './build-service';

export class RecoveryService {
  constructor(private readonly directory: string) {}

  async ensureDirectory(): Promise<void> {
    await fs.mkdir(this.directory, { recursive: true });
  }

  async create(sessionId: string, state: GitSessionState): Promise<RecoverySession> {
    await this.ensureDirectory();
    const now = new Date().toISOString();
    const session: RecoverySession = {
      sessionId,
      filePath: path.join(this.directory, `${sessionId}.json`),
      state,
      createdAt: now,
      updatedAt: now,
      status: 'active',
    };
    await this.write(session);
    return session;
  }

  async update(session: RecoverySession, patch: Partial<Pick<RecoverySession, 'state' | 'status' | 'error'>>): Promise<RecoverySession> {
    const updated: RecoverySession = { ...session, ...patch, updatedAt: new Date().toISOString() };
    await this.write(updated);
    return updated;
  }

  async listActive(): Promise<RecoverySession[]> {
    await this.ensureDirectory();
    const entries = await fs.readdir(this.directory, { withFileTypes: true });
    const sessions: RecoverySession[] = [];
    for (const entry of entries.filter((item) => item.isFile() && item.name.endsWith('.json'))) {
      try {
        const session = JSON.parse(await fs.readFile(path.join(this.directory, entry.name), 'utf8')) as RecoverySession;
        if (session.status === 'active' || session.status === 'failed') sessions.push(session);
      } catch {
        // Ignore malformed journal files; they cannot be used for automatic recovery.
      }
    }
    return sessions.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async markCompleted(session: RecoverySession): Promise<RecoverySession> {
    return this.update(session, { status: 'completed' });
  }

  async markRecovered(session: RecoverySession): Promise<RecoverySession> {
    return this.update(session, { status: 'recovered' });
  }

  /**
   * 用户明确选择「清除」时调用：直接删除恢复日志文件，让该任务从横幅消失。
   * 会话目录（构建备份等）由调用方在路径校验后另行清理，这里只负责日志本体。
   */
  async remove(session: RecoverySession): Promise<void> {
    await fs.unlink(session.filePath).catch(() => undefined);
  }

  /**
   * Clean up completed/recovered journal files and their associated session
   * directories. Orphaned session directories without a journal are also
   * removed, including project-side `.fe-deployer-sessions` roots passed via
   * extraSessionRoots (cross-drive projects keep sessions beside the project).
   * This is safe to call on application startup.
   */
  async cleanupStale(workDirectory: string, extraSessionRoots: string[] = []): Promise<void> {
    await this.ensureDirectory();
    const journalEntries = await fs.readdir(this.directory, { withFileTypes: true });
    const journalIds = new Set<string>();
    for (const entry of journalEntries.filter((item) => item.isFile() && item.name.endsWith('.json'))) {
      try {
        const session = JSON.parse(await fs.readFile(path.join(this.directory, entry.name), 'utf8')) as RecoverySession;
        if (session.status === 'completed' || session.status === 'recovered') {
          // Remove terminal journal files.
          await fs.unlink(path.join(this.directory, entry.name)).catch(() => undefined);
          // Journal contents are persisted local input and may have been
          // edited between runs. Only remove a session directory when it is
          // one of the two roots this application can own; never trust an
          // arbitrary recorded path during startup cleanup.
          if (isManagedSessionDirectory(session, workDirectory)) {
            await removeTree(path.resolve(session.state.sessionDirectory!)).catch(() => undefined);
          }
        } else {
          journalIds.add(session.sessionId);
        }
      } catch {
        // Malformed journal – remove it.
        await fs.unlink(path.join(this.directory, entry.name)).catch(() => undefined);
      }
    }

    // Clean up orphaned session directories in every managed session root.
    const roots = [...new Set([workDirectory, ...extraSessionRoots].filter(Boolean).map((root) => path.resolve(root)))];
    for (const root of roots) {
      try {
        await fs.mkdir(root, { recursive: true });
        const sessionEntries = await fs.readdir(root, { withFileTypes: true });
        for (const entry of sessionEntries.filter((item) => item.isDirectory())) {
          if (!journalIds.has(entry.name)) {
            await removeTree(path.join(root, entry.name)).catch(() => undefined);
          }
        }
      } catch {
        // A session root may not exist yet; that is fine.
      }
    }
  }

  private async write(session: RecoverySession): Promise<void> {
    await this.ensureDirectory();
    const tempPath = `${session.filePath}.tmp`;
    await fs.writeFile(tempPath, `${JSON.stringify(session, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    await fs.rename(tempPath, session.filePath);
  }
}

function isManagedSessionDirectory(session: RecoverySession, workDirectory: string): boolean {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/u.test(session.sessionId) || !session.state.sessionDirectory) return false;
  const recorded = path.resolve(session.state.sessionDirectory);
  const roots = [path.resolve(workDirectory)];
  if (session.state.projectDirectory?.trim()) {
    roots.push(path.join(path.dirname(path.resolve(session.state.projectDirectory)), '.fe-deployer-sessions'));
  }
  return roots.some((root) => samePath(path.join(root, session.sessionId), recorded));
}

function samePath(left: string, right: string): boolean {
  return process.platform === 'win32'
    ? left.toLowerCase() === right.toLowerCase()
    : left === right;
}
