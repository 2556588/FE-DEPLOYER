import { randomUUID } from 'node:crypto';
import type { TaskQueueEntry } from '../../shared/task-queue-types';

export interface TaskQueueStartInput {
  kind: TaskQueueEntry['kind'];
  configId?: string;
  configName?: string;
  environmentNames?: string[];
}

export interface TaskQueueFinishInput {
  status: TaskQueueEntry['status'];
  message?: string;
}

/**
 * 全局任务面板：记录每次手动/监听发布的运行与结果（内存态，保留最近 50 条）。
 * 资源锁是立即失败不排队，所以面板展示的是「运行中 + 最近结果」，不是等待队列。
 */
export class TaskQueueService {
  static readonly MAX_ENTRIES = 50;

  private readonly entries = new Map<string, TaskQueueEntry>();
  /** 同毫秒启动时的稳定排序序号（越大越新）。 */
  private readonly sequence = new Map<string, number>();
  private nextSequence = 0;

  constructor(private readonly onChange?: () => void) {}

  /** 记录一个新任务并置顶；返回的 id 用于 finish。 */
  start(input: TaskQueueStartInput): TaskQueueEntry {
    const entry: TaskQueueEntry = {
      id: randomUUID(),
      kind: input.kind,
      configId: input.configId,
      configName: input.configName,
      environmentNames: input.environmentNames?.length ? input.environmentNames : ['默认环境'],
      status: 'running',
      startedAt: new Date().toISOString(),
    };
    this.entries.set(entry.id, entry);
    this.sequence.set(entry.id, this.nextSequence++);
    this.trim();
    this.notify();
    return entry;
  }

  /** 结束一个运行中的任务；重复 finish 或未知 id 是空操作。 */
  finish(id: string, input: TaskQueueFinishInput): void {
    const entry = this.entries.get(id);
    if (!entry || entry.status !== 'running') return;
    entry.status = input.status;
    entry.message = input.message?.trim().slice(0, 500) || undefined;
    entry.finishedAt = new Date().toISOString();
    this.notify();
  }

  /** 最新优先（同毫秒按启动顺序稳定排序）。 */
  list(): TaskQueueEntry[] {
    return [...this.entries.values()].sort((left, right) =>
      Date.parse(right.startedAt) - Date.parse(left.startedAt)
      || (this.sequence.get(right.id) ?? 0) - (this.sequence.get(left.id) ?? 0));
  }

  runningCount(): number {
    return this.list().filter((entry) => entry.status === 'running').length;
  }

  /** 容量淘汰：按启动顺序淘汰最旧的已完成记录，运行中的任务始终保留。 */
  private trim(): void {
    const overflow = this.entries.size - TaskQueueService.MAX_ENTRIES;
    if (overflow <= 0) return;
    const finished = [...this.entries.values()].filter((entry) => entry.status !== 'running');
    finished.sort((left, right) => (this.sequence.get(left.id) ?? 0) - (this.sequence.get(right.id) ?? 0));
    for (const entry of finished.slice(0, overflow)) {
      this.entries.delete(entry.id);
      this.sequence.delete(entry.id);
    }
  }

  private notify(): void {
    try {
      this.onChange?.();
    } catch {
      /* 面板通知失败不影响发布任务 */
    }
  }
}
