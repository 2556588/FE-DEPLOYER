import { useEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import { trapModalTab } from './modal-behavior';

export interface CommandItem {
  id: string;
  title: string;
  hint?: string;
  keywords?: string[];
  run: () => void;
}

interface CommandPaletteProps {
  open: boolean;
  onClose: () => void;
  commands: CommandItem[];
}

/**
 * Ctrl+K 命令面板：即时过滤全部命令（标题/说明/关键词），方向键选择、回车执行、Escape 关闭。
 * 命令清单由 App 按模块注册表与当前状态动态生成。
 */
export function CommandPalette({ open, onClose, commands }: CommandPaletteProps): JSX.Element | null {
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  const filtered = useMemo(() => {
    const keyword = query.trim().toLowerCase();
    if (!keyword) return commands;
    return commands.filter((command) => [command.title, command.hint ?? '', ...(command.keywords ?? [])]
      .some((text) => text.toLowerCase().includes(keyword)));
  }, [commands, query]);

  useEffect(() => {
    if (open) {
      setQuery('');
      setActiveIndex(0);
      // 等弹窗挂载后聚焦搜索框
      queueMicrotask(() => inputRef.current?.focus());
    }
  }, [open]);

  useEffect(() => {
    setActiveIndex((current) => Math.min(current, Math.max(0, filtered.length - 1)));
  }, [filtered.length]);

  if (!open) return null;

  const runActive = (): void => {
    const command = filtered[activeIndex];
    if (!command) return;
    onClose();
    command.run();
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key === 'Escape') {
      event.stopPropagation();
      onClose();
      return;
    }
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setActiveIndex((current) => (filtered.length ? (current + 1) % filtered.length : 0));
      return;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      setActiveIndex((current) => (filtered.length ? (current - 1 + filtered.length) % filtered.length : 0));
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      runActive();
      return;
    }
    trapModalTab(event);
  };

  return (
    <div className="modal-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }} onKeyDown={onKeyDown}>
      <section className="modal-card command-palette" role="dialog" aria-modal="true" aria-label="命令面板">
        <input
          ref={inputRef}
          className="command-palette-input"
          aria-label="搜索命令"
          placeholder="搜索命令、模块、设置…"
          value={query}
          onChange={(event) => { setQuery(event.target.value); setActiveIndex(0); }}
        />
        {filtered.length === 0
          ? <div className="command-palette-empty" role="status">没有匹配的命令</div>
          : (
            <ul className="command-palette-list" role="listbox" aria-label="可用命令">
              {filtered.map((command, index) => (
                <li key={command.id} role="option" aria-selected={index === activeIndex}>
                  <button
                    type="button"
                    className={`command-palette-item${index === activeIndex ? ' active' : ''}`}
                    onMouseEnter={() => setActiveIndex(index)}
                    onClick={() => { onClose(); command.run(); }}
                  >
                    <span className="command-palette-title">{command.title}</span>
                    {command.hint && <span className="command-palette-hint">{command.hint}</span>}
                  </button>
                </li>
              ))}
            </ul>
          )}
        <div className="command-palette-footer">
          <span>↑↓ 选择</span>
          <span>↵ 执行</span>
          <span>Esc 关闭</span>
        </div>
      </section>
    </div>
  );
}
