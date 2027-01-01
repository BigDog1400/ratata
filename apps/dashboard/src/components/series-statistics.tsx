import { summarizeSeries } from '../lib'

interface SummarySeries {
  readonly label: string
  readonly values: readonly number[]
  readonly color: string
  readonly hidden: boolean
  readonly additive: boolean
}

export function SeriesStatistics({
  series,
  format,
  onToggle,
}: {
  readonly series: readonly SummarySeries[]
  readonly format: (value: number) => string
  readonly onToggle: (label: string) => void
}) {
  return (
    <div className="@container rt-scrollbar max-h-64 overflow-y-auto border-t border-[var(--border-subtle)] pt-2">
      {series.map((line) => {
        const stats = summarizeSeries(line.values)
        const cells = [
          { name: 'Latest', value: stats.latest },
          { name: 'Average', value: stats.avg },
          { name: 'Peak', value: stats.max },
        ]
        // Only event counts and sums are additive. A user can appear in several periods.
        if (line.additive) cells.push({ name: 'Total', value: stats.total })
        return (
          <div
            key={line.label}
            className="flex min-w-0 flex-col justify-between gap-2 rounded-lg py-1.5 text-xs @min-[480px]:px-1 @min-[560px]:flex-row @min-[560px]:items-center"
          >
            <button
              type="button"
              aria-pressed={!line.hidden}
              title={line.label}
              onClick={() => onToggle(line.label)}
              className={`inline-flex min-w-0 items-center gap-2 rounded text-left font-medium hover:text-[var(--accent-fg)] ${line.hidden ? 'line-through opacity-55' : ''}`}
            >
              <span className="size-2.5 shrink-0 rounded-full" style={{ background: line.color }} />
              <span className="truncate" translate="no">
                {line.label}
              </span>
            </button>
            <dl className="flex shrink-0 items-baseline justify-between gap-2 @min-[480px]:gap-5 @min-[760px]:gap-7">
              {cells.map(({ name, value }) => (
                <div
                  key={name}
                  className="flex min-w-0 flex-col gap-0.5 @min-[760px]:flex-row @min-[760px]:items-baseline @min-[760px]:gap-2"
                >
                  <dt className="text-[var(--text-muted)]">{name}</dt>
                  <dd className="truncate font-semibold tabular-nums" title={format(value)}>
                    {format(value)}
                  </dd>
                </div>
              ))}
            </dl>
          </div>
        )
      })}
    </div>
  )
}
