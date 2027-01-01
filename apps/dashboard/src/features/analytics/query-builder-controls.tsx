import { useId, useMemo, useState } from 'react'
import type { KeyboardEvent, ReactNode } from 'react'
import { Check, ChevronDown, MousePointerClick, X } from 'lucide-react'
import { useQuery } from '@tanstack/react-query'
import type { AnalyticsFilterScope, AnalyticsPropertyFilter, PropertyOperator } from '../../api'
import { PROPERTY_OPERATORS } from '../../lib/validation'
import { queryKeys, useApiClient } from '../../state'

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
  readonly autoFocus?: boolean
  readonly onOpen?: () => void
  readonly placeholder?: string
  readonly allowEmpty?: boolean
  readonly emptyLabel?: string
  readonly className?: string
}

// The overview only ranks the top 50 events in the selected date range.
// Load the project's indexed dictionary on demand so rare events are searchable too.
export function ProjectEventCombobox({
  projectId,
  suggestions = [],
  ...props
}: EventComboboxProps & { readonly projectId: number }) {
  const api = useApiClient()
  const [opened, setOpened] = useState(false)
  const catalog = useQuery({
    queryKey: queryKeys.eventNames(projectId),
    queryFn: async ({ signal }) => {
      const result = await api.runSqlQuery(
        projectId,
        {
          sql: 'SELECT name FROM event_names ORDER BY last_seen_ms DESC LIMIT 1000',
          limit: 1000,
        },
        { signal },
      )
      return result.rows
        .map((row) => row[0])
        .filter((name): name is string => typeof name === 'string')
    },
    enabled: opened,
    staleTime: 300_000,
    retry: false,
  })
  const names = useMemo(
    () => [...new Set([...suggestions, ...(catalog.data ?? [])])],
    [suggestions, catalog.data],
  )
  return <EventCombobox {...props} suggestions={names} onOpen={() => setOpened(true)} />
}

export function EventCombobox({
  id,
  name,
  ariaLabel,
  value,
  onChange,
  suggestions = [],
  autoFocus = false,
  onOpen,
  placeholder = 'Select or type event…',
  allowEmpty = false,
  emptyLabel = 'All events',
  className = '',
}: EventComboboxProps) {
  const autoId = useId()
  const inputId = id ?? autoId
  const listId = `${inputId}-listbox`
  const [open, setOpen] = useState(false)
  const [activeIndex, setActiveIndex] = useState(-1)

  const [search, setSearch] = useState('')
  const selectableItems = useMemo(() => {
    const items: { value: string; label: string; isCustom?: boolean }[] = []
    const needle = search.trim().toLowerCase()
    if (allowEmpty && emptyLabel.toLowerCase().includes(needle)) {
      items.push({ value: '', label: emptyLabel })
    }
    for (const name of suggestions) {
      if (name.toLowerCase().includes(needle)) items.push({ value: name, label: name })
      if (items.length >= 50) break
    }
    if (needle && !suggestions.includes(search.trim())) {
      items.push({ value: search.trim(), label: `Use “${search.trim()}”`, isCustom: true })
    }
    return items
  }, [allowEmpty, emptyLabel, search, suggestions])

  const selectOption = (nextVal: string) => {
    onChange(nextVal)
    setSearch('')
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
        selectableItems.length === 0 ? -1 : prev <= 0 ? selectableItems.length - 1 : prev - 1,
      )
    } else if (event.key === 'Enter' && selectableItems.length > 0) {
      event.preventDefault()
      const selected =
        selectableItems[activeIndex] ??
        selectableItems.find((item) => !item.isCustom && item.value === value)
      selectOption(selected?.value ?? selectableItems[0]!.value)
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
    <div className={`relative w-full min-w-0 ${className}`}>
      <input
        id={inputId}
        name={name ?? inputId}
        type="text"
        role="combobox"
        aria-label={ariaLabel}
        autoFocus={autoFocus}
        aria-expanded={open && selectableItems.length > 0}
        aria-controls={open && selectableItems.length > 0 ? listId : undefined}
        aria-autocomplete="list"
        aria-activedescendant={activeDescendant}
        autoComplete="off"
        spellCheck={false}
        translate="no"
        placeholder={placeholder}
        className="rt-input w-full !pr-8 font-medium not-focus:text-ellipsis"
        title={value || undefined}
        value={value}
        onFocus={(event) => {
          onOpen?.()
          setSearch('')
          setOpen(true)
          event.target.select()
        }}
        onClick={() => {
          if (!open) {
            setOpen(true)
            setSearch('')
          }
        }}
        onBlur={() => {
          setOpen(false)
          setActiveIndex(-1)
        }}
        onChange={(event) => {
          onChange(event.target.value)
          setSearch(event.target.value)
          setOpen(true)
          setActiveIndex(-1)
        }}
        onKeyDown={handleKeyDown}
      />
      <ChevronDown
        size={14}
        aria-hidden="true"
        className="pointer-events-none absolute top-1/2 right-2.5 -translate-y-1/2 text-[var(--text-muted)]"
      />

      {open && selectableItems.length > 0 ? (
        <ul
          id={listId}
          role="listbox"
          className="rt-popover rt-scrollbar absolute left-0 z-40 mt-1 max-h-60 w-full overflow-y-auto overscroll-contain rounded-md p-1"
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
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => selectOption(item.value)}
                ref={(node) => {
                  if (node && isActive) node.scrollIntoView?.({ block: 'nearest' })
                }}
                onMouseEnter={() => setActiveIndex(idx)}
                className="rt-menu-item"
                title={item.value}
                style={{
                  backgroundColor: isActive ? 'var(--bg-hover)' : 'transparent',
                  color: item.isCustom ? 'var(--accent-fg)' : 'var(--text-primary)',
                }}
                translate="no"
              >
                <MousePointerClick size={14} className="text-[var(--text-muted)]" />
                <span className="min-w-0 flex-1 truncate">{item.label}</span>
                {isSelected && <Check size={14} className="text-[var(--accent-fg)]" />}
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
  readonly hideHeader?: boolean
  readonly propertyListId?: string
  readonly propertyValues?: ReadonlyMap<string, ReadonlySet<string>>
  readonly advancedOperators?: boolean
  readonly emptyHint?: string
  readonly labelPrefix?: string
}

export function PropertyFilterBuilder({
  projectId,
  filters,
  onChange,
  addButtonLabel = '+ Filter',
  hideHeader,
  propertyListId,
  propertyValues,
  advancedOperators,
  emptyHint,
  labelPrefix = 'Filter',
}: PropertyFilterBuilderProps) {
  const api = useApiClient()
  const cohortsQuery = useQuery({
    queryKey: queryKeys.cohorts(projectId),
    queryFn: ({ signal }) => api.listCohorts(projectId, { signal }),
    staleTime: 30_000,
    enabled: filters.some((filter) => filter.type === 'cohort'),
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
      {!hideHeader && (
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs font-semibold" style={{ color: 'var(--text-muted)' }}>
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
      )}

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
            const valueOptions = flt.type === 'event' ? propertyValues?.get(flt.key) : undefined
            const valueListId = valueOptions?.size ? `${propertyListId}-${flt.id}` : undefined
            const hideValue = isCohort || flt.operator === 'is_set' || flt.operator === 'is_not_set'
            return (
              <div
                key={flt.id}
                className="flex items-start gap-1.5 rounded-lg p-2"
                style={{
                  backgroundColor: 'var(--bg-elevated)',
                  border: '1px solid var(--border-subtle)',
                }}
              >
                <div className="flex min-w-0 flex-1 flex-wrap gap-1.5">
                  <div className="flex min-w-0 flex-[1_1_230px] items-center gap-1.5">
                    <select
                      aria-label={`${labelPrefix} ${idx + 1} scope`}
                      className="rt-input w-24 shrink-0 py-1 text-[11px]"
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
                        placeholder="Property name"
                        list={flt.type === 'event' ? propertyListId : undefined}
                        className="rt-input min-w-0 flex-1 py-1 text-xs"
                        value={flt.key}
                        onChange={(event) => updateFilter(flt.id, { key: event.target.value })}
                      />
                    )}
                  </div>

                  {!isCohort ? (
                    <div className="flex min-w-0 flex-[1_1_230px] items-center gap-1.5">
                      <select
                        aria-label={`${labelPrefix} ${idx + 1} operator`}
                        className="rt-input w-[132px] shrink-0 py-1 text-[11px]"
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
                        {advancedOperators && (
                          <optgroup label="More operators">
                            {PROPERTY_OPERATORS.filter(
                              (op) =>
                                op !== 'cohort' &&
                                !CORE_FILTER_OPERATORS.some(({ value }) => value === op),
                            ).map((op) => (
                              <option key={op} value={op}>
                                {op.replaceAll('_', ' ')}
                              </option>
                            ))}
                          </optgroup>
                        )}
                      </select>
                      {!hideValue ? (
                        <input
                          type="text"
                          aria-label={`${labelPrefix} ${idx + 1} value`}
                          name={`filter-val-${flt.id}`}
                          autoComplete="off"
                          spellCheck={false}
                          list={valueListId}
                          placeholder="Value…"
                          className="rt-input min-w-0 flex-1 py-1 text-xs"
                          value={flt.value}
                          onChange={(event) => updateFilter(flt.id, { value: event.target.value })}
                        />
                      ) : null}
                    </div>
                  ) : null}
                  {valueOptions && valueListId && !hideValue && (
                    <datalist id={valueListId}>
                      {[...valueOptions].map((value) => (
                        <option key={value} value={value} />
                      ))}
                    </datalist>
                  )}
                </div>
                <button
                  type="button"
                  aria-label={`Remove ${labelPrefix.toLowerCase()} ${idx + 1}`}
                  onClick={() => removeFilter(flt.id)}
                  className="rt-btn-ghost rt-icon-btn shrink-0"
                >
                  <X size={14} />
                </button>
              </div>
            )
          })}
        </div>
      )}
    </div>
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
    <div className="flex min-h-[calc(100dvh-60px)] w-full flex-col lg:flex-row">
      <div className="flex min-w-0 flex-1 flex-col justify-start">{children}</div>
      <aside
        aria-label={inspectorLabel}
        className="rt-pane flex w-full shrink-0 flex-col border-t lg:sticky lg:top-[60px] lg:h-[calc(100dvh-60px)] lg:w-[336px] lg:border-t-0 lg:border-l"
        style={{ borderColor: 'var(--border-subtle)' }}
      >
        {inspector}
      </aside>
    </div>
  )
}
