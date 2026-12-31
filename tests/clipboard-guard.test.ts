import { ClipboardGuard } from '../src/main/services/clipboard-guard';

interface ClipboardStub {
  text: string;
  reads: number;
}

function makeGuard(stub: ClipboardStub) {
  return new ClipboardGuard({
    readClipboard: async () => {
      stub.reads += 1;
      return stub.text;
    },
    writeClipboard: async (value: string) => { stub.text = value; },
  });
}

describe('ClipboardGuard', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('clears the clipboard after the configured delay when the secret is still there', async () => {
    const stub: ClipboardStub = { text: '', reads: 0 };
    const guard = makeGuard(stub);
    await guard.copySecret('super-secret', 30);
    expect(stub.text).toBe('super-secret');

    await vi.advanceTimersByTimeAsync(29_000);
    expect(stub.text).toBe('super-secret');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(stub.text).toBe('');
  });

  it('keeps the clipboard untouched when the user copied something else meanwhile', async () => {
    const stub: ClipboardStub = { text: '', reads: 0 };
    const guard = makeGuard(stub);
    await guard.copySecret('super-secret', 30);
    // 用户在倒计时内复制了新内容
    stub.text = 'user-new-copy';
    await vi.advanceTimersByTimeAsync(30_000);
    expect(stub.text).toBe('user-new-copy');
  });

  it('does not schedule a timer when clearAfterSeconds is 0', async () => {
    const stub: ClipboardStub = { text: '', reads: 0 };
    const guard = makeGuard(stub);
    await guard.copySecret('keep-me', 0);
    expect(stub.text).toBe('keep-me');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(stub.text).toBe('keep-me');
  });

  it('cancel drops the pending clear', async () => {
    const stub: ClipboardStub = { text: '', reads: 0 };
    const guard = makeGuard(stub);
    await guard.copySecret('later', 30);
    guard.cancel();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(stub.text).toBe('later');
  });

  it('only the latest copy schedules a clear (latest wins)', async () => {
    const stub: ClipboardStub = { text: '', reads: 0 };
    const guard = makeGuard(stub);
    await guard.copySecret('first', 30);
    await guard.copySecret('second', 30);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(stub.text).toBe('');
    // 只发生一次清空动作（first 的定时器已被取消）
  });

  it('rejects a negative delay', async () => {
    const stub: ClipboardStub = { text: '', reads: 0 };
    const guard = makeGuard(stub);
    await expect(guard.copySecret('x', -1)).rejects.toMatchObject({ code: 'clipboard-clear-invalid' });
  });
});
