import ForkTsCheckerWebpackPlugin from 'fork-ts-checker-webpack-plugin';

export function createPlugins(): InstanceType<typeof ForkTsCheckerWebpackPlugin>[] {
  return [
    new ForkTsCheckerWebpackPlugin({
      logger: 'webpack-infrastructure',
    }),
  ];
}
