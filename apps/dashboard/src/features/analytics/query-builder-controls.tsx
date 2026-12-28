import { useId, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent, ReactNode } from 'react'
import { Link } from '@tanstack/react-router'
import { useQuery } from '@tanstack/react-query'
import type {
  AnalyticsFilterScope,
  AnalyticsPropertyFilter,
  PropertyOperator,
} from '../../api'
import { queryKeys, useApiClient } from '../../state'

export const STANDARD_EVENTS: readonly string[] = [
  '$pageview',
  '$pageleave',
  '$screen',
  '$identify',
  '$autocapture',
  '$feature_flag_called',
  'signup',
  'login',
  'checkout_started',
  'checkout_completed',
  'purchase',
]

export const CORE_FILTER_OPERATORS: readonly {
  readonly value: PropertyOperator
  readonly label: string
}[] = [
  { value: 'exact', label: 'equals' },
  { value: 'is_not', label: 'does not equal' },
  { value: 'icontains', label: 'contains' },
  { value: 'not_icontains', label: 'does not contain' },
  { value: 'starts_with', label: 'starts with' },
  { value: 'gt', label: '>' },
  { value: 'gte', label: '>=' },
  { value: 'lt', label: '<' },
  { value: 'lte', label: '<=' },
  { value: 'is_set', label: 'is set' },
  { value: 'is_not_set', label: 'is not set' },
]

export interface PropertyFilterDraft {
  readonly id: string
  readonly key: string
  readonly type: AnalyticsFilterScope
  readonly operator: PropertyOperator
  readonly value: string
}

let draftCounter = 0

export function createPropertyFilterDraft(
  patch?: Partial<Omit<PropertyFilterDraft, 'id'>>,
): PropertyFilterDraft {
  draftCounter += 1
  return {
    id: `flt-${draftCounter}`,
    key: patch?.key ?? '',
    type: patch?.type ?? 'event',
    operator: patch?.operator ?? 'exact',
    value: patch?.value ?? '',
  }
}

export function parseFilterScalarValue(raw: string): unknown {
  const trimmed = raw.trim()
  if (trimmed.length === 0) return ''
  if (trimmed === 'true') return true
  if (trimmed === 'false') return false
  if (trimmed === 'null') return null
  if (/^-?\d+(\.\d+)?$/.test(trimmed)) {
    const num = Number(trimmed)
    if (Number.isFinite(num)) return num
  }
  if (
    (trimmed.startsWith('[') && trimmed.endsWith(']')) ||
    (trimmed.startsWith('{') && trimmed.endsWith('}'))
  ) {
    try {
      return JSON.parse(trimmed) as unknown
    } catch {
      return trimmed
    }
  }
  return trimmed
}

export function serializeAnalyticsFilters(
  drafts: readonly PropertyFilterDraft[],
): AnalyticsPropertyFilter[] {
  return drafts
    .filter((draft) => draft.key.trim().length > 0)
    .map((draft) => {
      if (draft.type === 'cohort') {
        const cohortId = Number(draft.key.trim())
        return {
          key: draft.key.trim(),
          type: 'cohort',
          operator: 'cohort',
          ...(Number.isSafeInteger(cohortId) && cohortId > 0
            ? { value: cohortId }
            : { value: draft.key.trim() }),
        }
      }
      const omitValue = draft.operator === 'is_set' || draft.operator === 'is_not_set'
      return {
        key: draft.key.trim(),
        type: draft.type,
        operator: draft.operator,
        ...(omitValue ? {} : { value: parseFilterScalarValue(draft.value) }),
      }
    })
}

export interface EventComboboxProps {
  readonly id?: string
  readonly name?: string
  readonly ariaLabel?: string
  readonly value: string
  readonly onChange: (value: string) => void
  readonly suggestions?: readonly string[]
  readonly placeholder?: string
  readonly allowEmpty?: boolean
  readonly emptyLabel?: string
  readonly className?: string
}

export function EventCombobox({
  id,
  name,
  ariaLabel,
  value,
  onChange,
  suggestions = [],
  placeholder = 'Select or type event…',
  allowEmpty = false,
  emptyLabel = 'All events',
  className = '',
}: EventComboboxProps) {
  const autoId = useId()
  const inputId = id ?? autoId
  const listId = `${inputId}-listbox`
  const containerRef = useRef<HTMLDivElement | null>(null)
  const [open, setOpen] = useState(false)
  const [activeIndex, setActiveIndex] = useState(-1)

  const allOptions = useMemo(() => {
    const seen = new Set<string>()
    const merged: string[] = []
    for (const candidate of [...suggestions, ...STANDARD_EVENTS]) {
      const trimmed = candidate.trim()
      if (trimmed.length === 0 || seen.has(trimmed)) continue
      seen.add(trimmed)
      merged.push(trimmed)
    }
    return merged
  }, [suggestions])

  const filtered = useMemo(() => {
    const needle = value.trim().toLowerCase()
    const base =
      needle.length === 0
        ? allOptions
        : allOptions.filter((opt) => opt.toLowerCase().includes(needle))
    return base.slice(0, 14)
  }, [allOptions, value])

  const selectableItems = useMemo(() => {
    const items: { readonly value: string; readonly label: string; readonly isCustom?: boolean }[] =
      []
    if (allowEmpty && value.trim().length === 0) {
      items.push({ value: '', label: emptyLabel })
    }
    for (const opt of filtered) {
      items.push({ value: opt, label: opt })
    }
    const trimmed = value.trim()
    if (
      trimmed.length > 0 &&
      !allOptions.some((opt) => opt.toLowerCase() === trimmed.toLowerCase())
    ) {
      items.push({ value: trimmed, label: `Use "${trimmed}"`, isCustom: true })
    }
    return items
  }, [allowEmpty, emptyLabel, filtered, value, allOptions])

  const selectOption = (nextVal: string) => {
    onChange(nextVal)
    setOpen(false)
    setActiveIndex(-1)
  }

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (!open && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
      event.preventDefault()
      setOpen(true)
      setActiveIndex(0)
      return
    }
    if (!open) return

    if (event.key === 'ArrowDown') {
      event.preventDefault()
      setActiveIndex((prev) =>
        selectableItems.length === 0 ? -1 : (prev + 1) % selectableItems.length,
      )
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      setActiveIndex((prev) =>
        selectableItems.length === 0
          ? -1
          : (prev - 1 + selectableItems.length) % selectableItems.length,
      )
    } else if (event.key === 'Enter' && activeIndex >= 0 && selectableItems[activeIndex]) {
      event.preventDefault()
      selectOption(selectableItems[activeIndex]!.value)
    } else if (event.key === 'Escape') {
      event.preventDefault()
      setOpen(false)
      setActiveIndex(-1)
    }
  }

  const activeDescendant =
    open && activeIndex >= 0 && selectableItems[activeIndex] !== undefined
      ? `${listId}-opt-${activeIndex}`
      : undefined

  return (
    <div ref={containerRef} className={`relative w-full min-w-0 ${className}`}>
      <input
        id={inputId}
        name={name ?? inputId}
        type="text"
        role="combobox"
        aria-label={ariaLabel}
        aria-expanded={open}
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={activeDescendant}
        autoComplete="off"
        spellCheck={false}
        translate="no"
        placeholder={placeholder}
        className="rt-input w-full pr-7 font-mono text-xs"
        value={value}
        onFocus={() => setOpen(true)}
        onBlur={() => {
          setOpen(false)
          setActiveIndex(-1)
        }}
        onChange={(event) => {
          onChange(event.target.value)
          setOpen(true)
          setActiveIndex(-1)
        }}
        onKeyDown={handleKeyDown}
      />
      <span
        aria-hidden="true"
        className="pointer-events-none absolute top-1/2 right-2 -translate-y-1/2 text-[10px]"
        style={{ color: 'var(--text-muted)' }}
      >
        ▾
      </span>

      {open && selectableItems.length > 0 ? (
        <ul
          id={listId}
          role="listbox"
          className="rt-popover rt-scrollbar absolute right-0 left-0 z-40 mt-1 max-h-56 overflow-y-auto overscroll-contain rounded-md p-1"
        >
          {selectableItems.map((item, idx) => {
            const isActive = idx === activeIndex
            const isSelected = item.value === value && !item.isCustom
            return (
              <li
                key={`${item.value}-${idx}`}
                id={`${listId}-opt-${idx}`}
                role="option"
                aria-selected={isSelected}
                onMouseDown={(event) => {
                  event.preventDefault()
                  selectOption(item.value)
                }}
                onMouseEnter={() => setActiveIndex(idx)}
                className="flex cursor-pointer items-center justify-between gap-2 rounded px-2 py-1.5 font-mono text-xs"
                style={{
                  backgroundColor: isActive ? 'var(--bg-hover)' : 'transparent',
                  color: item.isCustom ? 'var(--accent-fg)' : 'var(--text-primary)',
                }}
                translate="no"
              >
                <span className="min-w-0 truncate">{item.label}</span>
                {isSelected ? (
                  <span className="shrink-0 text-[10px]" style={{ color: 'var(--text-muted)' }}>
                    Active
                  </span>
                ) : null}
              </li>
            )
          })}
        </ul>
      ) : null}
    </div>
  )
}

export interface PropertyFilterBuilderProps {
  readonly projectId: number
  readonly filters: readonly PropertyFilterDraft[]
  readonly onChange: (next: readonly PropertyFilterDraft[]) => void
  readonly addButtonLabel?: string
  readonly emptyHint?: string
  readonly labelPrefix?: string
}

export function PropertyFilterBuilder({
  projectId,
  filters,
  onChange,
  addButtonLabel = '+ Filter',
  emptyHint,
  labelPrefix = 'Filter',
}: PropertyFilterBuilderProps) {
  const api = useApiClient()
  const cohortsQuery = useQuery({
    queryKey: queryKeys.cohorts(projectId),
    queryFn: ({ signal }) => api.listCohorts(projectId, { signal }),
    staleTime: 30_000,
  })
  const cohorts = cohortsQuery.data?.cohorts ?? []

  const addFilter = () => {
    onChange([...filters, createPropertyFilterDraft()])
  }

  const updateFilter = (id: string, patch: Partial<PropertyFilterDraft>) => {
    onChange(filters.map((flt) => (flt.id === id ? { ...flt, ...patch } : flt)))
  }

  const removeFilter = (id: string) => {
    onChange(filters.filter((flt) => flt.id !== id))
  }

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between gap-2">
        <span
          className="text-[11px] font-semibold tracking-wider uppercase"
          style={{ color: 'var(--text-muted)' }}
        >
          Filters{filters.length > 0 ? ` (${filters.length})` : ''}
        </span>
        <button
          type="button"
          onClick={addFilter}
          className="rt-btn-ghost inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium"
        >
          {addButtonLabel}
        </button>
      </div>

      {filters.length === 0 ? (
        emptyHint !== undefined ? (
          <p className="text-xs" style={{ color: 'var(--text-muted)' }}>
            {emptyHint}
          </p>
        ) : null
      ) : (
        <div className="space-y-2">
          {filters.map((flt, idx) => {
            const isCohort = flt.type === 'cohort'
            const hideValue =
              isCohort || flt.operator === 'is_set' || flt.operator === 'is_not_set'
            return (
              <div
                key={flt.id}
                className="space-y-1.5 rounded-md p-2"
                style={{
                  backgroundColor: 'var(--bg-elevated)',
                  border: '1px solid var(--border-subtle)',
                }}
              >
                <div className="flex min-w-0 items-center gap-1.5">
                  <select
                    aria-label={`${labelPrefix} ${idx + 1} scope`}
                    className="rt-input w-20 shrink-0 py-1 text-[11px]"
                    value={flt.type}
                    onChange={(event) => {
                      const nextType = event.target.value as AnalyticsFilterScope
                      updateFilter(flt.id, {
                        type: nextType,
                        key: '',
                        operator: nextType === 'cohort' ? 'cohort' : 'exact',
                        value: '',
                      })
                    }}
                  >
                    <option value="event">Event</option>
                    <option value="person">Person</option>
                    <option value="group">Group</option>
                    <option value="cohort">Cohort</option>
                  </select>

                  {isCohort ? (
                    <select
                      aria-label={`${labelPrefix} ${idx + 1} cohort`}
                      className="rt-input min-w-0 flex-1 py-1 text-xs"
                      value={flt.key}
                      onChange={(event) => updateFilter(flt.id, { key: event.target.value })}
                    >
                      <option value="">Select cohort…</option>
                      {cohorts.map((cohort) => (
                        <option key={cohort.id} value={String(cohort.id)}>
                          {cohort.name}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <input
                      type="text"
                      aria-label={`${labelPrefix} ${idx + 1} property`}
                      name={`filter-key-${flt.id}`}
                      autoComplete="off"
                      spellCheck={false}
                      placeholder="Property key…"
                      className="rt-input min-w-0 flex-1 py-1 font-mono text-xs"
                      value={flt.key}
                      onChange={(event) => updateFilter(flt.id, { key: event.target.value })}
                    />
                  )}

                  <button
                    type="button"
                    aria-label={`Remove ${labelPrefix.toLowerCase()} ${idx + 1}`}
                    onClick={() => removeFilter(flt.id)}
                    className="rt-btn-ghost shrink-0 rounded p-1"
                  >
                    <svg
                      width="12"
                      height="12"
                      viewBox="0 0 16 16"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.6"
                      strokeLinecap="round"
                      aria-hidden="true"
                    >
                      <path d="M4 4l8 8M12 4l-8 8" />
                    </svg>
                  </button>
                </div>

                {!isCohort ? (
                  <div className="flex min-w-0 items-center gap-1.5">
                    <select
                      aria-label={`${labelPrefix} ${idx + 1} operator`}
                      className="rt-input w-28 shrink-0 py-1 text-[11px]"
                      value={flt.operator}
                      onChange={(event) =>
                        updateFilter(flt.id, {
                          operator: event.target.value as PropertyOperator,
                        })
                      }
                    >
                      {CORE_FILTER_OPERATORS.map((op) => (
                        <option key={op.value} value={op.value}>
                          {op.label}
                        </option>
                      ))}
                    </select>
                    {!hideValue ? (
                      <input
                        type="text"
                        aria-label={`${labelPrefix} ${idx + 1} value`}
                        name={`filter-val-${flt.id}`}
                        autoComplete="off"
                        spellCheck={false}
                        placeholder="Value…"
                        className="rt-input min-w-0 flex-1 py-1 font-mono text-xs"
                        value={flt.value}
                        onChange={(event) => updateFilter(flt.id, { value: event.target.value })}
                      />
                    ) : null}
                  </div>
                ) : null}
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}

export type ReportMode = 'insights' | 'funnels' | 'retention' | 'sql'

const REPORT_MODES: readonly {
  readonly id: ReportMode
  readonly label: string
  readonly to: '/overview' | '/funnels' | '/retention' | '/sql'
}[] = [
  { id: 'insights', label: 'Insights', to: '/overview' },
  { id: 'funnels', label: 'Funnels', to: '/funnels' },
  { id: 'retention', label: 'Retention', to: '/retention' },
  { id: 'sql', label: 'SQL', to: '/sql' },
]

export interface ReportModeSwitcherProps {
  readonly active: ReportMode
}

export function ReportModeSwitcher({ active }: ReportModeSwitcherProps) {
  return (
    <nav aria-label="Report modes" className="rt-segmented shrink-0">
      {REPORT_MODES.map((item) => {
        const isActive = item.id === active
        return (
          <Link
            key={item.id}
            to={item.to}
            aria-current={isActive ? 'page' : undefined}
            className="rt-segmented-btn"
            data-active={isActive ? 'true' : undefined}
          >
            {item.label}
          </Link>
        )
      })}
    </nav>
  )
}

export interface WorkspaceSplitLayoutProps {
  readonly children: ReactNode
  readonly inspector: ReactNode
  readonly inspectorLabel?: string
}

export function WorkspaceSplitLayout({
  children,
  inspector,
  inspectorLabel = 'Query configuration',
}: WorkspaceSplitLayoutProps) {
  return (
    <div className="flex min-h-[calc(100vh-3rem)] w-full flex-col lg:flex-row">
      <div className="flex min-w-0 flex-1 flex-col justify-start">{children}</div>
      <aside
        aria-label={inspectorLabel}
        className="rt-pane flex w-full shrink-0 flex-col border-t lg:sticky lg:top-12 lg:h-[calc(100vh-3rem)] lg:w-[336px] lg:border-t-0 lg:border-l"
        style={{ borderColor: 'var(--border-subtle)' }}
      >
        {inspector}
      </aside>
    </div>
  )
}
