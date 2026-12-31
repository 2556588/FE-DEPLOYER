import { UserFacingError } from '../../shared/errors';

export interface ClipboardGuardDeps {
  readClipboard?: () => Promise<string>;
  writeClipboard?: (value: string) => Promise<void>;
  setTimeoutFn?: (handler: () => void, timeoutMs: number) => ReturnType<typeof setTimeout>;
  clearTimeoutFn?: (timer: ReturnType<typeof setTimeout>) => void;
}

/**
 * 剪贴板守卫：复制敏感值后按配置秒数自动清空；到期时只有当前剪贴板文本
 * 仍等于当初复制的密钥才清空，避免误删用户新复制的内容。
 */
export class ClipboardGuard {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly pending = new Map<ReturnType<typeof setTimeout>, string>();
  private readonly readClipboard: () => Promise<string>;
  private readonly writeClipboard: (value: string) => Promise<void>;
  private readonly setTimeoutFn: (handler: () => void, timeoutMs: number) => ReturnType<typeof setTimeout>;
  private readonly clearTimeoutFn: (timer: ReturnType<typeof setTimeout>) => void;

  constructor(deps: ClipboardGuardDeps = {}) {
    this.readClipboard = deps.readClipboard ?? defaultReadClipboard;
    this.writeClipboard = deps.writeClipboard ?? defaultWriteClipboard;
    this.setTimeoutFn = deps.setTimeoutFn ?? ((handler, timeoutMs) => setTimeout(handler, timeoutMs));
    this.clearTimeoutFn = deps.clearTimeoutFn ?? ((timer) => clearTimeout(timer));
  }

  /** 写入敏感值并启动倒计时；clearAfterSeconds === 0 表示关闭自动清空。 */
  async copySecret(text: string, clearAfterSeconds: number): Promise<void> {
    if (!Number.isFinite(clearAfterSeconds) || clearAfterSeconds < 0) {
      throw new UserFacingError('clipboard-clear-invalid', '剪贴板自动清空秒数不能为负数');
    }
    await this.writeClipboard(text);
    this.cancel();
    if (clearAfterSeconds === 0) return;
    const timer = this.setTimeoutFn(() => {
      this.pending.delete(timer);
      void this.clearIfUnchanged(text);
    }, clearAfterSeconds * 1000);
    this.pending.set(timer, text);
  }

  /** 取消当前待执行的自动清空。 */
  cancel(): void {
    for (const timer of this.pending.keys()) {
      this.clearTimeoutFn(timer);
    }
    this.pending.clear();
  }

  /** 仅供 toolbox 智能检测复用：最近一次复制的密钥文本（若定时器仍存活）。 */
  lastCopiedSecret(): string | undefined {
    return [...this.pending.values()].at(-1);
  }

  private async clearIfUnchanged(expected: string): Promise<void> {
    try {
      const current = await this.readClipboard();
      if (current !== expected) return;
      await this.writeClipboard('');
    } catch { /* 剪贴板不可用时不影响主流程 */ }
  }
}

async function defaultReadClipboard(): Promise<string> {
  const { clipboard } = await import('electron');
  return clipboard.readText();
}

async function defaultWriteClipboard(value: string): Promise<void> {
  const { clipboard } = await import('electron');
  clipboard.writeText(value);
}
