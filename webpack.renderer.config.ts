import type { Configuration } from 'webpack';

import { createRules } from './webpack.rules';
import { createPlugins } from './webpack.plugins';

const rendererRules = createRules();
rendererRules.push({
  test: /\.css$/,
  use: [{ loader: 'style-loader' }, { loader: 'css-loader' }],
});

export const rendererConfig: Configuration = {
  // The renderer HTML uses a strict `script-src 'self'` CSP. Webpack's
  // default development `eval` devtool would be rejected before React runs.
  devtool: 'source-map',
  module: {
    rules: rendererRules,
  },
  plugins: createPlugins(),
  resolve: {
    extensions: ['.js', '.ts', '.jsx', '.tsx', '.css'],
  },
};
