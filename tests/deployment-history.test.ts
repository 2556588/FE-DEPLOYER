import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DeploymentHistoryService,
  DEPLOYMENT_HISTORY_MAX_EVENT_BYTES,
  DEPLOYMENT_HISTORY_MAX_EVENT_COUNT,
  MAX_DEPLOYMENT_HISTORY_RECORDS,
} from '../src/main/services/deployment-history';
import type { DeploymentResult } from '../src/shared/config-types';

function result(index: number): DeploymentResult {
  return {
    sessionId: `session-${index}`,
    releaseId: `sha256-${index}`,
    status: 'failed',
    message: `password=super-secret project=C:\\private\\project-${index}`,
    artifact: {
      archivePath: `C:\\private\\project-${index}\\release.tar.gz`,
      archiveName: `release-${index}.tar.gz`,
      sha256: 'a'.repeat(64),
      sizeBytes: 42,
      outputDirectory: `C:\\private\\project-${index}\\build`,
      releaseId: `sha256-${index}`,
    },
  };
}

describe('DeploymentHistoryService', () => {
  it('keeps the user-authored release notes on the record', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fe-deployer-history-notes-'));
    try {
      const service = new DeploymentHistoryService(path.join(root, 'history', 'deployments.json'));
      const recorded = await service.record({ ...result(1), releaseNotes: '更新：1. 修复样式\n2. 新增导出' }, new Date('2026-01-01T00:00:00.000Z'));
      expect(recorded.releaseNotes).toBe('更新：1. 修复样式\n2. 新增导出');
      const records = await service.list();
      expect(records[0]?.releaseNotes).toBe('更新：1. 修复样式\n2. 新增导出');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('keeps the source config id and name on the record for per-config filtering', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fe-deployer-history-config-'));
    try {
      const service = new DeploymentHistoryService(path.join(root, 'history', 'deployments.json'));
      const recorded = await service.record({ ...result(1), configId: 'mes-web-prod', configName: 'MES Web 生产环境' }, new Date('2026-01-01T00:00:00.000Z'));
      expect(recorded.configId).toBe('mes-web-prod');
      expect(recorded.configName).toBe('MES Web 生产环境');
      const records = await service.list();
      expect(records[0]?.configId).toBe('mes-web-prod');
      expect(records[0]?.configName).toBe('MES Web 生产环境');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('redacts sensitive/local data and enforces the record limit', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fe-deployer-history-'));
    try {
      const service = new DeploymentHistoryService(path.join(root, 'history', 'deployments.json'));
      const seed = Array.from({ length: MAX_DEPLOYMENT_HISTORY_RECORDS + 3 }, (_, index) => ({
        ...result(index),
        recordedAt: new Date(Date.UTC(2026, 0, 1) + index * 1000).toISOString(),
      }));
      await fs.mkdir(path.dirname(path.join(root, 'history', 'deployments.json')), { recursive: true });
      await fs.writeFile(path.join(root, 'history', 'deployments.json'), JSON.stringify(seed), 'utf8');
      await service.record(result(999), new Date(Date.UTC(2026, 0, 2)), ['password=another-secret C:\\private\\event']);
      const records = await service.list();
      expect(records).toHaveLength(MAX_DEPLOYMENT_HISTORY_RECORDS);
      expect(records[0]?.message).toContain('password=<redacted>');
      expect(records[0]?.message).not.toContain('super-secret');
      expect(records[0]?.message).not.toContain('C:\\private');
      expect(records[0]?.events?.[0]).toBe('password=<redacted> <local-path>');
      expect(JSON.stringify(records)).not.toContain('archivePath');
      expect(JSON.stringify(records)).not.toContain('outputDirectory');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('bounds persisted event count and bytes while keeping the newest events', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fe-deployer-history-'));
    try {
      const service = new DeploymentHistoryService(path.join(root, 'deployments.json'));
      const events = Array.from({ length: DEPLOYMENT_HISTORY_MAX_EVENT_COUNT + 50 }, (_, index) => `${index}-${'x'.repeat(4096)}`);
      await service.record(result(1), new Date('2026-01-01T00:00:00.000Z'), events);
      const record = (await service.list())[0]!;
      expect(record.events?.length).toBeLessThanOrEqual(DEPLOYMENT_HISTORY_MAX_EVENT_COUNT);
      expect(record.events?.at(-1)).toContain(`${DEPLOYMENT_HISTORY_MAX_EVENT_COUNT + 49}-`);
      const eventBytes = (record.events || []).reduce((total, event) => total + Buffer.byteLength(event), 0);
      expect(eventBytes).toBeLessThanOrEqual(DEPLOYMENT_HISTORY_MAX_EVENT_BYTES);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('redacts POSIX and UNC absolute paths from retained messages', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fe-deployer-history-'));
    try {
      const service = new DeploymentHistoryService(path.join(root, 'deployments.json'));
      await service.record({
        ...result(3),
        message: 'remote=/srv/mes/site unc=\\\\server\\share\\site token=secret-value',
      }, new Date('2026-01-01T00:00:00.000Z'));
      const record = (await service.list())[0]!;
      expect(record.message).toContain('remote=<local-path>');
      expect(record.message).toContain('unc=<local-path>');
      expect(record.message).toContain('token=<redacted>');
      expect(record.message).not.toContain('/srv/mes/site');
      expect(record.message).not.toContain('\\\\server\\share');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('expires records older than ninety days during a new write', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fe-deployer-history-'));
    try {
      const service = new DeploymentHistoryService(path.join(root, 'deployments.json'));
      await service.record(result(1), new Date('2026-01-01T00:00:00.000Z'));
      await service.record(result(2), new Date('2026-04-05T00:00:00.000Z'));
      expect((await service.list()).map((item) => item.sessionId)).toEqual(['session-2']);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
