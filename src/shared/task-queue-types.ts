/** 全局任务面板数据模型（主进程内存态，不落盘）。 */

export interface TaskQueueEntry {
  id: string;
  /** manual = 主界面手动发布；monitor = 分支监听自动/确认发布。 */
  kind: 'manual' | 'monitor';
  configId?: string;
  configName?: string;
  /** 本次任务的目标环境名。 */
  environmentNames: string[];
  status: 'running' | 'success' | 'failed' | 'cancelled' | 'uncertain';
  startedAt: string;
  finishedAt?: string;
  message?: string;
}
