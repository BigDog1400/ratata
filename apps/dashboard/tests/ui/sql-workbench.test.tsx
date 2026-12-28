// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  appendSqlHistory,
  clearSqlHistory,
  deleteSqlSavedQuery,
  loadSqlHistory,
  loadSqlSavedQueries,
  saveSqlQuery,
} from '../../src/features/sql/sql-history'
import { SqlEditor } from '../../src/features/sql/sql-editor'
import {
  clickElement,
  createMockApiClient,
  findButtonByText,
  mountDashboard,
  setInputValue,
  waitFor,
} from './test-utils'
import type { MountedDashboard } from './test-utils'

describe('SQL workbench editor, history & saved queries', () => {
  let mounted: MountedDashboard | null = null

  beforeEach(() => {
    globalThis.localStorage.clear()
  })

  afterEach(async () => {
    if (mounted !== null) {
      await mounted.unmount()
      mounted = null
    }
    vi.restoreAllMocks()
  })

  it('persists per-project SQL history (deduped) and saved queries with favorites event', () => {
    const events: string[] = []
    const onFav = () => events.push('updated')
    globalThis.addEventListener('ratata:favorites-updated', onFav)

    try {
      appendSqlHistory(1, { sql: 'SELECT 1', rowCount: 1, elapsedMs: 2 })
      appendSqlHistory(1, { sql: 'SELECT 2', rowCount: 5, elapsedMs: 4 })
      appendSqlHistory(1, { sql: 'SELECT 1', rowCount: 1, elapsedMs: 1 })
      expect(loadSqlHistory(1).map((h) => h.sql)).toEqual(['SELECT 1', 'SELECT 2'])
      expect(loadSqlHistory(2)).toEqual([])

      clearSqlHistory(1)
      expect(loadSqlHistory(1)).toEqual([])

      const saved = saveSqlQuery(1, 'Top Events', 'SELECT event, COUNT(*) FROM events_v GROUP BY 1')
      expect(saved).toHaveLength(1)
      expect(loadSqlSavedQueries(1)[0]?.title).toBe('Top Events')
      expect(loadSqlSavedQueries(2)).toEqual([])
      expect(events).toHaveLength(1)

      deleteSqlSavedQuery(1, saved[0]!.id)
      expect(loadSqlSavedQueries(1)).toEqual([])
      expect(events).toHaveLength(2)
    } finally {
      globalThis.removeEventListener('ratata:favorites-updated', onFav)
    }
  })

  it('runs SQL on Ctrl+Enter and indents with Tab in SqlEditor', async () => {
    const onRun = vi.fn()
    let latestVal = 'SELECT 1'
    const onChange = vi.fn((next: string) => {
      latestVal = next
    })

    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    try {
      await act(async () => {
        root.render(<SqlEditor value={latestVal} onChange={onChange} onRun={onRun} />)
      })

      const textarea = host.querySelector<HTMLTextAreaElement>(
        'textarea[aria-label="SQL query editor"]',
      )!
      expect(textarea).not.toBeNull()

      await act(async () => {
        textarea.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true }),
        )
      })
      expect(onRun).toHaveBeenCalledTimes(1)

      await act(async () => {
        textarea.setSelectionRange(0, 0)
        textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }))
      })
      expect(onChange).toHaveBeenCalledWith('  SELECT 1')
    } finally {
      await act(async () => {
        root.unmount()
      })
      host.remove()
    }
  })

  it('supports Table/Chart/Split toggles and History/Saved inspector tabs in SqlView', async () => {
    const client = createMockApiClient({
      runSqlQuery: vi.fn(async () => ({
        columns: ['event', 'cnt'],
        rows: [
          ['$pageview', 42],
          ['signup', 12],
        ],
        row_count: 2,
        truncated: false,
        elapsed_ms: 9,
      })),
    })

    mounted = await mountDashboard({ client, initialPath: '/sql' })
    await waitFor(() => {
      expect(mounted!.container.textContent).toContain('Read-Only SQL Console')
    })

    await clickElement(findButtonByText(mounted.container, 'Run Query'))
    await waitFor(() => {
      expect(mounted!.container.textContent).toContain('$pageview')
      expect(mounted!.container.textContent).toContain('42')
    })

    // Switch to Chart-only mode
    await clickElement(findButtonByText(mounted.container, 'Chart'))
    await waitFor(() => {
      expect(mounted!.container.textContent).toContain('Pie')
    })

    // Verify History tab recorded executed query
    await clickElement(findButtonByText(mounted.container, 'History (1)'))
    await waitFor(() => {
      expect(mounted!.container.textContent).toContain('SELECT id, ts_ms')
    })

    // Save current query into Saved tab
    await clickElement(findButtonByText(mounted.container, 'Saved (0)'))
    const nameInput = mounted.container.querySelector<HTMLInputElement>('#sql-save-title')!
    await setInputValue(nameInput, 'Recent Feed')
    const saveBtn = Array.from(mounted.container.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'Save',
    )!
    await clickElement(saveBtn)
    await waitFor(() => {
      expect(mounted!.container.textContent).toContain('Recent Feed')
      expect(mounted!.container.textContent).toContain('Saved (1)')
    })
  })
})
