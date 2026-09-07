import { loadRendererEntry, resolveRendererEntry } from '../src/main/renderer-entry';

class RecordingWindow {
  loadedUrl: string | undefined;
  loadedFile: string | undefined;

  async loadURL(url: string): Promise<void> {
    this.loadedUrl = url;
  }

  async loadFile(filePath: string): Promise<void> {
    this.loadedFile = filePath;
  }
}

describe('renderer entry loading', () => {
  it.each([
    ['http://localhost:3000/main_window', { kind: 'url', value: 'http://localhost:3000/main_window' }],
    ['https://localhost:3000/main_window', { kind: 'url', value: 'https://localhost:3000/main_window' }],
    ['file://D:\\apps\\fe-deployer\\index.html', { kind: 'file', value: 'D:\\apps\\fe-deployer\\index.html' }],
    ['file:///D:/apps/fe-deployer/index.html', { kind: 'file', value: 'D:\\apps\\fe-deployer\\index.html' }],
  ] as const)('resolves %s to its loadable target', (entry, expected) => {
    expect(resolveRendererEntry(entry)).toEqual(expected);
  });

  it('rejects an unsupported remote renderer scheme', () => {
    expect(() => resolveRendererEntry('ftp://example.test/index.html')).toThrow('Unsupported renderer entry scheme');
  });

  it('uses loadURL for a development HTTPS entry', async () => {
    const window = new RecordingWindow();

    await loadRendererEntry(window, 'https://localhost:3000/main_window');

    expect(window.loadedUrl).toBe('https://localhost:3000/main_window');
    expect(window.loadedFile).toBeUndefined();
  });

  it('uses loadFile for a packaged renderer entry', async () => {
    const window = new RecordingWindow();

    await loadRendererEntry(window, 'file://D:\\apps\\fe-deployer\\index.html');

    expect(window.loadedFile).toBe('D:\\apps\\fe-deployer\\index.html');
    expect(window.loadedUrl).toBeUndefined();
  });
});
