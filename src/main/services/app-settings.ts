import { promises as fs } from 'node:fs';
import path from 'node:path';
import { UserFacingError } from '../../shared/errors';
import type { AppSettings, AppSettingsInput } from '../../shared/update-types';

export const DEFAULT_APP_SETTINGS: AppSettings = {
  updateFeedUrl: undefined,
  autoCheckUpdates: true,
  closeToTray: true,
  launchAtLogin: false,
};

/** 应用自身设置：独立 JSON，原子写，坏文件回退默认值而不影响启动。 */
export class AppSettingsService {
  constructor(private readonly filePath: string) {}

  async get(): Promise<AppSettings> {
    try {
      const parsed = JSON.parse(await fs.readFile(this.filePath, 'utf8')) as unknown;
      return normalize(parsed);
    } catch {
      return { ...DEFAULT_APP_SETTINGS };
    }
  }

  async save(input: AppSettingsInput): Promise<AppSettings> {
    const settings = normalize(input);
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    const temporaryPath = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    try {
      await fs.writeFile(temporaryPath, `${JSON.stringify(settings, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
      await fs.rename(temporaryPath, this.filePath);
    } finally {
      await fs.rm(temporaryPath, { force: true }).catch(() => undefined);
    }
    return settings;
  }
}

function normalize(value: unknown): AppSettings {
  const input = value && typeof value === 'object' ? value as Record<string, unknown> : {};
  const rawFeed = typeof input.updateFeedUrl === 'string' ? input.updateFeedUrl.trim() : '';
  if (rawFeed) {
    let parsed: URL;
    try {
      parsed = new URL(rawFeed);
    } catch {
      throw new UserFacingError('update-feed-invalid', '更新源地址必须是有效的 http/https URL');
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new UserFacingError('update-feed-invalid', '更新源地址只允许 http 或 https');
    }
    if (rawFeed.length > 4096) {
      throw new UserFacingError('update-feed-invalid', '更新源地址过长（最多 4096 字符）');
    }
  }
  return {
    updateFeedUrl: rawFeed || undefined,
    autoCheckUpdates: typeof input.autoCheckUpdates === 'boolean' ? input.autoCheckUpdates : DEFAULT_APP_SETTINGS.autoCheckUpdates,
    closeToTray: typeof input.closeToTray === 'boolean' ? input.closeToTray : DEFAULT_APP_SETTINGS.closeToTray,
    launchAtLogin: typeof input.launchAtLogin === 'boolean' ? input.launchAtLogin : DEFAULT_APP_SETTINGS.launchAtLogin,
  };
}
