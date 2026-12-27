import { Link, Outlet, createRootRoute } from '@tanstack/react-router'
import { AppShell, AuthGate, EmptyState } from '../components'

function RootLayout() {
  return (
    <AuthGate>
      <AppShell>
        <Outlet />
      </AppShell>
    </AuthGate>
  )
}

function NotFoundView() {
  return (
    <div className="mx-auto max-w-lg py-16">
      <EmptyState
        title="Page not found"
        description="The dashboard route you requested does not exist."
        action={
          <Link
            to="/overview"
            className="inline-flex items-center justify-center gap-1.5 rounded-lg px-3.5 py-2 text-sm font-medium transition-opacity hover:opacity-90"
            style={{
              backgroundColor: 'var(--accent)',
              color: '#ffffff',
              border: '1px solid transparent',
            }}
          >
            Back to Overview
          </Link>
        }
      />
    </div>
  )
}

export const Route = createRootRoute({
  component: RootLayout,
  notFoundComponent: NotFoundView,
})
