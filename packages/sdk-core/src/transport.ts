import { isPlainObject, setOwn } from './identity.js'
import { normalizeDelayMs } from './retry.js'
import type {
  Clock,
  FetchHeadersLike,
  FetchInitLike,
  FetchResponseLike,
  FlagsEvaluateRequest,
  FlagsEvaluateResponse,
  GlobalRuntimeEnv,
  IngestBatch,
  SendBatchOptions,
  Transport,
  TransportBatchResult,
  TransportFlagsResult,
} from './types.js'

export interface FetchTransportOptions {
  readonly host: string
  readonly timeoutMs: number
  readonly clock: Clock
  readonly env?: GlobalRuntimeEnv
}

export function normalizeHost(host: string): string {
  return host.replace(/\/+$/, '')
}

function extractHeaders(headers?: FetchHeadersLike): Record<string, string> {
  const out: Record<string, string> = {}
  if (!headers) return out
  if (typeof headers.forEach === 'function') {
    headers.forEach((value, key) => {
      setOwn(out, key.toLowerCase(), value)
    })
  } else {
    const ra = headers.get('retry-after')
    if (ra !== null) out['retry-after'] = ra
  }
  return out
}

function isFlagsResponse(v: unknown): v is FlagsEvaluateResponse {
  return (
    isPlainObject(v) &&
    isPlainObject(v['flags']) &&
    isPlainObject(v['payloads']) &&
    typeof v['errors_while_computing_flags'] === 'boolean' &&
    typeof v['request_id'] === 'string'
  )
}

export function createFetchTransport(options: FetchTransportOptions): Transport {
  return createFetchCore(options.host, options.timeoutMs, options.clock, options.env)
}

export function createFetchCore(
  host: string,
  rawTimeoutMs: number,
  clock: Clock,
  env: GlobalRuntimeEnv = globalThis as GlobalRuntimeEnv,
): Transport {
  const [rawBase, rawQ = ''] = host.split('#')[0]!.split(/\?(.*)/s)
  const baseUrl = normalizeHost(rawBase!)
  const query = rawQ ? `?${rawQ}` : ''
  const timeoutMs = normalizeDelayMs(rawTimeoutMs, 0)

  async function postJson(
    path: string,
    apiKey: string,
    payload: unknown,
    keepalive?: boolean,
  ): Promise<{
    ok: boolean
    status?: number
    headers?: Record<string, string>
    body?: unknown
    error?: unknown
  }> {
    const fetchFn = env.fetch
    if (!fetchFn) return { ok: false, error: new Error('fetch unavailable') }

    const controller = env.AbortController ? new env.AbortController() : undefined
    let timer: unknown
    const init: {
      method: string
      headers: Record<string, string>
      body: string
      signal?: FetchInitLike['signal']
      keepalive?: boolean
    } = {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Ratata-Api-Key': apiKey },
      body: JSON.stringify(payload),
    }
    if (controller) init.signal = controller.signal
    if (keepalive !== undefined) init.keepalive = keepalive

    try {
      const req = fetchFn.call(env, `${baseUrl}${path}${query}`, init)
      const response: FetchResponseLike =
        timeoutMs > 0
          ? await Promise.race([
              req,
              new Promise<never>((_, reject) => {
                timer = clock.setTimeout(() => {
                  timer = undefined
                  controller?.abort()
                  reject(new Error('timeout'))
                }, timeoutMs)
              }),
            ])
          : await req
      const out: {
        ok: boolean
        status: number
        headers?: Record<string, string>
        body?: unknown
        error?: unknown
      } = {
        ok: response.ok,
        status: response.status,
        headers: extractHeaders(response.headers),
      }
      if (response.ok && response.status !== 204) {
        try {
          out.body = await response.json()
        } catch (error) {
          out.ok = false
          out.error = error
        }
      }
      return out
    } catch (error) {
      return { ok: false, error }
    } finally {
      if (timer !== undefined) clock.clearTimeout(timer)
    }
  }

  return {
    async sendBatch(
      batch: IngestBatch,
      sendOptions?: SendBatchOptions,
    ): Promise<TransportBatchResult> {
      const out = await postJson('/api/v1/batch', batch.api_key, batch, sendOptions?.keepalive)
      if (!out.ok || !isPlainObject(out.body)) delete out.body
      return out as TransportBatchResult
    },

    async evaluateFlags(request: FlagsEvaluateRequest): Promise<TransportFlagsResult> {
      const out = await postJson('/api/v1/flags/evaluate', request.api_key, request)
      delete out.headers
      if (!out.ok || !isFlagsResponse(out.body)) {
        out.ok = false
        delete out.body
      }
      return out as TransportFlagsResult
    },
  }
}
