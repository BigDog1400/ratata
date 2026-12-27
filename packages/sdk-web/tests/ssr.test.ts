// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { createRatataWebClient, isBrowserEnvironment } from '../src/index.js'
import { FakeClock, SeededRng } from './test-helpers.js'

describe('@ratata/web Node SSR zero-DOM safety', () => {
  it('imports, initializes, captures, and rejects startReplay cleanly without window/document globals', async () => {
    expect(typeof (globalThis as Record<string, unknown>)['window']).toBe('undefined')
    expect(typeof (globalThis as Record<string, unknown>)['document']).toBe('undefined')
    expect(isBrowserEnvironment()).toBe(false)

    let replayLoaderInvoked = false
    const client = createRatataWebClient('rat_pk_ssr_1', {
      host: 'https://ingest.ratata.test',
      clock: new FakeClock(1_700_000_000_000),
      rng: new SeededRng(11),
      online: false,
      flushIntervalMs: 0,
      replayLoader: async () => {
        replayLoaderInvoked = true
        throw new Error('must_not_load_in_ssr')
      },
    })
    await client.ready()

    // No auto $pageview in SSR, memory storage tier cleanly active
    expect(client.getStorageTier()).toBe('memory')
    expect(client.peekPendingEvents().length).toBe(0)

    const ev = client.capture('ssr_render', { route: '/pricing' })
    expect(ev?.event).toBe('ssr_render')
    expect(ev?.properties['$lib']).toBe('@ratata/web')
    expect(ev?.properties['$current_url']).toBeUndefined()
    expect(ev?.properties['$referrer']).toBeUndefined()

    // startReplay is a safe no-op returning unavailable/non_browser_environment without loading replay chunk
    await client.startReplay()
    expect(replayLoaderInvoked).toBe(false)
    expect(client.isReplayActive()).toBe(false)
    expect(client.getReplayStatus()).toEqual({
      state: 'unavailable',
      active: false,
      reason: 'non_browser_environment',
    })

    // stopReplay & flushOnUnload do not throw in SSR
    await client.stopReplay()
    expect(() => client.flushOnUnload({ isFinal: true })).not.toThrow()

    await client.shutdown()
  })
})
