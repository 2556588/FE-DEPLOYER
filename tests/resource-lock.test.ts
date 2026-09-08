import { ResourceLockService } from '../src/main/services/resource-lock';

describe('ResourceLockService', () => {
  it('serializes overlapping resources and releases idempotently', () => {
    const locks = new ResourceLockService();
    const first = locks.acquire(['project:/demo', 'remote:test:/srv/site']);
    expect(locks.isLocked('project:/demo')).toBe(true);
    expect(() => locks.acquire(['remote:test:/srv/site'])).toThrow(/资源正在被另一个任务使用/u);
    first.release();
    first.release();
    expect(locks.isLocked('project:/demo')).toBe(false);
    expect(() => locks.acquire(['project:/demo'])).not.toThrow();
  });

  it('deduplicates and normalizes lock keys', () => {
    const locks = new ResourceLockService();
    const handle = locks.acquire(['  project:/demo ', 'project:/demo']);
    expect(handle.keys).toEqual(['project:/demo']);
    handle.release();
  });
});
