import { fileURLToPath } from 'node:url';

export interface RendererLoadWindow {
  loadURL(url: string): Promise<void>;
  loadFile(filePath: string): Promise<void>;
}

export type RendererEntry =
  | { kind: 'url'; value: string }
  | { kind: 'file'; value: string };

const malformedWindowsFileUrl = /^file:\/\/([A-Za-z]:[\\/].*)$/;

export function resolveRendererEntry(entry: string): RendererEntry {
  if (!entry.trim()) throw new Error('Renderer entry must not be empty');

  const malformedWindowsMatch = malformedWindowsFileUrl.exec(entry);
  if (malformedWindowsMatch?.[1]) {
    return { kind: 'file', value: malformedWindowsMatch[1] };
  }

  let target: URL;
  try {
    target = new URL(entry);
  } catch {
    throw new Error(`Invalid renderer entry: ${entry}`);
  }

  if (target.protocol === 'http:' || target.protocol === 'https:') {
    return { kind: 'url', value: entry };
  }

  if (target.protocol === 'file:') {
    return { kind: 'file', value: fileURLToPath(target, { windows: true }) };
  }

  throw new Error(`Unsupported renderer entry scheme: ${target.protocol}`);
}

export async function loadRendererEntry(window: RendererLoadWindow, entry: string): Promise<void> {
  const target = resolveRendererEntry(entry);
  if (target.kind === 'url') {
    await window.loadURL(target.value);
    return;
  }

  await window.loadFile(target.value);
}
