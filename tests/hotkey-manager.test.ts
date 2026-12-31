import { HotkeyManager } from '../src/main/hotkey-manager';

describe('HotkeyManager', () => {
  it('registers an accelerator and keeps the activation callback', async () => {
    const registered: string[] = [];
    let activated: (() => void) | undefined;
    const manager = new HotkeyManager({
      registerFn: (accelerator, handler) => {
        registered.push(accelerator);
        activated = handler;
        return true;
      },
      unregisterFn: (accelerator) => {
        const index = registered.indexOf(accelerator);
        if (index >= 0) registered.splice(index, 1);
      },
    });

    const onActivate = vi.fn();
    await expect(manager.register('Alt+Space', onActivate)).resolves.toEqual({ registered: true });
    expect(manager.current()).toBe('Alt+Space');
    expect(registered).toEqual(['Alt+Space']);
    activated?.();
    expect(onActivate).toHaveBeenCalledTimes(1);
  });

  it('returns a structured failure on conflict without throwing', async () => {
    const manager = new HotkeyManager({ registerFn: () => false });
    const result = await manager.register('Ctrl+K', () => undefined);
    expect(result.registered).toBe(false);
    expect(result.error).toContain('占用');
    expect(manager.current()).toBeUndefined();
  });

  it('reports failures when the register implementation throws', async () => {
    const manager = new HotkeyManager({ registerFn: () => { throw new Error('boom'); } });
    const result = await manager.register('Alt+X', () => undefined);
    expect(result.registered).toBe(false);
    expect(result.error).toContain('boom');
  });

  it('replaces the previous accelerator and unregisters the old key', async () => {
    const unregistered: string[] = [];
    const manager = new HotkeyManager({
      registerFn: () => true,
      unregisterFn: (accelerator) => { unregistered.push(accelerator); },
    });
    await manager.register('Alt+Space', () => undefined);
    await manager.register('Ctrl+Shift+P', () => undefined);
    expect(manager.current()).toBe('Ctrl+Shift+P');
    expect(unregistered).toEqual(['Alt+Space']);
  });

  it('keeps the registration when the same accelerator is re-registered', async () => {
    const registerFn = vi.fn(() => true);
    const manager = new HotkeyManager({ registerFn, unregisterFn: () => undefined });
    await manager.register('Alt+Space', () => undefined);
    await expect(manager.register('Alt+Space', () => undefined)).resolves.toEqual({ registered: true });
    expect(registerFn).toHaveBeenCalledTimes(1);
  });

  it('unregister clears state and tolerates a throwing unregister implementation', async () => {
    const manager = new HotkeyManager({
      registerFn: () => true,
      unregisterFn: () => { throw new Error('unregister failed'); },
    });
    await manager.register('Alt+Space', () => undefined);
    await expect(manager.unregister()).resolves.toBeUndefined();
    expect(manager.current()).toBeUndefined();
    // 未注册时 unregister 是空操作。
    await expect(manager.unregister()).resolves.toBeUndefined();
  });

  it('treats an empty accelerator as clearing the registration', async () => {
    const manager = new HotkeyManager({ registerFn: () => true, unregisterFn: () => undefined });
    await manager.register('Alt+Space', () => undefined);
    const result = await manager.register('  ', () => undefined);
    expect(result.registered).toBe(false);
    expect(manager.current()).toBeUndefined();
  });
});
