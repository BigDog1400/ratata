import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react'
import type { ReactNode } from 'react'

export type DashboardTheme = 'dark' | 'light'

const THEME_STORAGE_KEY = 'ratata.dashboard.theme'

function readStoredTheme(fallback: DashboardTheme): DashboardTheme {
  try {
    const raw = globalThis.localStorage?.getItem(THEME_STORAGE_KEY)
    if (raw === 'dark' || raw === 'light') {
      return raw
    }
  } catch {
    // Ignore storage access errors (private browsing / sandboxed iframes).
  }
  return fallback
}

function writeStoredTheme(theme: DashboardTheme): void {
  try {
    globalThis.localStorage?.setItem(THEME_STORAGE_KEY, theme)
  } catch {
    // Ignore storage write errors.
  }
}

export interface ThemeContextValue {
  readonly theme: DashboardTheme
  readonly setTheme: (theme: DashboardTheme) => void
  readonly toggleTheme: () => void
}

const ThemeContext = createContext<ThemeContextValue | null>(null)

export interface ThemeProviderProps {
  readonly defaultTheme?: DashboardTheme
  readonly children: ReactNode
}

export function ThemeProvider({ defaultTheme = 'light', children }: ThemeProviderProps) {
  const [theme, setThemeState] = useState<DashboardTheme>(() => readStoredTheme(defaultTheme))

  const setTheme = useCallback((next: DashboardTheme) => {
    setThemeState(next)
    writeStoredTheme(next)
  }, [])

  const toggleTheme = useCallback(() => {
    setThemeState((prev) => {
      const next: DashboardTheme = prev === 'dark' ? 'light' : 'dark'
      writeStoredTheme(next)
      return next
    })
  }, [])

  useEffect(() => {
    if (typeof document !== 'undefined') {
      document.documentElement.dataset.theme = theme
      document.documentElement.style.colorScheme = theme
      const meta = document.querySelector('meta[name="theme-color"]')
      if (meta !== null) {
        meta.setAttribute('content', theme === 'dark' ? '#11131e' : '#f6f7fb')
      }
    }
  }, [theme])

  const value = useMemo<ThemeContextValue>(
    () => ({ theme, setTheme, toggleTheme }),
    [theme, setTheme, toggleTheme],
  )

  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>
}

export function useTheme(): ThemeContextValue {
  const ctx = useContext(ThemeContext)
  if (ctx === null) {
    throw new Error('useTheme must be used inside <ThemeProvider>')
  }
  return ctx
}
