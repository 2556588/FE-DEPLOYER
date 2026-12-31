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
    let raw: string;
    try {
      raw = await fs.readFile(this.filePath, 'utf8');
    } catch {
      // 文件不存在或不可读：视为没有历史（写入时重新创建）。
      return [];
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw) as unknown;
    } catch {
      await this.backupCorruptFile();
      return [];
    }
    if (!Array.isArray(parsed)) {
      await this.backupCorruptFile();
      return [];
    }
    // 逐条校验并脱敏：单条记录的 artifact/metrics 畸形只跳过该条，绝不丢弃其余历史。
    const records: DeploymentHistoryRecord[] = [];
    for (const item of parsed) {
      if (!isHistoryRecord(item)) continue;
      try {
        records.push(redactRecord(item));
      } catch {
        // 跳过畸形记录，保留其余。
      }
    }
    return records;
  }

  /** 整文件损坏（非法 JSON 或根节点不是数组）时先留备份，避免下次写入永久覆盖原始现场。 */
  private async backupCorruptFile(): Promise<void> {
    const backupPath = `${this.filePath}.corrupt-${Date.now()}.bak`;
    await fs.copyFile(this.filePath, backupPath).catch(() => undefined);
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
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const item = value as Partial<DeploymentHistoryRecord>;
  return typeof item.sessionId === 'string'
    && typeof item.releaseId === 'string'
    && typeof item.status === 'string'
    && VALID_STATUSES.has(item.status)
    && typeof item.message === 'string'
    && typeof item.recordedAt === 'string';
}

const VALID_STATUSES = new Set<string>(['success', 'failed', 'rolledBack', 'partialSuccess', 'cancelled', 'uncertain']);

function redactRecord(record: DeploymentHistoryRecord): DeploymentHistoryRecord {
  // 以 unknown 视角读取：持久化文件可能被手工改坏，任何畸形嵌套字段都不得抛错拖垮全部历史。
  const raw = record as unknown as Record<string, unknown>;
  return {
    sessionId: boundText(asString(raw.sessionId)),
    releaseId: boundText(asString(raw.releaseId)),
    status: raw.status as DeploymentHistoryRecord['status'],
    message: boundText(redactText(asString(raw.message))),
    releaseNotes: optionalText(raw.releaseNotes, false),
    configId: optionalText(raw.configId, false),
    configName: optionalText(raw.configName, false),
    environmentId: optionalText(raw.environmentId, false),
    environmentName: optionalText(raw.environmentName, false),
    branch: optionalText(raw.branch, true),
    commit: optionalText(raw.commit, true),
    artifact: readArtifact(raw.artifact),
    recordedAt: asString(raw.recordedAt),
    events: readEvents(raw.events),
    metrics: raw.metrics && typeof raw.metrics === 'object' && !Array.isArray(raw.metrics)
      ? raw.metrics as DeploymentHistoryRecord['metrics']
      : undefined,
  };
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function optionalText(value: unknown, redact: boolean): string | undefined {
  if (typeof value !== 'string' || !value) return undefined;
  return boundText(redact ? redactText(value) : value);
}

function readArtifact(value: unknown): DeploymentHistoryRecord['artifact'] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const artifact = value as Record<string, unknown>;
  return {
    archiveName: boundText(redactText(asString(artifact.archiveName))),
    sha256: boundText(asString(artifact.sha256)),
    sizeBytes: typeof artifact.sizeBytes === 'number' && Number.isFinite(artifact.sizeBytes) ? artifact.sizeBytes : 0,
    releaseId: boundText(asString(artifact.releaseId)),
  };
}

function readEvents(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return boundEvents(value.filter((item): item is string => typeof item === 'string'));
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
