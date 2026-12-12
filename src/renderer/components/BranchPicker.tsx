import { useEffect, useRef, useState } from 'react';
import type { GitRef } from '../../shared/config-types';

export function BranchPicker({
  value,
  refs,
  currentBranch,
  onChange,
  onRefresh,
  disabled,
}: {
  value: string;
  refs: GitRef[];
  currentBranch?: string;
  onChange: (value: string) => void;
  onRefresh: () => void;
  disabled?: boolean;
}): JSX.Element {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState(value);
  const pickerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) setDraft(value);
  }, [value, open]);
  useEffect(() => {
    const closeOnOutsideClick = (event: MouseEvent): void => {
      if (pickerRef.current && !pickerRef.current.contains(event.target as Node)) {
        setDraft(value);
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', closeOnOutsideClick);
    return () => document.removeEventListener('mousedown', closeOnOutsideClick);
  }, [value]);

  const filteredRefs = refs.filter((item) => item.displayName.toLowerCase().includes(draft.trim().toLowerCase()));
  const closeAndRestore = (): void => {
    setDraft(value);
    setOpen(false);
  };
  const selectRef = (nextValue: string): void => {
    onChange(nextValue);
    setDraft(nextValue);
    setOpen(false);
  };
  const commitDraft = (): void => {
    const nextValue = draft.trim();
    if (!nextValue) {
      selectRef('');
      return;
    }
    const exact = refs.find((item) => item.displayName === nextValue);
    if (exact) selectRef(exact.displayName);
    else closeAndRestore();
  };

  return <div className="branch-picker" ref={pickerRef}>
    <div className={`branch-input-shell ${open ? 'is-open' : ''}`}>
      <input
        placeholder={open ? '输入关键字筛选分支' : '留空 = 当前项目分支'}
        aria-label="目标分支"
        disabled={disabled}
        value={open ? draft : value}
        onFocus={() => { setDraft(value); setOpen(true); }}
        onChange={(event) => { setDraft(event.target.value); setOpen(true); }}
        onBlur={(event) => {
          if (!event.relatedTarget || !pickerRef.current?.contains(event.relatedTarget as Node)) closeAndRestore();
        }}
        onKeyDown={(event) => {
          if (event.key === 'Escape') { event.preventDefault(); closeAndRestore(); }
          if (event.key === 'Enter') {
            event.preventDefault();
            if (filteredRefs[0] && draft.trim() !== filteredRefs[0].displayName) selectRef(filteredRefs[0].displayName);
            else commitDraft();
          }
        }}
      />
      <button type="button" className="branch-toggle" aria-label={open ? '收起分支列表' : '展开分支列表'} aria-expanded={open} disabled={disabled} onMouseDown={(event) => event.preventDefault()} onClick={() => { if (open) closeAndRestore(); else { setDraft(value); setOpen(true); } }}>
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M6 9l6 6 6-6" /></svg>
      </button>
    </div>
    {open && <div className="branch-menu" role="listbox" aria-label="分支列表">
      <div className="branch-menu-head"><span>可用分支</span><button type="button" className="text-button" onClick={onRefresh}>刷新</button></div>
      <button type="button" className={`branch-option current-choice ${value === '' ? 'selected' : ''}`} onClick={() => selectRef('')}>
        <span className="branch-option-name">当前项目分支{currentBranch ? `（${currentBranch}）` : ''}</span><span className="branch-badge">默认</span>
      </button>
      <div className="branch-options-scroll">
        {filteredRefs.length ? filteredRefs.map((item) => {
          const isCurrent = item.type === 'localBranch' && item.displayName === currentBranch;
          const isSelected = value === item.displayName;
          return <button type="button" role="option" aria-selected={isSelected} className={`branch-option ${isSelected ? 'selected' : ''} ${isCurrent ? 'current-branch' : ''}`} key={`${item.type}-${item.name}`} onClick={() => selectRef(item.displayName)}>
            <span className="branch-option-name"><span className="branch-kind">{item.type === 'remoteBranch' ? '远程' : '本地'}</span>{item.displayName}</span>{isCurrent && <span className="branch-badge current">当前</span>}
          </button>;
        }) : <div className="branch-empty">没有匹配的分支，按 Esc 恢复已保存选择。</div>}
      </div>
      <div className="branch-menu-foot">共 {refs.length} 个分支 · 无效输入会恢复已保存选择</div>
    </div>}
  </div>;
}
