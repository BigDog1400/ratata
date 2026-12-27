import type { BrowserRuntimeEnv } from './types.js'

export const isBrowserEnvironment = (
  e: BrowserRuntimeEnv = globalThis as unknown as BrowserRuntimeEnv,
): boolean => Boolean(e.window && e.document)
