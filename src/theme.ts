import { useEffect, useState } from 'react';

// Light / dark: follows the system until you pick one; the choice is remembered per browser.
export type Theme = 'light' | 'dark';
const KEY = 'tracker.theme';
const darkQuery = () => window.matchMedia('(prefers-color-scheme: dark)');

function stored(): Theme | null {
  try {
    const v = localStorage.getItem(KEY);
    return v === 'light' || v === 'dark' ? v : null;
  } catch {
    return null;
  }
}

const effective = (choice: Theme | null): Theme => choice ?? (darkQuery().matches ? 'dark' : 'light');

/** Set data-theme on <html> (or clear it to follow the system) and keep the browser chrome colour in step. */
export function applyTheme(choice: Theme | null = stored()) {
  const root = document.documentElement;
  if (choice) root.dataset.theme = choice;
  else delete root.dataset.theme;
  // index.html has one theme-color meta per scheme; pin both to the choice, or restore them to follow the system.
  const metas = document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]');
  metas.forEach((m, i) => {
    const scheme: Theme = choice ?? (i === 0 ? 'light' : 'dark');
    m.content = scheme === 'dark' ? '#000000' : '#f5f5f7';
    m.media = choice ? 'all' : `(prefers-color-scheme: ${scheme})`;
  });
}

export function useTheme() {
  const [choice, setChoice] = useState<Theme | null>(stored);
  const [, rerender] = useState(0);
  useEffect(() => {
    // While following the system, re-render when the system theme changes.
    const q = darkQuery();
    const onChange = () => rerender((n) => n + 1);
    q.addEventListener('change', onChange);
    return () => q.removeEventListener('change', onChange);
  }, []);
  const set = (next: Theme | null) => {
    try {
      if (next) localStorage.setItem(KEY, next);
      else localStorage.removeItem(KEY);
    } catch {
      /* storage blocked: still switch for this visit */
    }
    applyTheme(next);
    setChoice(next);
  };
  const theme = effective(choice);
  return { theme, followsSystem: !choice, toggle: () => set(theme === 'dark' ? 'light' : 'dark'), followSystem: () => set(null) };
}
