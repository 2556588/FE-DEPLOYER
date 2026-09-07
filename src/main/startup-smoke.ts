import type { ExitApplication } from './startup-failure';
import { exitAfterStartupFailure } from './startup-failure';

const SMOKE_ARGUMENT = '--smoke-test';
const SMOKE_SUCCESS_MARKER = 'FE_DEPLOYER_SMOKE_OK\n';

export function isStartupSmoke(arguments_: readonly string[]): boolean {
  return arguments_.includes(SMOKE_ARGUMENT);
}

export function completeStartupSmoke(
  application: ExitApplication,
  output: Pick<NodeJS.WriteStream, 'write'>,
): void {
  output.write(SMOKE_SUCCESS_MARKER, (error) => {
    if (error) {
      exitAfterStartupFailure(application, error);
      return;
    }

    application.exit(0);
  });
}
