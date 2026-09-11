import { safeStorage } from 'electron';

export interface SecretStorageAdapter {
  isAvailable(): boolean;
  encrypt(value: string): Promise<string>;
  decrypt(value: string): Promise<string>;
}

export class ElectronSecretStorage implements SecretStorageAdapter {
  isAvailable(): boolean {
    return safeStorage.isEncryptionAvailable();
  }

  async encrypt(value: string): Promise<string> {
    if (!this.isAvailable()) {
      throw new Error('当前系统暂不支持安全凭据存储');
    }
    const encrypted = await safeStorage.encryptString(value);
    return encrypted.toString('base64');
  }

  async decrypt(value: string): Promise<string> {
    if (!this.isAvailable()) {
      throw new Error('当前系统暂不支持安全凭据存储');
    }
    return safeStorage.decryptString(Buffer.from(value, 'base64'));
  }
}

export class MemorySecretStorage implements SecretStorageAdapter {
  isAvailable(): boolean {
    return true;
  }

  async encrypt(value: string): Promise<string> {
    return Buffer.from(value, 'utf8').toString('base64');
  }

  async decrypt(value: string): Promise<string> {
    return Buffer.from(value, 'base64').toString('utf8');
  }
}
