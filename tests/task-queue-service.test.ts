import { TaskQueueService } from '../src/main/services/task-queue-service';

describe('TaskQueueService', () => {
  it('records a running entry and finishes it with mapped status and message', () => {
    const changes: number[] = [];
    const service = new TaskQueueService(() => changes.push(service.list().length));
    const entry = service.start({ kind: 'manual', configId: 'one', configName: '项目一', environmentNames: ['默认环境', '测试环境'] });

    expect(entry.status).toBe('running');
    expect(entry.environmentNames).toEqual(['默认环境', '测试环境']);
    expect(entry.finishedAt).toBeUndefined();
    expect(service.runningCount()).toBe(1);

    service.finish(entry.id, { status: 'success', message: '发布成功' });
    const list = service.list();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ id: entry.id, status: 'success', message: '发布成功' });
    expect(list[0]?.finishedAt).toBeDefined();
    expect(service.runningCount()).toBe(0);
    // 每次变化都通知（start + finish 共 2 次）。
    expect(changes).toEqual([1, 1]);
  });

  it('lists newest first and keeps monitor entries distinguishable', () => {
    const service = new TaskQueueService();
    const first = service.start({ kind: 'monitor', configName: '监听任务' });
    const second = service.start({ kind: 'manual', configName: '手动任务' });

    const list = service.list();
    expect(list.map((entry) => entry.id)).toEqual([second.id, first.id]);
    expect(list[1]?.kind).toBe('monitor');
    // 未提供环境名时回退为默认环境。
    expect(list[0]?.environmentNames).toEqual(['默认环境']);
  });

  it('ignores repeated finish and unknown ids', () => {
    const service = new TaskQueueService();
    const entry = service.start({ kind: 'manual' });
    service.finish(entry.id, { status: 'success', message: '第一次' });
    service.finish(entry.id, { status: 'failed', message: '第二次' });
    service.finish('missing-id', { status: 'failed' });
    expect(service.list()).toHaveLength(1);
    expect(service.list()[0]).toMatchObject({ status: 'success', message: '第一次' });
  });

  it('swallows onChange failures and keeps task state intact', () => {
    const service = new TaskQueueService(() => { throw new Error('notify failed'); });
    const entry = service.start({ kind: 'manual' });
    expect(() => service.finish(entry.id, { status: 'failed', message: 'x' })).not.toThrow();
    expect(service.list()[0]?.status).toBe('failed');
  });

  it('trims the oldest finished entries beyond the cap but never running ones', () => {
    const service = new TaskQueueService();
    const running = service.start({ kind: 'manual', configName: '一直在跑' });
    for (let index = 0; index < 55; index += 1) {
      const entry = service.start({ kind: 'manual', configName: `task-${index}` });
      service.finish(entry.id, { status: 'success' });
    }
    const list = service.list();
    expect(list).toHaveLength(TaskQueueService.MAX_ENTRIES);
    // 运行中的条目始终保留；被淘汰的是最旧的已完成记录（task-0 到 task-5）。
    expect(list.filter((entry) => entry.status === 'running')).toHaveLength(1);
    expect(list.some((entry) => entry.id === running.id)).toBe(true);
    expect(list.some((entry) => entry.configName === 'task-0')).toBe(false);
    expect(list.some((entry) => entry.configName === 'task-54')).toBe(true);
  });
});
