import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import type { UserTheme } from '../api/types';

export const THEME_STORAGE_KEY = 'qg_theme';

function readInitialTheme(): UserTheme {
  if (typeof document !== 'undefined') {
    const attr = document.documentElement.getAttribute('data-theme');
    if (attr === 'dark') {
      return 'dark';
    }
    if (attr === 'light') {
      return 'light';
    }
  }

  try {
    const saved = window.localStorage.getItem(THEME_STORAGE_KEY);
    if (saved === 'dark') {
      return 'dark';
    }
  } catch {
    // Ignore storage read errors in restricted contexts
  }

  return 'light';
}

function applyThemeToDocument(theme: UserTheme): void {
  if (typeof document === 'undefined') {
    return;
  }
  const root = document.documentElement;
  root.setAttribute('data-theme', theme);
  root.style.colorScheme = theme;
  if (theme === 'dark') {
    root.classList.add('dark');
  } else {
    root.classList.remove('dark');
  }
}

function persistThemeLocally(theme: UserTheme): void {
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, theme);
  } catch {
    // Ignore storage write errors in restricted contexts
  }
}

export interface ThemeContextValue {
  theme: UserTheme;
  isDark: boolean;
  setThemeLocal: (next: UserTheme) => void;
  toggleThemeLocal: () => UserTheme;
}

const ThemeContext = createContext<ThemeContextValue | null>(null);

export function ThemeProvider({ children }: { children: ReactNode }) {
  const [theme, setThemeState] = useState<UserTheme>(readInitialTheme);

  useEffect(() => {
    applyThemeToDocument(theme);
    persistThemeLocally(theme);
  }, [theme]);

  const setThemeLocal = useCallback((next: UserTheme) => {
    const safeNext: UserTheme = next === 'dark' ? 'dark' : 'light';
    applyThemeToDocument(safeNext);
    persistThemeLocally(safeNext);
    setThemeState(safeNext);
  }, []);

  const toggleThemeLocal = useCallback((): UserTheme => {
    const next: UserTheme = theme === 'dark' ? 'light' : 'dark';
    setThemeLocal(next);
    return next;
  }, [theme, setThemeLocal]);

  const value = useMemo<ThemeContextValue>(
    () => ({
      theme,
      isDark: theme === 'dark',
      setThemeLocal,
      toggleThemeLocal,
    }),
    [theme, setThemeLocal, toggleThemeLocal],
  );

  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

export function useTheme(): ThemeContextValue {
  const ctx = useContext(ThemeContext);
  if (!ctx) {
    throw new Error('useTheme must be used within a ThemeProvider');
  }
  return ctx;
}
