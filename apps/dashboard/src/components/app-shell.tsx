import { useCallback, useEffect, useState } from 'react'
import type { ReactNode } from 'react'
import { Link, useNavigate, useRouterState } from '@tanstack/react-router'
import {
  Activity,
  AppWindow,
  ArrowUpRight,
  House,
  LayoutDashboard,
  ChevronDown,
  CodeXml,
  Database,
  Flag,
  FlaskConical,
  Layers,
  LogOut,
  Menu,
  Moon,
  MousePointerClick,
  PanelLeftClose,
  PanelLeftOpen,
  PlayCircle,
  Plus,
  Settings,
  Sun,
  X,
} from 'lucide-react'
import { BoardDialog, BoardLink } from '../features/boards/board-controls'
import { useLibrary } from '../features/reports/report-library'
import { NewReportButton } from '../features/reports/report-navigation'
import { loadSqlSavedQueries } from '../features/sql/sql-history'
import { useAuth, useProject, useTheme } from '../state'
import { Brand } from './brand'
import { ProjectCreateModal } from './project-create-modal'
import { Button, ErrorBanner, LoadingState } from './ui-primitives'

const SIDEBAR_STORAGE_KEY = 'ratata.dashboard.sidebar-collapsed'

function readSidebarCollapsed(): boolean {
  try {
    return globalThis.localStorage?.getItem(SIDEBAR_STORAGE_KEY) === '1'
  } catch {
    return false
  }
}

const MAIN_LINKS = [
  { to: '/', label: 'Home', icon: House },
  { to: '/boards', label: 'Boards', icon: LayoutDashboard },
] as const

const NAV_GROUPS = [
  {
    heading: 'Explore',
    items: [
      { to: '/acquisition', label: 'Acquisition', icon: ArrowUpRight },
      { to: '/explorer', label: 'Events & Users', icon: MousePointerClick },
      { to: '/replays', label: 'Session Replays', icon: PlayCircle },
      { to: '/sql', label: 'SQL & Warehouse', icon: Database },
    ],
  },
  {
    heading: 'Release',
    items: [
      { to: '/experiments', label: 'Experiments', icon: FlaskConical },
      { to: '/flags', label: 'Feature Flags', icon: Flag },
    ],
  },
] as const

const SYSTEM_LINKS = [
  { to: '/health', label: 'Server Health', icon: Activity },
  { to: '/settings', label: 'Settings', icon: Settings },
] as const

type NavItem =
  | (typeof MAIN_LINKS)[number]
  | (typeof NAV_GROUPS)[number]['items'][number]
  | (typeof SYSTEM_LINKS)[number]

const groupLabel =
  'mb-1.5 px-3 text-[11px] font-semibold tracking-[0.07em] text-[var(--text-muted)] uppercase'
const savedLink = 'rt-nav-item flex min-w-0 items-center gap-3 rounded-lg px-3 py-2 text-[13px]'

function SavedLinks({
  projectId,
  onSelect,
}: {
  readonly projectId: number
  readonly onSelect: () => void
}) {
  const readSaved = useCallback(() => loadSqlSavedQueries(projectId).slice(0, 6), [projectId])
  const [saved, setSaved] = useState(readSaved)
  useEffect(() => {
    const refresh = () => setSaved(readSaved())
    globalThis.addEventListener('ratata:favorites-updated', refresh)
    globalThis.addEventListener('storage', refresh)
    return () => {
      globalThis.removeEventListener('ratata:favorites-updated', refresh)
      globalThis.removeEventListener('storage', refresh)
    }
  }, [readSaved])

  if (!saved.length) return null
  return (
    <div>
      <h2 className={groupLabel}>Saved SQL</h2>
      {saved.map((query) => (
        <Link
          key={query.id}
          to="/sql"
          search={{ tab: 'console', sql: query.sql }}
          onClick={onSelect}
          className={savedLink}
          title={query.title}
        >
          <CodeXml size={16} />
          <span className="truncate">{query.title}</span>
        </Link>
      ))}
    </div>
  )
}

export interface AppShellProps {
  readonly children: ReactNode
}

export function AppShell({ children }: AppShellProps) {
  const auth = useAuth()
  const navigate = useNavigate()
  const [creatingBoard, setCreatingBoard] = useState(false)
  const project = useProject()
  const library = useLibrary(project.activeProjectId)
  const { boards } = library
  const { theme, toggleTheme } = useTheme()
  const pathname = useRouterState({ select: (state) => state.location.pathname })
  const hasSearch = useRouterState({ select: (state) => !!state.location.searchStr })
  const [mobileNavOpen, setMobileNavOpen] = useState(false)
  const [createProjectOpen, setCreateProjectOpen] = useState(false)
  const [collapsed, setCollapsed] = useState(readSidebarCollapsed)
  const allowZeroProjects = pathname === '/health' || pathname === '/settings'
  const fullBleed = pathname === '/sql'
  const closeNav = () => setMobileNavOpen(false)

  useEffect(() => {
    if (!mobileNavOpen) return
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') closeNav()
    }
    globalThis.addEventListener('keydown', escape)
    return () => globalThis.removeEventListener('keydown', escape)
  }, [mobileNavOpen])

  const toggleCollapsed = () => {
    setCollapsed(!collapsed)
    try {
      globalThis.localStorage?.setItem(SIDEBAR_STORAGE_KEY, collapsed ? '0' : '1')
    } catch {
      // Keep the preference for this session when storage is unavailable.
    }
  }

  const renderLinks = (items: readonly NavItem[], compact: boolean) => (
    <ul className="space-y-0.5">
      {items.map(({ to, label, icon: Icon }) => {
        const active = pathname === to || (to === '/replays' && pathname.startsWith('/replays/'))
        return (
          <li key={to}>
            <Link
              to={to}
              activeOptions={{ exact: true, includeSearch: false }}
              onClick={closeNav}
              aria-current={active ? 'page' : undefined}
              aria-label={compact ? label : undefined}
              title={compact ? label : undefined}
              className={`rt-nav-item flex h-[37px] items-center rounded-lg text-[13px] font-medium ${
                compact ? 'justify-center' : 'gap-3 px-3'
              }`}
            >
              <Icon size={17} />
              {!compact && <span className="truncate">{label}</span>}
            </Link>
          </li>
        )
      })}
    </ul>
  )

  const renderSidebar = (compact: boolean, mobile = false) => (
    <div className="flex h-dvh flex-col bg-[var(--bg-surface)]">
      <div
        className={`flex h-[60px] shrink-0 items-center ${compact ? 'justify-center' : 'justify-between pr-3 pl-5'}`}
      >
        <Link to="/" onClick={closeNav} className="inline-flex" title="Ratata home">
          <Brand compact={compact} />
        </Link>
        {mobile ? (
          <button
            className="rt-icon-btn rt-btn-ghost"
            onClick={closeNav}
            aria-label="Close navigation"
          >
            <X size={18} />
          </button>
        ) : (
          !compact && (
            <button
              className="rt-icon-btn rt-btn-ghost"
              onClick={toggleCollapsed}
              title="Collapse sidebar"
              aria-label="Collapse sidebar"
            >
              <PanelLeftClose size={17} />
            </button>
          )
        )}
      </div>
      <nav
        aria-label="Main navigation"
        className="rt-scrollbar min-h-0 flex-1 space-y-6 overflow-y-auto overscroll-contain px-3 pt-5 pb-4"
      >
        <div className="space-y-2">
          {renderLinks(MAIN_LINKS, compact)}
          {!compact && project.activeProjectId !== null && (
            <div className="space-y-0.5 border-l border-[var(--border-subtle)] ml-5 pl-1.5">
              {boards.map((board) => (
                <BoardLink key={board.id} board={board} onClick={closeNav} />
              ))}
              <button
                className="rt-nav-item flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-[13px]"
                type="button"
                onClick={() => {
                  closeNav()
                  setCreatingBoard(true)
                }}
              >
                <Plus size={16} className="mx-0.5" />
                New board
              </button>
            </div>
          )}
        </div>
        {NAV_GROUPS.map((group) => (
          <div key={group.heading}>
            {!compact && <h2 className={groupLabel}>{group.heading}</h2>}
            {renderLinks(group.items, compact)}
          </div>
        ))}
        {!compact && project.activeProjectId !== null && (
          <SavedLinks
            key={project.activeProjectId}
            projectId={project.activeProjectId}
            onSelect={closeNav}
          />
        )}
      </nav>
      <div className="mx-3 shrink-0 border-t border-[var(--border-subtle)] py-3">
        {renderLinks(SYSTEM_LINKS, compact)}
        {mobile && (
          <div className="min-[470px]:hidden">
            <button
              type="button"
              className="rt-nav-item flex h-9 w-full items-center gap-3 rounded-lg px-3 text-[13px] font-medium"
              onClick={() => {
                closeNav()
                setCreateProjectOpen(true)
              }}
            >
              <Plus size={17} />
              New project
            </button>
            <button
              type="button"
              className="rt-nav-item flex h-9 w-full items-center gap-3 rounded-lg px-3 text-[13px] font-medium"
              onClick={() => {
                closeNav()
                void auth.logout()
              }}
            >
              <LogOut size={17} />
              Logout
            </button>
          </div>
        )}
      </div>
    </div>
  )

  const identity =
    auth.me === null
      ? ''
      : auth.me.auth_type === 'session'
        ? auth.me.user.email
        : `Key ${auth.me.key_prefix}…`
  const activeProject = project.projects.find((p) => p.id === project.activeProjectId)
  const themeLabel = `Switch to ${theme === 'dark' ? 'light' : 'dark'} theme`

  return (
    <div className="flex min-h-dvh">
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-50 focus:rounded-md focus:bg-[var(--btn-primary-bg)] focus:px-3 focus:py-2 focus:text-sm focus:text-white"
      >
        Skip to main content
      </a>
      <aside
        className={`hidden shrink-0 border-r border-[var(--border-subtle)] lg:block ${collapsed ? 'w-[66px]' : 'w-[222px] xl:w-[232px]'}`}
      >
        <div className="sticky top-0">{renderSidebar(collapsed)}</div>
      </aside>
      {mobileNavOpen && (
        <div
          className="fixed inset-0 z-50 flex bg-slate-950/35 lg:hidden"
          role="dialog"
          aria-modal="true"
          aria-label="Navigation menu"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) closeNav()
          }}
        >
          <aside className="w-64">{renderSidebar(false, true)}</aside>
        </div>
      )}

      <div className="flex min-w-0 flex-1 flex-col">
        <header className="sticky top-0 z-30 flex h-[60px] shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 sm:px-6 xl:px-8">
          <div className="flex min-w-0 items-center gap-1 sm:gap-2">
            <button
              className="rt-icon-btn rt-btn-ghost lg:!hidden"
              aria-label="Toggle navigation menu"
              onClick={() => setMobileNavOpen(true)}
            >
              <Menu size={19} />
            </button>
            {collapsed && (
              <button
                className="rt-icon-btn rt-btn-ghost max-lg:!hidden"
                onClick={toggleCollapsed}
                title="Expand sidebar"
                aria-label="Expand sidebar"
              >
                <PanelLeftOpen size={17} />
              </button>
            )}
            <div className="relative flex min-w-0 items-center gap-2.5 rounded-lg px-1 py-1.5 hover:bg-[var(--bg-elevated)] has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-[var(--accent)]">
              <Layers size={17} className="text-[var(--text-secondary)] max-[425px]:hidden" />
              <span
                className="max-w-[40vw] truncate text-[13px] font-semibold sm:max-w-[340px]"
                translate="no"
              >
                {activeProject?.name ?? (project.isLoading ? 'Loading…' : 'No project')}
              </span>
              <ChevronDown size={14} className="text-[var(--text-muted)]" />
              <select
                id="project-switcher"
                name="project_switcher"
                autoComplete="off"
                aria-label="Active project"
                className="absolute inset-0 h-full w-full opacity-0"
                value={project.activeProjectId ?? ''}
                disabled={project.isLoading || !project.projects.length}
                onChange={(event) => {
                  const nextId = Number(event.target.value)
                  if (!project.projects.some((item) => item.id === nextId)) return
                  project.setActiveProjectId(nextId)
                  if (pathname.startsWith('/boards/')) void navigate({ to: '/boards' })
                  if (
                    hasSearch &&
                    (pathname === '/overview' ||
                      pathname === '/funnels' ||
                      pathname === '/retention')
                  )
                    void navigate({ to: pathname, search: {} })
                }}
              >
                {!project.projects.length && <option value="">No projects yet</option>}
                {project.projects.map((proj) => (
                  <option key={proj.id} value={proj.id}>
                    {proj.name} (#{proj.id})
                  </option>
                ))}
              </select>
            </div>
            <span className="hidden h-4 w-px bg-[var(--border-default)] sm:block" />
            <button
              className="rt-icon-btn rt-btn-ghost max-[470px]:!hidden"
              onClick={() => setCreateProjectOpen(true)}
              title="New project"
            >
              <Plus size={16} />
              <span className="sr-only">+ New Project</span>
            </button>
          </div>

          <div className="flex shrink-0 items-center gap-1 sm:gap-3">
            <NewReportButton />
            <button
              className="rt-icon-btn rt-btn-ghost"
              aria-label="Toggle color theme"
              title={themeLabel}
              onClick={toggleTheme}
            >
              {theme === 'dark' ? <Sun size={18} /> : <Moon size={17} />}
            </button>
            {identity && (
              <div
                className="hidden items-center gap-2.5 border-l border-[var(--border-subtle)] pl-4 sm:flex"
                title={identity}
              >
                <span
                  className="grid size-8 place-items-center rounded-full bg-[var(--accent-soft)] text-[13px] font-semibold text-[var(--accent-fg)]"
                  aria-hidden="true"
                >
                  {identity.slice(0, 1).toUpperCase()}
                </span>
                <span
                  className="max-w-48 truncate text-[13px] font-medium text-[var(--text-secondary)] max-md:hidden"
                  translate="no"
                >
                  {identity}
                </span>
              </div>
            )}
            <button
              className="rt-icon-btn rt-btn-ghost max-[470px]:!hidden"
              onClick={() => void auth.logout()}
              title="Logout"
            >
              <LogOut size={16} />
              <span className="sr-only">Logout</span>
            </button>
          </div>
        </header>

        <main
          id="main-content"
          className={
            fullBleed
              ? 'flex min-w-0 flex-1 flex-col'
              : 'mx-auto w-full max-w-[1600px] flex-1 p-3 sm:p-6 xl:px-8 xl:py-7'
          }
        >
          {library.importFailed && (
            <ErrorBanner
              title="Could not import browser reports"
              message="Your previous boards and reports are still in this browser. Retry to add them to this project."
              onRetry={library.retry}
            />
          )}
          {project.error !== null && !allowZeroProjects ? (
            <ErrorBanner
              title="Failed to load projects"
              error={project.error}
              onRetry={() => void project.refetchProjects()}
            />
          ) : project.isLoading && !allowZeroProjects ? (
            <LoadingState label="Loading projects…" />
          ) : !project.projects.length && !allowZeroProjects ? (
            <section className="rt-surface mx-auto mt-[12vh] flex w-[calc(100%-2rem)] max-w-md flex-col items-center p-8 text-center">
              <span className="mb-5 grid size-12 place-items-center rounded-xl bg-[var(--accent-soft)] text-[var(--accent-fg)]">
                <AppWindow size={24} />
              </span>
              <h1 className="text-xl font-semibold tracking-tight">Welcome to Ratata</h1>
              <p className="mt-2 mb-5 text-sm leading-6 text-[var(--text-secondary)]">
                To start tracking events and exploring your data, create your first project.
              </p>
              <Button variant="primary" onClick={() => setCreateProjectOpen(true)}>
                + Create First Project
              </Button>
            </section>
          ) : (
            children
          )}
        </main>
      </div>
      {creatingBoard && project.activeProjectId !== null && (
        <BoardDialog
          key={project.activeProjectId}
          projectId={project.activeProjectId}
          onClose={() => setCreatingBoard(false)}
        />
      )}
      {createProjectOpen && <ProjectCreateModal open onClose={() => setCreateProjectOpen(false)} />}
    </div>
  )
}
