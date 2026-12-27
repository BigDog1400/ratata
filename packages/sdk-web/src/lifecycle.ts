import type { BrowserRuntimeEnv } from './types.js'

export function attachBrowserLifecycle(
  env: BrowserRuntimeEnv,
  onLeave: () => void,
  onUnload: (isFinal: boolean) => void,
  onOnline: (online: boolean) => void,
  capturePageleave?: boolean,
): () => void {
  const { window: w, document: d } = env
  let left = 0
  let off = 0
  const leave = (f: boolean): void => {
    if (capturePageleave !== false && !left) {
      left = 1
      onLeave()
    }
    onUnload(f)
  }
  const onHide = (ev?: unknown): void =>
    leave(!(ev as { persisted?: unknown } | undefined)?.persisted)
  const onShow = (ev?: unknown): void => {
    if ((ev as { persisted?: unknown } | undefined)?.persisted) left = 0
  }
  const onVis = (): void => {
    const v = d!.visibilityState
    if (v === 'hidden') leave(false)
    else if (v === 'visible') left = 0
  }
  const onOn = (): void => onOnline(true)
  const onOff = (): void => onOnline(false)
  const bind = (m: 'addEventListener' | 'removeEventListener'): void => {
    if (w) {
      w[m]('pagehide', onHide)
      w[m]('pageshow', onShow)
      w[m]('online', onOn)
      w[m]('offline', onOff)
    }
    d?.[m]('visibilitychange', onVis)
  }
  bind('addEventListener')
  return () => {
    if (off) return
    off = 1
    bind('removeEventListener')
  }
}
