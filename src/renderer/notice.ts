/** 渲染层统一通知形状（App 顶栏 notice 与各模块回调共用）。 */
export type Notice = { kind: 'success' | 'error' | 'warning' | 'info'; text: string };
