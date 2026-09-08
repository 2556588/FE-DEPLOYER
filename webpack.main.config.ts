import type { Configuration } from 'webpack';

import { createRules } from './webpack.rules';
import { createPlugins } from './webpack.plugins';

export const mainConfig: Configuration = {
  /**
   * This is the main entry point for your application, it's the first file
   * that runs in the main process.
   */
  entry: './src/index.ts',
  // Put your normal webpack config below here
  module: {
    rules: createRules(),
  },
  plugins: createPlugins(),
  resolve: {
    alias: { 'cpu-features': false },
    extensions: ['.js', '.ts', '.jsx', '.tsx', '.css', '.json'],
  },
};
