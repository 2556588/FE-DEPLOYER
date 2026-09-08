import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveRendererEntry } from './renderer-entry';

/**
 * Renderer navigation is limited to the entry's own origin (or packaged
 * file:// resources). External destinations must be opened by an explicit
 * user-controlled browser, never by the privileged application window.
 */
export function isAllowedRendererNavigation(candidate: string, entry: string): boolean {
  try {
    const expected = resolveRendererEntry(entry);
    const target = new URL(candidate);
    if (expected.kind === 'file') {
      if (target.protocol !== 'file:') return false;
      const candidatePath = fileURLToPath(target, { windows: process.platform === 'win32' });
      return path.resolve(candidatePath) === path.resolve(expected.value);
    }
    const expectedUrl = new URL(expected.value);
    return (target.protocol === 'http:' || target.protocol === 'https:')
      && target.origin === expectedUrl.origin
      && isLocalDevelopmentOrigin(expectedUrl);
  } catch {
    return false;
  }
}

function isLocalDevelopmentOrigin(url: URL): boolean {
  return url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]' || url.hostname === '::1';
}
