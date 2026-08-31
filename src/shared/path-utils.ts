import path from 'node:path';

export function assertSafeRelativePath(value: string, fieldName: string): string {
  const trimmed = value.trim();
  if (!trimmed || path.isAbsolute(trimmed)) {
    throw new Error(`${fieldName} 必须是相对路径`);
  }
  const normalised = trimmed.replaceAll('\\', '/');
  const parts = normalised.split('/');
  if (parts.some((part) => part === '..' || part === '')) {
    throw new Error(`${fieldName} 不能包含空路径段或 ..`);
  }
  if (parts.some((part) => part === '.')) {
    throw new Error(`${fieldName} 不能包含 . 路径段`);
  }
  return normalised;
}

export function resolveInside(root: string, relativePath: string, fieldName: string): string {
  const safeRelative = assertSafeRelativePath(relativePath, fieldName);
  const rootResolved = path.resolve(root);
  const target = path.resolve(rootResolved, safeRelative);
  if (target !== rootResolved && !target.startsWith(`${rootResolved}${path.sep}`)) {
    throw new Error(`${fieldName} 必须位于项目目录内`);
  }
  return target;
}

export function assertSafeRemotePath(value: string): string {
  const trimmed = value.trim();
  if (!trimmed || !trimmed.startsWith('/') || trimmed === '/') {
    throw new Error('远程部署路径必须是绝对路径且不能为根目录');
  }
  const normalised = path.posix.normalize(trimmed);
  if (normalised !== trimmed || normalised.includes('/../') || normalised.endsWith('/..')) {
    throw new Error('远程部署路径不能包含 .. 或非规范化路径');
  }
  return normalised;
}

export function safeFileName(value: string): string {
  const result = value.replace(/[^a-zA-Z0-9._-]/g, '-');
  return result || 'release';
}
