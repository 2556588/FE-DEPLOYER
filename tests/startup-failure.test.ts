import { exitAfterStartupFailure } from '../src/main/startup-failure';

describe('startup failure handling', () => {
  it('logs the failure and requests a non-zero exit code', () => {
    const exitCodes: number[] = [];
    const logged: unknown[][] = [];
    const application = { exit: (code: number) => exitCodes.push(code) };
    const logger = { error: (...values: unknown[]) => logged.push(values) } as Pick<Console, 'error'>;
    const failure = new Error('renderer could not be loaded');

    exitAfterStartupFailure(application, failure, logger);

    expect(logged).toEqual([['FE Deployer startup failed', failure]]);
    expect(exitCodes).toEqual([1]);
  });
});
