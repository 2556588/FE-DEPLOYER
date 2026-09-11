import type { FeDeployerApi } from '../shared/ipc-types';

declare global {
  interface Window {
    feDeployer: FeDeployerApi;
  }
}

export {};
