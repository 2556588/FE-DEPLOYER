export interface ExitApplication {
  exit(code: number): void;
}

export function exitAfterStartupFailure(
  application: ExitApplication,
  error: unknown,
  logger: Pick<Console, 'error'> = console,
): void {
  logger.error('FE Deployer startup failed', error);
  application.exit(1);
}
