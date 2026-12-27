import { describe, expect, it } from 'vitest'
import { ApiError, createRatataApiClient } from '../src/api/index.js'

interface RecordedFetch {
  readonly url: string
  readonly method: string
  readonly credentials: RequestCredentials | undefined
  readonly headers: Record<string, string>
  readonly body: string | undefined
}

function createHarness(
  handler: (req: RecordedFetch) => Response,
): { readonly calls: RecordedFetch[]; readonly client: ReturnType<typeof createRatataApiClient> } {
  const calls: RecordedFetch[] = []
  const fetchImpl: typeof fetch = async (input, init) => {
    const rec: RecordedFetch = {
      url: String(input),
      method: init?.method ?? 'GET',
      credentials: init?.credentials,
      headers: { ...((init?.headers ?? {}) as Record<string, string>) },
      body: typeof init?.body === 'string' ? init.body : undefined,
    }
    calls.push(rec)
    return handler(rec)
  }
  return {
    calls,
    client: createRatataApiClient({ baseUrl: 'http://127.0.0.1:8080', fetchImpl }),
  }
}

describe('RatataApiClient HTTP integration behaviors', () => {
  it('always sends credentials: include and omits Content-Type on GET/DELETE/empty POSTs', async () => {
    const { calls, client } = createHarness(() => new Response(JSON.stringify({ ok: true }), { status: 200 }))

    await client.getHealthz()
    await client.logout()
    await client.recomputeCohort(1, 5)
    await client.triggerWarehouseSync(1, 3)
    await client.runBackup()
    await client.deleteFlag(1, 'my.flag')

    expect(calls).toHaveLength(6)
    for (const call of calls) {
      expect(call.credentials).toBe('include')
      expect(call.headers['Accept']).toBe('application/json')
      expect(call.headers['Content-Type']).toBeUndefined()
      expect(call.body).toBeUndefined()
    }
    expect(calls[1]!.url).toBe('http://127.0.0.1:8080/api/auth/logout')
    expect(calls[4]!.url).toBe('http://127.0.0.1:8080/api/admin/backups/run')
    expect(calls[5]!.method).toBe('DELETE')
  })

  it('sends Content-Type: application/json and serialized body on JSON POST/PATCH requests including nullable patch clears', async () => {
    const { calls, client } = createHarness(() => new Response(JSON.stringify({ id: 1 }), { status: 200 }))

    await client.patchFlag(2, 'checkout_v2', { name: null, active: true })
    await client.patchExperiment(2, 9, { description: null, goal_property: null, start_at: null, end_at: null })

    expect(calls).toHaveLength(2)
    expect(calls[0]!.method).toBe('PATCH')
    expect(calls[0]!.headers['Content-Type']).toBe('application/json')
    expect(JSON.parse(calls[0]!.body!)).toEqual({ name: null, active: true })
    expect(JSON.parse(calls[1]!.body!)).toEqual({
      description: null,
      goal_property: null,
      start_at: null,
      end_at: null,
    })
  })

  it('fetches 206 binary replay streams with RFC 9110 Range & Content-Range metadata', async () => {
    const payload = new Uint8Array([0x52, 0x54, 0x52, 0x50, 0x01])
    const { calls, client } = createHarness(
      () =>
        new Response(payload, {
          status: 206,
          headers: {
            'Content-Type': 'application/vnd.ratata.rtrp+bin',
            'Content-Range': 'bytes 0-4/500',
          },
        }),
    )

    const result = await client.getReplayStreamDetailed(3, '01941234-5678-7abc-8def-111111111111', {
      window_id: 'win-1',
      range: { start: 0, end: 4 },
    })

    expect(calls[0]!.url).toBe(
      'http://127.0.0.1:8080/api/admin/projects/3/replays/01941234-5678-7abc-8def-111111111111/stream?window_id=win-1',
    )
    expect(calls[0]!.headers['Accept']).toBe('application/vnd.ratata.rtrp+bin')
    expect(calls[0]!.headers['Range']).toBe('bytes=0-4')
    expect(result.status).toBe(206)
    expect(result.contentRange).toBe('bytes 0-4/500')
    expect(result.totalBytes).toBe(500)
    expect(Array.from(result.bytes)).toEqual([0x52, 0x54, 0x52, 0x50, 0x01])
  })

  it('parses 429 Retry-After, 416 Content-Range, and bare empty 404/408 error responses into ApiError', async () => {
    const { client: client429 } = createHarness(
      () =>
        new Response(JSON.stringify({ error: 'too fast', code: 'rate_limited' }), {
          status: 429,
          headers: { 'Retry-After': '45' },
        }),
    )
    await expect(client429.login({ email: 'a@b.c', password: 'secret' })).rejects.toMatchObject({
      name: 'ApiError',
      status: 429,
      code: 'rate_limited',
      message: 'too fast',
      retryAfterSecs: 45,
    })

    const { client: client416 } = createHarness(
      () =>
        new Response(JSON.stringify({ error: 'out of range', code: 'range_not_satisfiable' }), {
          status: 416,
          headers: { 'Content-Range': 'bytes */1024' },
        }),
    )
    await expect(client416.getReplayStream(1, 'sid-1', { range: { start: 2000 } })).rejects.toMatchObject({
      name: 'ApiError',
      status: 416,
      code: 'range_not_satisfiable',
      contentRange: 'bytes */1024',
    })

    const { client: client404 } = createHarness(() => new Response('', { status: 404, statusText: '' }))
    try {
      await client404.getFlag(1, 'missing')
      expect.unreachable('expected ApiError')
    } catch (err) {
      expect(err).toBeInstanceOf(ApiError)
      const apiErr = err as ApiError
      expect(apiErr.status).toBe(404)
      expect(apiErr.code).toBe('not_found')
      expect(apiErr.message).toBe('HTTP 404')
    }
  })

  it('invokes default globalThis.fetch with globalThis receiver (no browser Illegal invocation)', async () => {
    const orig = globalThis.fetch
    try {
      globalThis.fetch = function (this: unknown) {
        if (this !== globalThis) {
          throw new TypeError("Failed to execute 'fetch' on 'Window': Illegal invocation")
        }
        return Promise.resolve(new Response('{"status":"ok"}', { status: 200 }))
      } as typeof fetch
      const res = await createRatataApiClient().getHealthz()
      expect(res).toEqual({ status: 'ok' })
    } finally {
      globalThis.fetch = orig
    }
  })

  it('rejects dot-segment path traversal, wraps malformed 200 JSON as ApiError, and parses HTTP-date Retry-After', async () => {
    const { client } = createHarness(
      () => new Response('<html>bad gateway</html>', { status: 200 }),
    )

    expect(() => client.getReplayEvents(7, '..')).toThrow(RangeError)
    expect(() => client.deleteFlag(7, '.')).toThrow(RangeError)
    expect(() => client.getFlag(7, '')).toThrow(RangeError)

    await expect(client.getHealthz()).rejects.toMatchObject({
      name: 'ApiError',
      status: 200,
      code: 'invalid_json',
    })

    const httpDate = 'Wed, 21 Oct 2026 07:28:00 GMT'
    const targetMs = Date.parse(httpDate)
    const rateLimitedClient = createRatataApiClient({
      baseUrl: 'http://127.0.0.1:8080',
      nowMs: () => targetMs - 15_000,
      fetchImpl: async () =>
        new Response('"slow down"', {
          status: 429,
          headers: { 'Retry-After': httpDate },
        }),
    })
    await expect(rateLimitedClient.listProjects()).rejects.toMatchObject({
      name: 'ApiError',
      status: 429,
      code: 'rate_limited',
      message: 'slow down',
      retryAfterSecs: 15,
      retryAfterDateMs: targetMs,
    })
  })
})
