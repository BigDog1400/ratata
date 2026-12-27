import { useState } from 'react'
import type { ReactNode } from 'react'
import { Link, useRouterState } from '@tanstack/react-router'
import { useAuth, useProject, useTheme } from '../state'
import { ProjectCreateModal } from './project-create-modal'
import { Badge, Button, EmptyState, ErrorBanner, LoadingState } from './ui-primitives'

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

function NavSvg({ d }: { readonly d: string }) {
  return (
    <svg
      viewBox="0 0 20 20"
      className="h-4 w-4 shrink-0"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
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
        label: 'Overview',
        icon: <NavSvg d="M3 10.5L9.5 4l3 3.5L17 3.5M3 16.5h14" />,
        matches: (p) => p === '/' || p === '/overview',
      },
      {
        to: '/acquisition',
        label: 'Acquisition',
        icon: <NavSvg d="M4 15V9m4 6V6m4 9v-4m4 4V4" />,
        matches: (p) => p.startsWith('/acquisition'),
      },
      {
        to: '/funnels',
        label: 'Funnels',
        icon: <NavSvg d="M3 4h14l-5 6v5l-4 1.5V10L3 4z" />,
        matches: (p) => p.startsWith('/funnels'),
      },
      {
        to: '/retention',
        label: 'Retention & Cohorts',
        icon: <NavSvg d="M3 4h14v12H3V4zm0 4h14M3 12h14M8 4v12M13 4v12" />,
        matches: (p) => p.startsWith('/retention'),
      },
    ],
  },
  {
    heading: 'Experimentation',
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
    heading: 'Inspect & Query',
    items: [
      {
        to: '/explorer',
        label: 'Explorer',
        icon: <NavSvg d="M9 15a6 6 0 1 0 0-12 6 6 0 0 0 0 12zm8 2-4-4" />,
        matches: (p) => p.startsWith('/explorer'),
      },
      {
        to: '/replays',
        label: 'Session Replays',
        icon: <NavSvg d="M4 5h12v10H4V5zm4.5 2.8 4 2.2-4 2.2V7.8z" />,
        matches: (p) => p.startsWith('/replays'),
      },
      {
        to: '/sql',
        label: 'SQL & Warehouse',
        icon: <NavSvg d="M4 6c0-1.4 2.7-2.5 6-2.5s6 1.1 6 2.5-2.7 2.5-6 2.5S4 7.4 4 6zm0 4c0 1.4 2.7 2.5 6 2.5s6-1.1 6-2.5M4 14c0 1.4 2.7 2.5 6 2.5s6-1.1 6-2.5M4 6v8m12-8v8" />,
        matches: (p) => p.startsWith('/sql'),
      },
    ],
  },
  {
    heading: 'Operations',
    items: [
      {
        to: '/health',
        label: 'Server Health',
        icon: <NavSvg d="M3 10h3l2-5 3 10 2-5h4" />,
        matches: (p) => p.startsWith('/health'),
      },
      {
        to: '/settings',
        label: 'Settings & Keys',
        icon: <NavSvg d="M10 12.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5zm6.5-2.5-1.4-.8.2-1.6-1.5-.9-1.2 1-1.5-.6-.5-1.5h-1.8l-.5 1.5-1.5.6-1.2-1-1.5.9.2 1.6-1.4.8 1.4.8-.2 1.6 1.5.9 1.2-1 1.5.6.5 1.5h1.8l.5-1.5 1.5-.6 1.2 1 1.5-.9-.2-1.6 1.4-.8z" />,
        matches: (p) => p.startsWith('/settings'),
      },
    ],
  },
]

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

  const allowZeroProjects = pathname.startsWith('/health') || pathname.startsWith('/settings')

  const sidebarContent = (
    <div className="flex h-full flex-col">
      <div
        className="flex h-14 items-center justify-between px-4"
        style={{ borderBottom: '1px solid var(--border-subtle)' }}
      >
        <Link
          to="/overview"
          onClick={() => setMobileNavOpen(false)}
          className="flex items-center gap-2.5 font-semibold tracking-tight"
          style={{ color: 'var(--text-primary)' }}
        >
          <span
            className="flex h-7 w-7 items-center justify-center rounded-lg text-xs font-bold text-white"
            style={{ backgroundColor: 'var(--accent)' }}
          >
            R
          </span>
          <span className="text-sm font-semibold">Ratata</span>
        </Link>
        <Badge tone="accent">OSS</Badge>
      </div>

      <nav aria-label="Main navigation" className="flex-1 space-y-5 overflow-y-auto px-3 py-4">
        {NAV_GROUPS.map((group) => (
          <div key={group.heading}>
            <div
              className="mb-1.5 px-2.5 text-[11px] font-semibold tracking-wider uppercase"
              style={{ color: 'var(--text-muted)' }}
            >
              {group.heading}
            </div>
            <ul className="space-y-0.5">
              {group.items.map((item) => {
                const active = item.matches(pathname)
                return (
                  <li key={item.to}>
                    <Link
                      to={item.to}
                      onClick={() => setMobileNavOpen(false)}
                      aria-current={active ? 'page' : undefined}
                      className="flex items-center gap-2.5 rounded-lg px-2.5 py-2 text-sm font-medium transition-colors"
                      style={
                        active
                          ? {
                              backgroundColor: 'var(--accent-soft)',
                              color: 'var(--accent-fg)',
                            }
                          : {
                              color: 'var(--text-secondary)',
                            }
                      }
                    >
                      {item.icon}
                      <span className="truncate">{item.label}</span>
                    </Link>
                  </li>
                )
              })}
            </ul>
          </div>
        ))}
      </nav>

      <div
        className="px-4 py-3 text-xs"
        style={{
          borderTop: '1px solid var(--border-subtle)',
          color: 'var(--text-muted)',
        }}
      >
        Single-binary SQLite Analytics
      </div>
    </div>
  )

  const identityLabel =
    auth.me === null
      ? null
      : auth.me.auth_type === 'session'
        ? { primary: auth.me.user.email, badge: auth.me.user.role }
        : { primary: `Key ${auth.me.key_prefix}…`, badge: 'api_key' }

  return (
    <div className="flex min-h-screen" style={{ backgroundColor: 'var(--bg-app)' }}>
      {/* Desktop persistent sidebar */}
      <aside
        className="hidden w-60 shrink-0 lg:block"
        style={{
          backgroundColor: 'var(--bg-surface)',
          borderRight: '1px solid var(--border-subtle)',
        }}
      >
        <div className="sticky top-0 h-screen">{sidebarContent}</div>
      </aside>

      {/* Mobile slide-over drawer */}
      {mobileNavOpen ? (
        <div
          className="fixed inset-0 z-40 flex lg:hidden"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) {
              setMobileNavOpen(false)
            }
          }}
          style={{ backgroundColor: 'rgba(0, 0, 0, 0.55)' }}
        >
          <aside
            className="h-full w-64"
            style={{
              backgroundColor: 'var(--bg-surface)',
              borderRight: '1px solid var(--border-default)',
            }}
          >
            {sidebarContent}
          </aside>
        </div>
      ) : null}

      {/* Main workspace column */}
      <div className="flex min-w-0 flex-1 flex-col">
        <header
          className="sticky top-0 z-30 flex h-14 items-center justify-between gap-3 px-4 sm:px-6"
          style={{
            backgroundColor: 'var(--bg-surface)',
            borderBottom: '1px solid var(--border-subtle)',
          }}
        >
          <div className="flex min-w-0 items-center gap-2.5">
            <Button
              size="sm"
              variant="ghost"
              className="lg:hidden"
              aria-label="Toggle navigation menu"
              onClick={() => setMobileNavOpen((prev) => !prev)}
            >
              ☰
            </Button>

            <div className="flex items-center gap-2">
              <label htmlFor="project-switcher" className="sr-only">
                Active project
              </label>
              <select
                id="project-switcher"
                aria-label="Active project"
                className="rt-input max-w-[200px] py-1.5 text-xs font-medium sm:max-w-[260px]"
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

              <Button
                size="sm"
                variant="secondary"
                onClick={() => setCreateProjectOpen(true)}
              >
                + New Project
              </Button>
            </div>
          </div>

          <div className="flex items-center gap-2.5">
            {identityLabel !== null ? (
              <div className="hidden items-center gap-2 sm:flex">
                <span className="max-w-[180px] truncate text-xs font-medium" style={{ color: 'var(--text-secondary)' }}>
                  {identityLabel.primary}
                </span>
                <Badge tone="neutral">{identityLabel.badge}</Badge>
              </div>
            ) : null}

            <Button
              size="sm"
              variant="ghost"
              aria-label="Toggle color theme"
              onClick={toggleTheme}
              title={`Switch to ${theme === 'dark' ? 'light' : 'dark'} theme`}
            >
              {theme === 'dark' ? '☀' : '☾'}
            </Button>

            <Button size="sm" variant="secondary" onClick={() => void auth.logout()}>
              Logout
            </Button>
          </div>
        </header>

        <main className="mx-auto w-full max-w-[1440px] flex-1 p-4 sm:p-6">
          {project.error !== null && !allowZeroProjects ? (
            <ErrorBanner
              title="Failed to load projects"
              error={project.error}
              onRetry={() => void project.refetchProjects()}
            />
          ) : project.isLoading && !allowZeroProjects ? (
            <LoadingState label="Loading projects…" />
          ) : project.projects.length === 0 && !allowZeroProjects ? (
            <div className="mx-auto max-w-xl py-12">
              <EmptyState
                title="Welcome to Ratata — create your first project"
                description="Projects organize your events, cohorts, feature flags, A/B experiments, and session replays. Create one now to start exploring analytics."
                action={
                  <div className="flex flex-wrap items-center justify-center gap-2.5">
                    <Button variant="primary" onClick={() => setCreateProjectOpen(true)}>
                      + Create First Project
                    </Button>
                    <Link
                      to="/health"
                      className="inline-flex items-center justify-center gap-1.5 rounded-lg px-3.5 py-2 text-sm font-medium transition-opacity hover:opacity-90"
                      style={{
                        backgroundColor: 'var(--bg-elevated)',
                        color: 'var(--text-primary)',
                        border: '1px solid var(--border-default)',
                      }}
                    >
                      View Server Health
                    </Link>
                    <Link
                      to="/settings"
                      className="inline-flex items-center justify-center gap-1.5 rounded-lg px-3.5 py-2 text-sm font-medium transition-opacity hover:opacity-90"
                      style={{
                        backgroundColor: 'transparent',
                        color: 'var(--text-secondary)',
                        border: '1px solid transparent',
                      }}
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
