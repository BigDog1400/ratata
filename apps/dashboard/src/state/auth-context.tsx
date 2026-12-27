import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react'
import type { ReactNode } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { ApiError } from '../api'
import type { AuthMeResponse, LoginRequest, SetupRequest } from '../api'
import { useApiClient } from './api-context'
import { queryKeys } from './query-client'

export type AuthStatus =
  | 'loading'
  | 'setup_required'
  | 'unauthenticated'
  | 'authenticated'
  | 'error'

export interface AuthContextValue {
  readonly status: AuthStatus
  readonly me: AuthMeResponse | null
  readonly error: Error | null
  readonly setupAdmin: (input: SetupRequest) => Promise<void>
  readonly login: (input: LoginRequest) => Promise<void>
  readonly logout: () => Promise<void>
  readonly handleUnauthorized: () => void
  readonly retryAuth: () => void
}

const AuthContext = createContext<AuthContextValue | null>(null)

export interface AuthProviderProps {
  readonly onRegisterUnauthorized?: (handler: () => void) => void
  readonly children: ReactNode
}

export function AuthProvider({ onRegisterUnauthorized, children }: AuthProviderProps) {
  const api = useApiClient()
  const queryClient = useQueryClient()
  const [forcedUnauthenticated, setForcedUnauthenticated] = useState(false)

  const statusQuery = useQuery({
    queryKey: queryKeys.authStatus,
    queryFn: ({ signal }) => api.getAuthStatus({ signal }),
    enabled: !forcedUnauthenticated,
    staleTime: 60_000,
    retry: false,
  })

  const setupRequired = statusQuery.data?.setup_required === true

  const meQuery = useQuery({
    queryKey: queryKeys.authMe,
    queryFn: ({ signal }) => api.getMe({ signal }),
    enabled: !forcedUnauthenticated && statusQuery.isSuccess && !setupRequired,
    staleTime: 30_000,
    retry: false,
    meta: { ignoreUnauthorized: true },
  })

  const handleUnauthorized = useCallback(() => {
    setForcedUnauthenticated(true)
    queryClient.removeQueries({
      predicate: (query) => query.queryKey[0] !== 'auth',
    })
    queryClient.removeQueries({ queryKey: queryKeys.authMe })
  }, [queryClient])

  useEffect(() => {
    onRegisterUnauthorized?.(handleUnauthorized)
  }, [onRegisterUnauthorized, handleUnauthorized])

  const setupAdmin = useCallback(
    async (input: SetupRequest) => {
      const envelope = await api.setupAdmin(input)
      setForcedUnauthenticated(false)
      queryClient.setQueryData(queryKeys.authStatus, { setup_required: false })
      const sessionMe: AuthMeResponse = {
        auth_type: 'session',
        authenticated: true,
        user: envelope.user,
      }
      queryClient.setQueryData(queryKeys.authMe, sessionMe)
      await queryClient.invalidateQueries({ queryKey: queryKeys.projects })
    },
    [api, queryClient],
  )

  const login = useCallback(
    async (input: LoginRequest) => {
      const envelope = await api.login(input)
      setForcedUnauthenticated(false)
      queryClient.setQueryData(queryKeys.authStatus, { setup_required: false })
      const sessionMe: AuthMeResponse = {
        auth_type: 'session',
        authenticated: true,
        user: envelope.user,
      }
      queryClient.setQueryData(queryKeys.authMe, sessionMe)
      await queryClient.invalidateQueries({ queryKey: queryKeys.projects })
    },
    [api, queryClient],
  )

  const logout = useCallback(async () => {
    try {
      await api.logout()
    } catch {
      // Even if session already expired, clear local auth state and cache.
    } finally {
      setForcedUnauthenticated(true)
      queryClient.clear()
    }
  }, [api, queryClient])

  const retryAuth = useCallback(() => {
    setForcedUnauthenticated(false)
    void (async () => {
      const statusResult = await statusQuery.refetch()
      if (!statusResult.isError && statusResult.data !== undefined && statusResult.data.setup_required !== true) {
        await meQuery.refetch()
      }
    })()
  }, [statusQuery, meQuery])

  let status: AuthStatus = 'loading'
  let error: Error | null = null
  let me: AuthMeResponse | null = null

  if (forcedUnauthenticated) {
    status = 'unauthenticated'
  } else if (statusQuery.isPending) {
    status = 'loading'
  } else if (statusQuery.isError) {
    status = 'error'
    error = statusQuery.error instanceof Error ? statusQuery.error : new Error(String(statusQuery.error))
  } else if (setupRequired) {
    status = 'setup_required'
  } else if (meQuery.isPending) {
    status = 'loading'
  } else if (meQuery.isError) {
    if (meQuery.error instanceof ApiError && meQuery.error.status === 401) {
      status = 'unauthenticated'
    } else {
      status = 'error'
      error = meQuery.error instanceof Error ? meQuery.error : new Error(String(meQuery.error))
    }
  } else if (meQuery.data !== undefined && meQuery.data.authenticated) {
    status = 'authenticated'
    me = meQuery.data
  } else {
    status = 'unauthenticated'
  }

  const value = useMemo<AuthContextValue>(
    () => ({
      status,
      me,
      error,
      setupAdmin,
      login,
      logout,
      handleUnauthorized,
      retryAuth,
    }),
    [status, me, error, setupAdmin, login, logout, handleUnauthorized, retryAuth],
  )

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext)
  if (ctx === null) {
    throw new Error('useAuth must be used inside <AuthProvider>')
  }
  return ctx
}
