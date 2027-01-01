import { MutationCache, QueryCache, QueryClient } from '@tanstack/react-query'
import { ApiError } from '../api'

const NON_RETRYABLE_STATUSES = new Set([400, 401, 403, 404, 409, 422])

export interface DashboardQueryMeta {
  readonly ignoreUnauthorized?: boolean
}

export function shouldRetryDashboardError(failureCount: number, error: unknown): boolean {
  if (failureCount >= 1) {
    return false
  }
  if (error instanceof ApiError && NON_RETRYABLE_STATUSES.has(error.status)) {
    return false
  }
  return true
}

export function createDashboardQueryClient(onUnauthorized?: () => void): QueryClient {
  const triggerUnauthorized = (error: unknown, meta?: Record<string, unknown>): void => {
    if (error instanceof ApiError && error.status === 401) {
      if (meta?.['ignoreUnauthorized'] === true) {
        return
      }
      onUnauthorized?.()
    }
  }

  return new QueryClient({
    queryCache: new QueryCache({
      onError: (error, query) => {
        triggerUnauthorized(error, query.meta)
      },
    }),
    mutationCache: new MutationCache({
      onError: (error, _variables, _context, mutation) => {
        triggerUnauthorized(error, mutation.meta)
      },
    }),
    defaultOptions: {
      queries: {
        staleTime: 10_000,
        retry: shouldRetryDashboardError,
        refetchOnWindowFocus: false,
      },
      mutations: {
        retry: false,
      },
    },
  })
}

export const queryKeys = {
  authStatus: ['auth', 'status'] as const,
  authMe: ['auth', 'me'] as const,
  projects: ['projects'] as const,
  health: ['admin', 'health'] as const,
  backups: (params?: unknown) => ['admin', 'backups', params ?? null] as const,
  apiKeys: (projectId: number, includeRevoked: boolean) =>
    ['project', projectId, 'keys', { includeRevoked }] as const,
  reportLibrary: (projectId: number | null) => ['project', projectId, 'report-library'] as const,
  overview: (projectId: number, params?: unknown) =>
    ['project', projectId, 'overview', params ?? null] as const,
  trends: (projectId: number, payload?: unknown) =>
    ['project', projectId, 'trends', payload ?? null] as const,
  acquisition: (projectId: number, params?: unknown) =>
    ['project', projectId, 'acquisition', params ?? null] as const,
  funnels: (projectId: number, payload?: unknown) =>
    ['project', projectId, 'funnels', payload ?? null] as const,
  retention: (projectId: number, payload?: unknown) =>
    ['project', projectId, 'retention', payload ?? null] as const,
  cohorts: (projectId: number) => ['project', projectId, 'cohorts'] as const,
  experiments: (projectId: number) => ['project', projectId, 'experiments'] as const,
  experimentResults: (projectId: number, experimentId: number, params?: unknown) =>
    ['project', projectId, 'experiments', experimentId, 'results', params ?? null] as const,
  flags: (projectId: number, includeDeleted: boolean) =>
    ['project', projectId, 'flags', { includeDeleted }] as const,
  eventNames: (projectId: number) => ['project', projectId, 'eventNames'] as const,
  events: (projectId: number, params?: unknown) =>
    ['project', projectId, 'events', params ?? null] as const,
  persons: (projectId: number, params?: unknown) =>
    ['project', projectId, 'persons', params ?? null] as const,
  personDetail: (projectId: number, personId: number) =>
    ['project', projectId, 'persons', personId] as const,
  groups: (projectId: number, params?: unknown) =>
    ['project', projectId, 'groups', params ?? null] as const,
  replays: (projectId: number, params?: unknown) =>
    ['project', projectId, 'replays', params ?? null] as const,
  replayMeta: (projectId: number, sessionId: string) =>
    ['project', projectId, 'replays', sessionId, 'meta'] as const,
  replayEvents: (projectId: number, sessionId: string) =>
    ['project', projectId, 'replays', sessionId, 'events'] as const,
  sqlSchema: (projectId: number) => ['project', projectId, 'sql', 'schema'] as const,
  warehouseSources: (projectId: number) => ['project', projectId, 'warehouse', 'sources'] as const,
  warehouseRuns: (projectId: number, sourceId: number) =>
    ['project', projectId, 'warehouse', 'sources', sourceId, 'runs'] as const,
  warehouseTables: (projectId: number) => ['project', projectId, 'warehouse', 'tables'] as const,
} as const
