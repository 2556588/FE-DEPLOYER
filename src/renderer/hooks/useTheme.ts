import { useEffect, useState } from 'react';
import type { ThemePreference } from '../../shared/module-types';

export type EffectiveTheme = 'light' | 'dark';

function readSystemPrefersDark(): boolean {
  return typeof window !== 'undefined'
    && typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-color-scheme: dark)').matches;
}

/** 跟随系统偏好（jsdom 无 matchMedia 时按浅色处理）。 */
export function useSystemPrefersDark(): boolean {
  const [prefersDark, setPrefersDark] = useState(readSystemPrefersDark);
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const query = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = (event: MediaQueryListEvent): void => setPrefersDark(event.matches);
    query.addEventListener('change', onChange);
    return () => query.removeEventListener('change', onChange);
  }, []);
  return prefersDark;
}

/** 解析主题偏好并把它写到 documentElement[data-theme]（浅/深 Token 切换入口）。 */
export function useTheme(theme: ThemePreference | undefined): EffectiveTheme {
  const prefersDark = useSystemPrefersDark();
  const effective: EffectiveTheme = theme === 'dark' ? 'dark' : theme === 'light' ? 'light' : prefersDark ? 'dark' : 'light';
  useEffect(() => {
    document.documentElement.dataset.theme = effective;
  }, [effective]);
  return effective;
}
