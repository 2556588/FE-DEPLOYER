import type { IpcMainInvokeEvent } from 'electron';

const windows = [{ webContents: { id: 101 } }];

vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => windows },
  dialog: { showOpenDialog: vi.fn() },
  ipcMain: { handle: vi.fn() },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (value: string) => Buffer.from(value),
    decryptString: (value: Buffer) => value.toString('utf8'),
  },
}));

import { assertTrustedIpcSender } from '../src/main/ipc/handlers';

describe('privileged IPC sender policy', () => {
  const packagedEntry = 'file:///D:/apps/fe-deployer/index.html';

  it('accepts the known window only at the configured packaged entry', () => {
    expect(() => assertTrustedIpcSender(eventFor(101, packagedEntry), packagedEntry)).not.toThrow();
    expect(() => assertTrustedIpcSender(eventFor(101, `${packagedEntry}?route=settings`), packagedEntry)).not.toThrow();
  });

  it('rejects sibling files even when they belong to a known BrowserWindow', () => {
    expect(() => assertTrustedIpcSender(eventFor(101, 'file:///D:/apps/fe-deployer/other.html'), packagedEntry))
      .toThrow(/非应用页面/u);
  });

  it('rejects unknown windows and remote origins', () => {
    expect(() => assertTrustedIpcSender(eventFor(999, packagedEntry), packagedEntry)).toThrow(/未知窗口/u);
    expect(() => assertTrustedIpcSender(eventFor(101, 'https://example.com'), packagedEntry)).toThrow(/非应用页面/u);
  });
});

function eventFor(senderId: number, url: string): IpcMainInvokeEvent {
  return {
    sender: { id: senderId, getURL: () => url },
    senderFrame: { url },
  } as unknown as IpcMainInvokeEvent;
}
