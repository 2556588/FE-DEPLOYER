import { completeStartupSmoke, isStartupSmoke } from '../src/main/startup-smoke';

describe('startup smoke mode', () => {
  it('enables only for the exact smoke-test argument', () => {
    expect(isStartupSmoke(['app.exe', '--smoke-test'])).toBe(true);
    expect(isStartupSmoke(['app.exe', '--SMOKE-TEST'])).toBe(false);
    expect(isStartupSmoke(['app.exe', '--smoke-test=true'])).toBe(false);
    expect(isStartupSmoke(['app.exe'])).toBe(false);
  });

  it('writes the success marker before requesting exit', () => {
    const exitCodes: number[] = [];
    const writes: string[] = [];
    let completeWrite: (() => void) | undefined;
    const application = { exit: (code: number) => exitCodes.push(code) };
    const output = {
      write: (value: string, callback: () => void) => {
        writes.push(value);
        completeWrite = callback;
        return true;
      },
    } as unknown as Pick<NodeJS.WriteStream, 'write'>;

    completeStartupSmoke(application, output);

    expect(writes).toEqual(['FE_DEPLOYER_SMOKE_OK\n']);
    expect(exitCodes).toEqual([]);
    completeWrite?.();
    expect(exitCodes).toEqual([0]);
  });

  it('requests a failure exit when writing the success marker fails', () => {
    const exitCodes: number[] = [];
    let completeWrite: ((error?: Error | null) => void) | undefined;
    const application = { exit: (code: number) => exitCodes.push(code) };
    const output = {
      write: (_value: string, callback: (error?: Error | null) => void) => {
        completeWrite = callback;
        return true;
      },
    } as unknown as Pick<NodeJS.WriteStream, 'write'>;
    const writeFailure = new Error('stdout unavailable');
    const logError = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    completeStartupSmoke(application, output);
    completeWrite?.(writeFailure);

    expect(exitCodes).toEqual([1]);
    expect(logError).toHaveBeenCalledWith('FE Deployer startup failed', writeFailure);
  });
});
