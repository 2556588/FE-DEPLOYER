export interface HotkeyManagerDeps {
  /** 注册全局快捷键；返回 false 或 rejected 表示注册失败（如被其他应用占用）。 */
  registerFn?: (accelerator: string, handler: () => void) => boolean | Promise<boolean>;
  unregisterFn?: (accelerator: string) => void | Promise<void>;
}

export interface HotkeyRegistrationResult {
  registered: boolean;
  error?: string;
}

/**
 * 全局快捷键封装：注册失败（冲突/非法组合键）返回结构化结果而非抛错，
 * 绝不让快捷键问题阻断应用启动。
 */
export class HotkeyManager {
  private accelerator: string | undefined;
  private readonly registerFn: (accelerator: string, handler: () => void) => boolean | Promise<boolean>;
  private readonly unregisterFn: (accelerator: string) => void | Promise<void>;

  constructor(deps: HotkeyManagerDeps = {}) {
    this.registerFn = deps.registerFn ?? defaultRegister;
    this.unregisterFn = deps.unregisterFn ?? defaultUnregister;
  }

  async register(accelerator: string, onActivate: () => void): Promise<HotkeyRegistrationResult> {
    const trimmed = accelerator.trim();
    if (!trimmed) return this.unregisterAndReport('快捷键组合为空，已清除注册');
    if (this.accelerator === trimmed) return { registered: true };
    // 换键前先注销旧键，避免旧回调继续触发。
    await this.unregister();
    try {
      const ok = await this.registerFn(trimmed, onActivate);
      if (!ok) {
        return { registered: false, error: `快捷键 ${trimmed} 注册失败：可能已被其他应用占用` };
      }
      this.accelerator = trimmed;
      return { registered: true };
    } catch (error) {
      this.accelerator = undefined;
      return { registered: false, error: `快捷键 ${trimmed} 注册失败：${error instanceof Error ? error.message : String(error)}` };
    }
  }

  /** 注销当前快捷键（未注册时为空操作）。 */
  async unregister(): Promise<void> {
    const accelerator = this.accelerator;
    this.accelerator = undefined;
    if (!accelerator) return;
    try {
      await this.unregisterFn(accelerator);
    } catch {
      /* 注销失败不影响主流程 */
    }
  }

  current(): string | undefined {
    return this.accelerator;
  }

  private async unregisterAndReport(message: string): Promise<HotkeyRegistrationResult> {
    await this.unregister();
    return { registered: false, error: message };
  }
}

async function defaultRegister(accelerator: string, handler: () => void): Promise<boolean> {
  const { globalShortcut } = await import('electron');
  return globalShortcut.register(accelerator, handler);
}

async function defaultUnregister(accelerator: string): Promise<void> {
  const { globalShortcut } = await import('electron');
  globalShortcut.unregister(accelerator);
}
