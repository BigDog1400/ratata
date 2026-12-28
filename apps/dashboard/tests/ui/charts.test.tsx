// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it } from 'vitest'
import {
  AreaLineChart,
  SqlResultChart,
  inferSqlChartConfig,
} from '../../src/components'
import { formatPercent } from '../../src/lib'
import { clickElement, waitFor } from './test-utils'

describe('Chart components & SQL chart inference', () => {
  const roots: { unmount: () => Promise<void>; host: HTMLDivElement }[] = []

  const mount = async (element: React.ReactElement) => {
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    await act(async () => {
      root.render(element)
    })
    const entry = {
      host,
      unmount: async () => {
        await act(async () => {
          root.unmount()
        })
        host.remove()
      },
    }
    roots.push(entry)
    return entry
  }

  afterEach(async () => {
    while (roots.length > 0) {
      const item = roots.pop()!
      await item.unmount()
    }
  })

  it('infers line chart for time-series SQL results and bar chart for categorical results', () => {
    const timeCfg = inferSqlChartConfig(
      ['day', 'signups', 'revenue'],
      [
        ['2026-12-20', 10, 42.5],
        ['2026-12-21', 15, 65.0],
      ],
    )
    expect(timeCfg.kind).toBe('line')
    expect(timeCfg.xIndex).toBe(0)
    expect(timeCfg.yIndices).toEqual([1, 2])

    const catCfg = inferSqlChartConfig(
      ['event', 'cnt'],
      [
        ['$pageview', 120],
        ['signup', 30],
      ],
    )
    expect(catCfg.kind).toBe('bar')
    expect(catCfg.xIndex).toBe(0)
    expect(catCfg.yIndices).toEqual([1])
  })

  it('renders AreaLineChart legendSummaryMode="latest" without summing percentages', async () => {
    const { host } = await mount(
      <AreaLineChart
        labels={['D0', 'D1', 'D2', 'D3']}
        series={[
          {
            label: 'Weighted Average',
            values: [100, 62.5, 48.2, 34.1],
          },
        ]}
        legendSummaryMode="latest"
        valueFormatter={(v) => formatPercent(v)}
      />,
    )

    await waitFor(() => {
      expect(host.textContent).toContain('Weighted Average')
      expect(host.textContent).toContain('34.1%')
      expect(host.textContent).not.toContain('244.8%')
    })

    // Legend toggle button flips aria-pressed
    const legendBtn = host.querySelector<HTMLButtonElement>('button[aria-pressed="true"]')
    expect(legendBtn).not.toBeNull()
    await clickElement(legendBtn!)
    expect(legendBtn?.getAttribute('aria-pressed')).toBe('false')
  })

  it('renders wireframe empty state when AreaLineChart has zero points', async () => {
    const { host } = await mount(
      <AreaLineChart
        labels={[]}
        series={[]}
        emptyIllustration="wireframe"
        emptyMessage="No trend data yet"
        emptyDescription="Select an event to plot."
      />,
    )

    expect(host.textContent).toContain('No trend data yet')
    expect(host.textContent).toContain('Select an event to plot.')
    expect(host.querySelector('svg[aria-hidden="true"]')).not.toBeNull()
  })

  it('renders clean empty state in SqlResultChart when no numeric columns exist', async () => {
    const { host } = await mount(
      <SqlResultChart
        columns={['event', 'browser']}
        rows={[
          ['signup', 'Chrome'],
          ['login', 'Safari'],
        ]}
      />,
    )

    expect(host.textContent).toContain('No numeric columns to visualize')
  })

  it('supports switching SqlResultChart types and Y-axis toggles', async () => {
    const { host } = await mount(
      <SqlResultChart
        columns={['event', 'count', 'revenue']}
        rows={[
          ['$pageview', 100, 0],
          ['purchase', 12, 240],
        ]}
      />,
    )

    const pieBtn = Array.from(host.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'Pie',
    )
    expect(pieBtn).toBeDefined()
    await clickElement(pieBtn!)
    expect(pieBtn?.getAttribute('aria-pressed')).toBe('true')

    const revenueToggle = Array.from(host.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'revenue',
    )
    expect(revenueToggle?.getAttribute('aria-pressed')).toBe('true')
    await clickElement(revenueToggle!)
    expect(revenueToggle?.getAttribute('aria-pressed')).toBe('false')
  })
})
