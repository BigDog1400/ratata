import { useCallback, useEffect, useState } from 'react'
import type { ReactNode } from 'react'
import { Link, useRouterState } from '@tanstack/react-router'
import { useAuth, useProject, useTheme } from '../state'
import { ProjectCreateModal } from './project-create-modal'
import { Button, EmptyState, ErrorBanner, LoadingState } from './ui-primitives'

type NavPath =
  | '/overview'
  | '/acquisition'
  | '/funnels'
  | '/retention'
  | '/experiments'
  | '/flags'
  | '/explorer'
  | '/replays'
  | '/sql'
  | '/health'
  | '/settings'

interface NavItem {
  readonly to: NavPath
  readonly label: string
  readonly icon: ReactNode
  readonly matches: (pathname: string) => boolean
}

interface NavGroup {
  readonly heading: string
  readonly items: readonly NavItem[]
}

interface SavedFavorite {
  readonly id: string
  readonly label: string
  readonly to: '/overview' | '/sql'
  readonly sql?: string
}

const SIDEBAR_STORAGE_KEY = 'ratata.dashboard.sidebar-collapsed'

function readSidebarCollapsed(): boolean {
  try {
    return globalThis.localStorage?.getItem(SIDEBAR_STORAGE_KEY) === '1'
  } catch {
    return false
  }
}

function readProjectFavorites(projectId: number | null): readonly SavedFavorite[] {
  if (projectId === null) {
    return []
  }
  const items: SavedFavorite[] = []
  try {
    const rawTrends = globalThis.localStorage?.getItem(`ratata:saved-trends:${projectId}`)
    if (rawTrends) {
      const parsed: unknown = JSON.parse(rawTrends)
      if (Array.isArray(parsed)) {
        for (const entry of parsed.slice(0, 6)) {
          if (entry && typeof entry === 'object' && 'id' in entry && 'name' in entry) {
            const id = String((entry as { id: unknown }).id)
            const name = String((entry as { name: unknown }).name)
            if (name.trim().length > 0) {
              items.push({ id: `trend-${id}`, label: name, to: '/overview' })
            }
          }
        }
      }
    }
  } catch {
    // Ignore storage read errors.
  }
  try {
    const rawSql = globalThis.localStorage?.getItem(`ratata:sql-saved:${projectId}`)
    if (rawSql) {
      const parsed: unknown = JSON.parse(rawSql)
      if (Array.isArray(parsed)) {
        for (const entry of parsed.slice(0, 6)) {
          if (
            entry &&
            typeof entry === 'object' &&
            'id' in entry &&
            'name' in entry &&
            'sql' in entry
          ) {
            const id = String((entry as { id: unknown }).id)
            const name = String((entry as { name: unknown }).name)
            const sql = String((entry as { sql: unknown }).sql)
            if (name.trim().length > 0) {
              items.push({ id: `sql-${id}`, label: name, to: '/sql', sql })
            }
          }
        }
      }
    }
  } catch {
    // Ignore storage read errors.
  }
  return items
}

function NavSvg({ d }: { readonly d: string }) {
  return (
    <svg
      viewBox="0 0 20 20"
      className="h-4 w-4 shrink-0"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={d} />
    </svg>
  )
}

const NAV_GROUPS: readonly NavGroup[] = [
  {
    heading: 'Analytics',
    items: [
      {
        to: '/overview',
        label: 'Insights',
        icon: <NavSvg d="M3 14.5 7.5 9l3.5 3.5L17 5.5M3 17h14" />,
        matches: (p) => p === '/' || p === '/overview',
      },
      {
        to: '/funnels',
        label: 'Funnels',
        icon: <NavSvg d="M3 4h14l-5 5.8v5.2l-4 1.5V9.8L3 4z" />,
        matches: (p) => p.startsWith('/funnels'),
      },
      {
        to: '/retention',
        label: 'Retention',
        icon: <NavSvg d="M3 4h14v12H3V4zm0 4h14M3 12h14M8 4v12M13 4v12" />,
        matches: (p) => p.startsWith('/retention'),
      },
      {
        to: '/acquisition',
        label: 'Acquisition',
        icon: <NavSvg d="M4 16v-5m4 5V8m4 8v-3m4 3V4" />,
        matches: (p) => p.startsWith('/acquisition'),
      },
    ],
  },
  {
    heading: 'Query & Data',
    items: [
      {
        to: '/sql',
        label: 'SQL & Warehouse',
        icon: <NavSvg d="M4 6c0-1.4 2.7-2.5 6-2.5s6 1.1 6 2.5-2.7 2.5-6 2.5S4 7.4 4 6zm0 4c0 1.4 2.7 2.5 6 2.5s6-1.1 6-2.5M4 14c0 1.4 2.7 2.5 6 2.5s6-1.1 6-2.5M4 6v8m12-8v8" />,
        matches: (p) => p.startsWith('/sql'),
      },
      {
        to: '/explorer',
        label: 'Events & Users',
        icon: <NavSvg d="M9 14.5a5.5 5.5 0 1 0 0-11 5.5 5.5 0 0 0 0 11zm7.5 2-3.6-3.6" />,
        matches: (p) => p.startsWith('/explorer'),
      },
      {
        to: '/replays',
        label: 'Session Replays',
        icon: <NavSvg d="M3.5 5h13v10h-13V5zm5 2.7 4 2.3-4 2.3V7.7z" />,
        matches: (p) => p.startsWith('/replays'),
      },
    ],
  },
  {
    heading: 'Delivery',
    items: [
      {
        to: '/experiments',
        label: 'Experiments',
        icon: <NavSvg d="M7.5 3h5M8.5 3v4.5L4.5 15a1.5 1.5 0 0 0 1.3 2.2h8.4a1.5 1.5 0 0 0 1.3-2.2l-4-7.5V3" />,
        matches: (p) => p.startsWith('/experiments'),
      },
      {
        to: '/flags',
        label: 'Feature Flags',
        icon: <NavSvg d="M4 3v14M4 4h10l-2 3.5L14 11H4" />,
        matches: (p) => p.startsWith('/flags'),
      },
    ],
  },
  {
    heading: 'System',
    items: [
      {
        to: '/health',
        label: 'Server Health',
        icon: <NavSvg d="M3 10h3l2-5 3 10 2-5h4" />,
        matches: (p) => p.startsWith('/health'),
      },
      {
        to: '/settings',
        label: 'Settings',
        icon: <NavSvg d="M10 12.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5zm6.5-2.5-1.4-.8.2-1.6-1.5-.9-1.2 1-1.5-.6-.5-1.5h-1.8l-.5 1.5-1.5.6-1.2-1-1.5.9.2 1.6-1.4.8 1.4.8-.2 1.6 1.5.9 1.2-1 1.5.6.5 1.5h1.8l.5-1.5 1.5-.6 1.2 1 1.5-.9-.2-1.6 1.4-.8z" />,
        matches: (p) => p.startsWith('/settings'),
      },
    ],
  },
]

const SECTION_LABELS: Readonly<Record<NavPath, string>> = {
  '/overview': 'Insights',
  '/acquisition': 'Acquisition',
  '/funnels': 'Funnels',
  '/retention': 'Retention',
  '/experiments': 'Experiments',
  '/flags': 'Feature Flags',
  '/explorer': 'Events & Users',
  '/replays': 'Session Replays',
  '/sql': 'SQL & Warehouse',
  '/health': 'Server Health',
  '/settings': 'Settings',
}

function getSectionLabel(pathname: string): string {
  if (pathname === '/' || pathname.startsWith('/overview')) return SECTION_LABELS['/overview']
  for (const [prefix, label] of Object.entries(SECTION_LABELS)) {
    if (prefix !== '/overview' && pathname.startsWith(prefix)) {
      return label
    }
  }
  return 'Insights'
}

export interface AppShellProps {
  readonly children: ReactNode
}

export function AppShell({ children }: AppShellProps) {
  const auth = useAuth()
  const project = useProject()
  const { theme, toggleTheme } = useTheme()
  const pathname = useRouterState({ select: (state) => state.location.pathname })
  const [mobileNavOpen, setMobileNavOpen] = useState(false)
  const [createProjectOpen, setCreateProjectOpen] = useState(false)
  const [collapsed, setCollapsed] = useState<boolean>(readSidebarCollapsed)
  const [favorites, setFavorites] = useState<readonly SavedFavorite[]>(() =>
    readProjectFavorites(project.activeProjectId),
  )

  const allowZeroProjects = pathname.startsWith('/health') || pathname.startsWith('/settings')
  const isFullBleedWorkspace =
    pathname === '/' ||
    pathname.startsWith('/overview') ||
    pathname.startsWith('/funnels') ||
    pathname.startsWith('/retention') ||
    pathname.startsWith('/sql')

  const refreshFavorites = useCallback(() => {
    setFavorites(readProjectFavorites(project.activeProjectId))
  }, [project.activeProjectId])

  useEffect(() => {
    refreshFavorites()
  }, [refreshFavorites])

  useEffect(() => {
    const onFavUpdate = () => refreshFavorites()
    globalThis.addEventListener('ratata:favorites-updated', onFavUpdate)
    globalThis.addEventListener('storage', onFavUpdate)
    return () => {
      globalThis.removeEventListener('ratata:favorites-updated', onFavUpdate)
      globalThis.removeEventListener('storage', onFavUpdate)
    }
  }, [refreshFavorites])

  useEffect(() => {
    if (!mobileNavOpen) {
      return
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setMobileNavOpen(false)
      }
    }
    globalThis.addEventListener('keydown', onKeyDown)
    return () => globalThis.removeEventListener('keydown', onKeyDown)
  }, [mobileNavOpen])

  const toggleCollapsed = () => {
    setCollapsed((prev) => {
      const next = !prev
      try {
        globalThis.localStorage?.setItem(SIDEBAR_STORAGE_KEY, next ? '1' : '0')
      } catch {
        // Ignore storage write errors.
      }
      return next
    })
  }

  const renderSidebarContent = (isCompact: boolean) => (
    <div className="flex h-full flex-col">
      <div
        className={`flex h-12 shrink-0 items-center ${isCompact ? 'justify-center px-2' : 'justify-between px-3.5'}`}
        style={{ borderBottom: '1px solid var(--border-subtle)' }}
      >
        <Link
          to="/overview"
          onClick={() => setMobileNavOpen(false)}
          className="flex min-w-0 items-center gap-2 font-semibold tracking-tight"
          style={{ color: 'var(--text-primary)' }}
          title="Ratata Home"
        >
          <span
            className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-[11px] font-bold"
            style={{
              backgroundColor: 'var(--btn-primary-bg)',
              color: 'var(--btn-primary-fg)',
            }}
            aria-hidden="true"
          >
            R
          </span>
          {!isCompact ? (
            <span translate="no" className="truncate text-sm font-semibold">
              Ratata
            </span>
          ) : null}
        </Link>
      </div>

      <nav
        aria-label="Main navigation"
        className={`rt-scrollbar flex-1 space-y-5 overflow-y-auto overscroll-contain py-3 ${isCompact ? 'px-2' : 'px-2.5'}`}
      >
        {NAV_GROUPS.map((group) => (
          <div key={group.heading}>
            {!isCompact ? (
              <div
                className="mb-1 px-2 text-[11px] font-medium tracking-wider uppercase"
                style={{ color: 'var(--text-muted)' }}
              >
                {group.heading}
              </div>
            ) : null}
            <ul className="space-y-0.5">
              {group.items.map((item) => {
                const active = item.matches(pathname)
                return (
                  <li key={item.to}>
                    <Link
                      to={item.to}
                      onClick={() => setMobileNavOpen(false)}
                      aria-current={active ? 'page' : undefined}
                      aria-label={isCompact ? item.label : undefined}
                      title={isCompact ? item.label : undefined}
                      className={`rt-nav-item flex items-center rounded-md text-[13px] ${
                        isCompact ? 'justify-center p-2' : 'gap-2.5 px-2.5 py-1.5'
                      }`}
                    >
                      {item.icon}
                      {!isCompact ? <span className="truncate">{item.label}</span> : null}
                    </Link>
                  </li>
                )
              })}
            </ul>
          </div>
        ))}

        {!isCompact && favorites.length > 0 ? (
          <div>
            <div
              className="mb-1 px-2 text-[11px] font-medium tracking-wider uppercase"
              style={{ color: 'var(--text-muted)' }}
            >
              Saved
            </div>
            <ul className="space-y-0.5">
              {favorites.map((fav) => (
                <li key={fav.id}>
                  {fav.to === '/sql' && fav.sql !== undefined ? (
                    <Link
                      to="/sql"
                      search={{ tab: 'console', sql: fav.sql }}
                      onClick={() => setMobileNavOpen(false)}
                      className="rt-nav-item flex items-center gap-2 rounded-md px-2.5 py-1 text-xs"
                    >
                      <span
                        className="h-1.5 w-1.5 shrink-0 rounded-full"
                        style={{ backgroundColor: 'var(--accent)' }}
                        aria-hidden="true"
                      />
                      <span className="truncate">{fav.label}</span>
                    </Link>
                  ) : (
                    <Link
                      to="/overview"
                      onClick={() => setMobileNavOpen(false)}
                      className="rt-nav-item flex items-center gap-2 rounded-md px-2.5 py-1 text-xs"
                    >
                      <span
                        className="h-1.5 w-1.5 shrink-0 rounded-full"
                        style={{ backgroundColor: 'var(--text-muted)' }}
                        aria-hidden="true"
                      />
                      <span className="truncate">{fav.label}</span>
                    </Link>
                  )}
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </nav>

      <div
        className={`flex shrink-0 items-center py-2 ${isCompact ? 'justify-center px-2' : 'justify-end px-2.5'}`}
        style={{ borderTop: '1px solid var(--border-subtle)' }}
      >
        <button
          type="button"
          onClick={toggleCollapsed}
          aria-label={isCompact ? 'Expand sidebar' : 'Collapse sidebar'}
          title={isCompact ? 'Expand sidebar' : 'Collapse sidebar'}
          className="rt-btn-ghost hidden h-7 w-7 items-center justify-center rounded-md lg:inline-flex"
        >
          <svg
            viewBox="0 0 16 16"
            className="h-3.5 w-3.5"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            {isCompact ? <path d="M6 3.5 10.5 8 6 12.5M2.5 3v10" /> : <path d="M10 3.5 5.5 8 10 12.5M13.5 3v10" />}
          </svg>
        </button>
      </div>
    </div>
  )

  const identityEmail =
    auth.me === null
      ? null
      : auth.me.auth_type === 'session'
        ? auth.me.user.email
        : `Key ${auth.me.key_prefix}…`

  const sectionLabel = getSectionLabel(pathname)

  return (
    <div className="flex min-h-screen" style={{ backgroundColor: 'var(--bg-app)' }}>
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-50 focus:rounded-md focus:px-3 focus:py-1.5 focus:text-xs focus:font-medium"
        style={{
          backgroundColor: 'var(--btn-primary-bg)',
          color: 'var(--btn-primary-fg)',
        }}
      >
        Skip to main content
      </a>

      {/* Desktop persistent sidebar */}
      <aside
        className={`hidden shrink-0 transition-[width] duration-150 lg:block ${collapsed ? 'w-14' : 'w-[220px]'}`}
        style={{
          backgroundColor: 'var(--bg-surface)',
          borderRight: '1px solid var(--border-subtle)',
        }}
      >
        <div className="sticky top-0 h-screen">{renderSidebarContent(collapsed)}</div>
      </aside>

      {/* Mobile slide-over drawer */}
      {mobileNavOpen ? (
        <div
          className="fixed inset-0 z-40 flex bg-black/60 lg:hidden"
          role="dialog"
          aria-modal="true"
          aria-label="Navigation menu"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) {
              setMobileNavOpen(false)
            }
          }}
        >
          <aside
            className="h-full w-60 overscroll-contain"
            style={{
              backgroundColor: 'var(--bg-surface)',
              borderRight: '1px solid var(--border-default)',
            }}
          >
            {renderSidebarContent(false)}
          </aside>
        </div>
      ) : null}

      {/* Main workspace column */}
      <div className="flex min-w-0 flex-1 flex-col">
        <header
          className="sticky top-0 z-30 flex h-12 shrink-0 items-center justify-between gap-3 px-3 sm:px-4"
          style={{
            backgroundColor: 'var(--bg-surface)',
            borderBottom: '1px solid var(--border-subtle)',
          }}
        >
          <div className="flex min-w-0 items-center gap-2">
            <Button
              size="sm"
              variant="ghost"
              className="lg:hidden"
              aria-label="Toggle navigation menu"
              onClick={() => setMobileNavOpen((prev) => !prev)}
            >
              <svg
                viewBox="0 0 18 18"
                className="h-4 w-4"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.6"
                strokeLinecap="round"
                aria-hidden="true"
              >
                <path d="M2.5 4.5h13M2.5 9h13M2.5 13.5h13" />
              </svg>
            </Button>

            <label htmlFor="project-switcher" className="sr-only">
              Active project
            </label>
            <select
              id="project-switcher"
              name="project_switcher"
              autoComplete="off"
              aria-label="Active project"
              className="rt-input max-w-[180px] py-1 text-xs font-medium sm:max-w-[220px]"
              value={project.activeProjectId !== null ? String(project.activeProjectId) : ''}
              disabled={project.isLoading || project.projects.length === 0}
              onChange={(event) => {
                const id = Number(event.target.value)
                if (Number.isSafeInteger(id) && id > 0) {
                  project.setActiveProjectId(id)
                }
              }}
            >
              {project.projects.length === 0 ? (
                <option value="">No projects yet</option>
              ) : (
                project.projects.map((proj) => (
                  <option key={proj.id} value={String(proj.id)}>
                    {proj.name} (#{proj.id})
                  </option>
                ))
              )}
            </select>

            <span
              className="hidden text-xs sm:inline"
              style={{ color: 'var(--text-muted)' }}
              aria-hidden="true"
            >
              /
            </span>
            <span
              className="hidden truncate text-xs font-medium sm:inline"
              style={{ color: 'var(--text-secondary)' }}
            >
              {sectionLabel}
            </span>

            <Button
              size="sm"
              variant="ghost"
              className="ml-1 whitespace-nowrap"
              onClick={() => setCreateProjectOpen(true)}
            >
              + New Project
            </Button>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            {identityEmail !== null ? (
              <span
                className="hidden max-w-[180px] truncate text-xs md:inline"
                style={{ color: 'var(--text-muted)' }}
                translate="no"
              >
                {identityEmail}
              </span>
            ) : null}

            <Button
              size="sm"
              variant="ghost"
              aria-label="Toggle color theme"
              onClick={toggleTheme}
              title={`Switch to ${theme === 'dark' ? 'light' : 'dark'} theme`}
            >
              <svg
                viewBox="0 0 18 18"
                className="h-4 w-4"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                {theme === 'dark' ? (
                  <path d="M9 2.5v1.3M9 14.2v1.3M4.4 4.4l.9.9M12.7 12.7l.9.9M2.5 9h1.3M14.2 9h1.3M4.4 13.6l.9-.9M12.7 5.3l.9-.9M12 9a3 3 0 1 1-6 0 3 3 0 0 1 6 0z" />
                ) : (
                  <path d="M14.2 10.6A5.6 5.6 0 0 1 7.4 3.8a5.6 5.6 0 1 0 6.8 6.8z" />
                )}
              </svg>
            </Button>

            <Button size="sm" variant="secondary" onClick={() => void auth.logout()}>
              Logout
            </Button>
          </div>
        </header>

        <main
          id="main-content"
          className={
            isFullBleedWorkspace &&
            project.error === null &&
            !(project.isLoading && !allowZeroProjects) &&
            !(project.projects.length === 0 && !allowZeroProjects)
              ? 'flex min-w-0 flex-1 flex-col'
              : 'mx-auto w-full max-w-[1440px] flex-1 p-4 sm:p-6'
          }
        >
          {project.error !== null && !allowZeroProjects ? (
            <div className="p-4 sm:p-6">
              <ErrorBanner
                title="Failed to load projects"
                error={project.error}
                onRetry={() => void project.refetchProjects()}
              />
            </div>
          ) : project.isLoading && !allowZeroProjects ? (
            <div className="p-4 sm:p-6">
              <LoadingState label="Loading projects…" />
            </div>
          ) : project.projects.length === 0 && !allowZeroProjects ? (
            <div className="mx-auto max-w-xl px-4 py-12">
              <EmptyState
                title="Create Your First Project"
                description="To start exploring analytics, create your first project to isolate your events, cohorts, feature flags, A/B experiments, SQL tables, and session replays."
                action={
                  <div className="flex flex-wrap items-center justify-center gap-2">
                    <Button variant="primary" onClick={() => setCreateProjectOpen(true)}>
                      + Create First Project
                    </Button>
                    <Link
                      to="/health"
                      className="rt-btn-secondary inline-flex items-center justify-center rounded-md px-3 py-1.5 text-xs font-medium"
                    >
                      Server Health
                    </Link>
                    <Link
                      to="/settings"
                      className="rt-btn-ghost inline-flex items-center justify-center rounded-md px-3 py-1.5 text-xs font-medium"
                    >
                      Settings
                    </Link>
                  </div>
                }
              />
            </div>
          ) : (
            children
          )}
        </main>
      </div>

      {createProjectOpen ? (
        <ProjectCreateModal
          open={createProjectOpen}
          onClose={() => setCreateProjectOpen(false)}
        />
      ) : null}
    </div>
  )
}
