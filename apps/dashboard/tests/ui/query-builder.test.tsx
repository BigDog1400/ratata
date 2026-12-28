// @vitest-environment jsdom
import { act, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, describe, expect, it } from 'vitest'
import {
  EventCombobox,
  PropertyFilterBuilder,
  createPropertyFilterDraft,
  serializeAnalyticsFilters,
} from '../../src/features/analytics/query-builder-controls'
import type { PropertyFilterDraft } from '../../src/features/analytics/query-builder-controls'
import { ApiClientProvider } from '../../src/state'
import { clickElement, createMockApiClient, findButtonByText, setInputValue, waitFor } from './test-utils'

describe('Shared query builder controls', () => {
  const cleanups: (() => Promise<void>)[] = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it('serializes analytics filters and omits value for is_set / is_not_set', () => {
    const drafts: PropertyFilterDraft[] = [
      createPropertyFilterDraft({ key: 'plan', type: 'event', operator: 'exact', value: 'pro' }),
      createPropertyFilterDraft({ key: 'amount', type: 'event', operator: 'gte', value: '50' }),
      createPropertyFilterDraft({ key: 'email', type: 'person', operator: 'is_set', value: 'ignored' }),
      createPropertyFilterDraft({ key: 'phone', type: 'person', operator: 'is_not_set', value: 'ignored' }),
      createPropertyFilterDraft({ key: '10', type: 'cohort', operator: 'cohort', value: '' }),
      createPropertyFilterDraft({ key: '   ', type: 'event', operator: 'exact', value: 'skip' }),
    ]
    expect(serializeAnalyticsFilters(drafts)).toEqual([
      { key: 'plan', type: 'event', operator: 'exact', value: 'pro' },
      { key: 'amount', type: 'event', operator: 'gte', value: 50 },
      { key: 'email', type: 'person', operator: 'is_set' },
      { key: 'phone', type: 'person', operator: 'is_not_set' },
      { key: '10', type: 'cohort', operator: 'cohort', value: 10 },
    ])
  })

  it('supports EventCombobox selection and custom event entry', async () => {
    function Harness() {
      const [val, setVal] = useState('')
      return (
        <div>
          <EventCombobox
            ariaLabel="Pick event"
            value={val}
            onChange={setVal}
            suggestions={['custom_signup', 'invoice_paid']}
          />
          <output data-testid="selected-event">{val}</output>
        </div>
      )
    }

    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    cleanups.push(async () => {
      await act(async () => root.unmount())
      host.remove()
    })

    await act(async () => {
      root.render(<Harness />)
    })

    const input = host.querySelector<HTMLInputElement>('input[aria-label="Pick event"]')!
    await act(async () => {
      input.focus()
    })
    await waitFor(() => {
      expect(host.querySelector('[role="listbox"]')?.textContent).toContain('custom_signup')
    })

    await setInputValue(input, 'brand_new_evt')
    expect(host.querySelector('[data-testid="selected-event"]')?.textContent).toBe('brand_new_evt')

    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
    })
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    })
    expect(host.querySelector('[role="listbox"]')).toBeNull()
  })

  it('hides value input for is_set and loads live cohorts in PropertyFilterBuilder', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const client = createMockApiClient()

    function Harness() {
      const [filters, setFilters] = useState<readonly PropertyFilterDraft[]>([])
      return (
        <PropertyFilterBuilder
          projectId={1}
          filters={filters}
          onChange={setFilters}
        />
      )
    }

    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    cleanups.push(async () => {
      await act(async () => root.unmount())
      host.remove()
      queryClient.clear()
    })

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <ApiClientProvider client={client}>
            <Harness />
          </ApiClientProvider>
        </QueryClientProvider>,
      )
    })

    await clickElement(findButtonByText(host, '+ Filter'))
    const opSelect = host.querySelector<HTMLSelectElement>('select[aria-label="Filter 1 operator"]')!
    expect(host.querySelector('input[aria-label="Filter 1 value"]')).not.toBeNull()

    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!
      setter.call(opSelect, 'is_set')
      opSelect.dispatchEvent(new Event('change', { bubbles: true }))
    })
    expect(host.querySelector('input[aria-label="Filter 1 value"]')).toBeNull()

    const scopeSelect = host.querySelector<HTMLSelectElement>('select[aria-label="Filter 1 scope"]')!
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!
      setter.call(scopeSelect, 'cohort')
      scopeSelect.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await waitFor(() => {
      const cohortSelect = host.querySelector<HTMLSelectElement>('select[aria-label="Filter 1 cohort"]')
      expect(cohortSelect?.textContent).toContain('Power Users')
    })
  })
})
