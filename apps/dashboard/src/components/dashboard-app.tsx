import { useCallback, useMemo, useRef } from 'react'
import { QueryClientProvider } from '@tanstack/react-query'
import type { QueryClient } from '@tanstack/react-query'
import { RouterProvider, createRouter } from '@tanstack/react-router'
import type { RouterHistory } from '@tanstack/react-router'
import type { RatataApiClient } from '../api'
import { routeTree } from '../routeTree.gen'
import {
  ApiClientProvider,
  AuthProvider,
  ProjectProvider,
  ThemeProvider,
  createDashboardQueryClient,
} from '../state'

export function createDashboardRouter(history?: RouterHistory) {
  return createRouter({
    routeTree,
    defaultPreload: 'intent',
    ...(history !== undefined ? { history } : {}),
  })
}

export type DashboardRouter = ReturnType<typeof createDashboardRouter>

declare module '@tanstack/react-router' {
  interface Register {
    router: DashboardRouter
  }
}

export interface DashboardAppProps {
  readonly client?: RatataApiClient
  readonly history?: RouterHistory
  readonly queryClient?: QueryClient
}

export function DashboardApp({ client, history, queryClient }: DashboardAppProps) {
  const unauthorizedRef = useRef<(() => void) | null>(null)

  const handleRegisterUnauthorized = useCallback((handler: () => void) => {
    unauthorizedRef.current = handler
  }, [])

  const resolvedQueryClient = useMemo(
    () => queryClient ?? createDashboardQueryClient(() => unauthorizedRef.current?.()),
    [queryClient],
  )

  const router = useMemo(() => createDashboardRouter(history), [history])

  return (
    <ThemeProvider>
      <ApiClientProvider client={client}>
        <QueryClientProvider client={resolvedQueryClient}>
          <AuthProvider onRegisterUnauthorized={handleRegisterUnauthorized}>
            <ProjectProvider>
              <RouterProvider router={router} />
            </ProjectProvider>
          </AuthProvider>
        </QueryClientProvider>
      </ApiClientProvider>
    </ThemeProvider>
  )
}
