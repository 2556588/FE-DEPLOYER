import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { DeploymentHistoryRecord, DeploymentResult } from '../../shared/config-types';

const MAX_RECORDS = 500;
const MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000;
const MAX_TEXT_BYTES = 16 * 1024;
const MAX_EVENT_BYTES = 256 * 1024;
const MAX_EVENT_COUNT = 300;

export class DeploymentHistoryService {
  private operation: Promise<void> = Promise.resolve();

  constructor(private readonly filePath: string) {}

  async list(): Promise<DeploymentHistoryRecord[]> {
    const records = await this.read();
    return records.sort((a, b) => b.recordedAt.localeCompare(a.recordedAt));
  }

  async record(result: DeploymentResult, recordedAt = new Date(), events: string[] = []): Promise<DeploymentHistoryRecord> {
    let resultRecord: DeploymentHistoryRecord | undefined;
    const task = this.operation.then(async () => {
      const record = toHistoryRecord(result, recordedAt, events);
      const records = await this.read();
      const cutoff = recordedAt.getTime() - MAX_AGE_MS;
      const retained = [record, ...records]
        .filter((item) => Number.isFinite(Date.parse(item.recordedAt)) && Date.parse(item.recordedAt) >= cutoff)
        .slice(0, MAX_RECORDS);
      await this.write(retained);
      resultRecord = record;
    });
    this.operation = task.catch(() => undefined);
    await task;
    return resultRecord!;
  }

  private async read(): Promise<DeploymentHistoryRecord[]> {
    try {
      const parsed = JSON.parse(await fs.readFile(this.filePath, 'utf8')) as unknown;
      if (!Array.isArray(parsed)) return [];
      return parsed.filter(isHistoryRecord).map(redactRecord);
    } catch {
      return [];
    }
  }

  private async write(records: DeploymentHistoryRecord[]): Promise<void> {
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    const temporaryPath = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    try {
      await fs.writeFile(temporaryPath, `${JSON.stringify(records, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
      await fs.rename(temporaryPath, this.filePath);
    } finally {
      await fs.rm(temporaryPath, { force: true }).catch(() => undefined);
    }
  }
}

function toHistoryRecord(result: DeploymentResult, recordedAt: Date, events: string[]): DeploymentHistoryRecord {
  return redactRecord({
    sessionId: result.sessionId,
    releaseId: result.releaseId,
    status: result.status,
    message: result.message,
    releaseNotes: result.releaseNotes,
    configId: result.configId,
    configName: result.configName,
    environmentId: result.environmentId,
    environmentName: result.environmentName,
    branch: result.branch,
    commit: result.commit,
    artifact: result.artifact
      ? {
        archiveName: result.artifact.archiveName,
        sha256: result.artifact.sha256,
        sizeBytes: result.artifact.sizeBytes,
        releaseId: result.artifact.releaseId,
      }
      : undefined,
    recordedAt: recordedAt.toISOString(),
    events: boundEvents(events),
    metrics: result.metrics,
  });
}

function isHistoryRecord(value: unknown): value is DeploymentHistoryRecord {
  if (typeof value !== 'object' || value === null) return false;
  const item = value as Partial<DeploymentHistoryRecord>;
  return typeof item.sessionId === 'string'
    && typeof item.releaseId === 'string'
    && typeof item.status === 'string'
    && typeof item.message === 'string'
    && typeof item.recordedAt === 'string';
}

function redactRecord(record: DeploymentHistoryRecord): DeploymentHistoryRecord {
  return {
    sessionId: boundText(record.sessionId),
    releaseId: boundText(record.releaseId),
    status: record.status,
    message: boundText(redactText(record.message)),
    releaseNotes: record.releaseNotes ? boundText(record.releaseNotes) : undefined,
    configId: record.configId ? boundText(record.configId) : undefined,
    configName: record.configName ? boundText(record.configName) : undefined,
    environmentId: record.environmentId ? boundText(record.environmentId) : undefined,
    environmentName: record.environmentName ? boundText(record.environmentName) : undefined,
    branch: record.branch ? boundText(redactText(record.branch)) : undefined,
    commit: record.commit ? boundText(redactText(record.commit)) : undefined,
    artifact: record.artifact ? {
      archiveName: boundText(redactText(record.artifact.archiveName)),
      sha256: boundText(record.artifact.sha256),
      sizeBytes: record.artifact.sizeBytes,
      releaseId: boundText(record.artifact.releaseId),
    } : undefined,
    recordedAt: record.recordedAt,
    events: record.events ? boundEvents(record.events) : undefined,
    metrics: record.metrics,
  };
}

function redactText(value: string): string {
  // Replace paths before secret values so a secret-adjacent absolute path is
  // still redacted instead of being swallowed by the credential matcher.
  return value
    .replace(/\b[A-Za-z]:[\\/][^\s\r\n,;；]*/gu, '<local-path>')
    .replace(/(^|[\s：=])\\\\[^\\/\s,;；]+[\\/][^\s\r\n,;；]*/gu, '$1<local-path>')
    .replace(/(^|[\s：=])\x2f(?:[^\x2f\s,;；]+(?:\x2f[^\x2f\s,;；]+)*)?/gu, '$1<local-path>')
    .replace(/((?:password|passphrase|privateKey|token|secret|credential)\s*[:=]\s*)[^\s,;；]+/giu, '$1<redacted>');
}

function boundText(value: string): string {
  const bytes = Buffer.from(value);
  return bytes.length > MAX_TEXT_BYTES ? bytes.subarray(bytes.length - MAX_TEXT_BYTES).toString() : value;
}

function boundEvents(events: string[]): string[] {
  const bounded: string[] = [];
  let totalBytes = 0;
  for (const event of events.slice(-MAX_EVENT_COUNT).reverse()) {
    const text = boundText(redactText(event));
    const bytes = Buffer.byteLength(text);
    if (bounded.length > 0 && totalBytes + bytes > MAX_EVENT_BYTES) break;
    bounded.unshift(text);
    totalBytes += bytes;
  }
  return bounded;
}

export const MAX_DEPLOYMENT_HISTORY_RECORDS = MAX_RECORDS;
export const DEPLOYMENT_HISTORY_MAX_AGE_MS = MAX_AGE_MS;
export const DEPLOYMENT_HISTORY_MAX_EVENT_BYTES = MAX_EVENT_BYTES;
export const DEPLOYMENT_HISTORY_MAX_EVENT_COUNT = MAX_EVENT_COUNT;
export type { DeploymentHistoryRecord } from '../../shared/config-types';
