import { createContext, useContext, useMemo } from 'react'
import type { ReactNode } from 'react'
import { createRatataApiClient } from '../api'
import type { RatataApiClient } from '../api'

const ApiClientContext = createContext<RatataApiClient | null>(null)

export interface ApiClientProviderProps {
  readonly client?: RatataApiClient
  readonly children: ReactNode
}

export function ApiClientProvider({ client, children }: ApiClientProviderProps) {
  const resolvedClient = useMemo(() => client ?? createRatataApiClient(), [client])
  return <ApiClientContext.Provider value={resolvedClient}>{children}</ApiClientContext.Provider>
}

export function useApiClient(): RatataApiClient {
  const ctx = useContext(ApiClientContext)
  if (ctx === null) {
    throw new Error('useApiClient must be used inside <ApiClientProvider>')
  }
  return ctx
}
