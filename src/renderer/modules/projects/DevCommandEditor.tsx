import { useState } from 'react';
import type { DevCommandPresetInput } from '../../../shared/project-types';
import type { Notice } from '../../notice';

interface DevCommandEditorProps {
  presets: Array<{ id: string; label: string; program: string; args: string[]; source: 'script' | 'custom'; isDefault?: boolean }>;
  onSave: (commands: DevCommandPresetInput[]) => void;
  onNotice: (kind: Notice['kind'], text: string) => void;
}

interface DraftCommand {
  id: string;
  label: string;
  program: string;
  argsText: string;
}

/** 开发命令预设编辑器：label/program/args 行内编辑，保存时整体写回项目。 */
export function DevCommandEditor({ presets, onSave, onNotice }: DevCommandEditorProps): JSX.Element {
  const [drafts, setDrafts] = useState<DraftCommand[]>(presets.map((preset) => ({
    id: preset.id,
    label: preset.label,
    program: preset.program,
    argsText: preset.args.join(' '),
  })));
  const [dirty, setDirty] = useState(false);

  const update = (id: string, patch: Partial<DraftCommand>): void => {
    setDrafts((current) => current.map((draft) => (draft.id === id ? { ...draft, ...patch } : draft)));
    setDirty(true);
  };

  const addCommand = (): void => {
    setDrafts((current) => [...current, { id: `new-${current.length + 1}`, label: '新命令', program: 'npm.cmd', argsText: 'run dev' }]);
    setDirty(true);
  };

  const removeCommand = (id: string): void => {
    setDrafts((current) => current.filter((draft) => draft.id !== id));
    setDirty(true);
  };

  const save = (): void => {
    for (const draft of drafts) {
      if (!draft.program.trim()) {
        onNotice('warning', `命令「${draft.label || draft.id}」缺少 program`);
        return;
      }
    }
    onSave(drafts.map((draft) => ({
      ...(draft.id.startsWith('new-') ? {} : { id: draft.id }),
      label: draft.label,
      program: draft.program.trim(),
      args: draft.argsText.trim() ? draft.argsText.trim().split(/\s+/u) : [],
      source: 'custom' as const,
    })));
    setDirty(false);
  };

  return (
    <div className="dev-command-editor">
      {drafts.map((draft) => (
        <div key={draft.id} className="dev-command-edit-row">
          <input aria-label="命令名称" value={draft.label} onChange={(event) => update(draft.id, { label: event.target.value })} />
          <input aria-label="可执行程序" value={draft.program} placeholder="npm.cmd" onChange={(event) => update(draft.id, { program: event.target.value })} />
          <input aria-label="命令参数" value={draft.argsText} placeholder="run dev" onChange={(event) => update(draft.id, { argsText: event.target.value })} />
          <button type="button" className="button secondary" aria-label={`删除命令 ${draft.label}`} onClick={() => removeCommand(draft.id)}>删除</button>
        </div>
      ))}
      <div className="action-row">
        <button type="button" className="button secondary" onClick={addCommand}>添加命令</button>
        <button type="button" className="button primary" disabled={!dirty} onClick={save}>保存命令</button>
      </div>
    </div>
  );
}
