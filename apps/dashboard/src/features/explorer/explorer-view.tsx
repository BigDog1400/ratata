import { useEffect, useMemo, useRef, useState } from 'react'
import { ChartNoAxesCombined } from 'lucide-react'
import { ProjectEventCombobox } from '../analytics/query-builder-controls'
import { Link, useNavigate } from '@tanstack/react-router'
import { useQuery } from '@tanstack/react-query'
import type { EventRecord, GroupRecord, PersonRecord } from '../../api'
import {
  Badge,
  Button,
  Card,
  CopyButton,
  CursorPaginationBar,
  DateRangePicker,
  EmptyState,
  ErrorBanner,
  FieldLabel,
  JsonViewer,
  LoadingState,
  PageHeader,
  VirtualDataTable,
  createDefaultDateRange,
  createV9ColumnHelper,
  dateRangeToQueryParams,
} from '../../components'
import type { DateRangeValue } from '../../components'
import {
  createCursorStack,
  cursorStackCurrent,
  cursorStackPopPrev,
  cursorStackPushNext,
  cursorStackReset,
} from '../../lib'
import { queryKeys, useApiClient, useProject } from '../../state'

export type ExplorerTab = 'events' | 'persons' | 'groups'

export interface ExplorerSearchParams {
  readonly tab?: ExplorerTab
  readonly personId?: number
  readonly distinctId?: string
  readonly event?: string
}

const PAGE_LIMIT = 50

const eventColHelper = createV9ColumnHelper<EventRecord>()
const personColHelper = createV9ColumnHelper<PersonRecord>()
const groupColHelper = createV9ColumnHelper<GroupRecord>()

function getEventSessionId(event: EventRecord): string | undefined {
  if (typeof event.session_id === 'string' && event.session_id.trim().length > 0) {
    return event.session_id.trim()
  }
  const propVal = event.properties['$session_id']
  if (typeof propVal === 'string' && propVal.trim().length > 0) {
    return propVal.trim()
  }
  return undefined
}

function summarizeProperties(props: Readonly<Record<string, unknown>>): string {
  const entries = Object.entries(props)
  if (entries.length === 0) {
    return '—'
  }
  const shown = entries.slice(0, 3).map(([k, v]) => {
    const valStr =
      typeof v === 'string'
        ? v.length > 24
          ? `${v.slice(0, 24)}…`
          : v
        : typeof v === 'number' || typeof v === 'boolean'
          ? String(v)
          : v === null
            ? 'null'
            : '[object]'
    return `${k}=${valStr}`
  })
  const extra = entries.length > 3 ? ` (+${entries.length - 3})` : ''
  return `${shown.join(', ')}${extra}`
}

function formatTimestampShort(iso: string): string {
  if (iso.length >= 19) {
    return iso.slice(0, 19).replace('T', ' ')
  }
  return iso
}

export interface ExplorerViewProps {
  readonly search: ExplorerSearchParams
}

interface StaleExplorerSearch {
  readonly personId: number | undefined
  readonly distinctId: string | undefined
  readonly event: string | undefined
}

function hasProjectScopedSearchParams(search: ExplorerSearchParams): boolean {
  return (
    search.personId !== undefined ||
    search.distinctId !== undefined ||
    search.event !== undefined
  )
}

export function ExplorerView({ search }: ExplorerViewProps) {
  const { activeProject } = useProject()
  const navigate = useNavigate()
  const projectId = activeProject?.id ?? null

  const committedProjectIdRef = useRef<number | null>(null)
  const suppressedSearchRef = useRef<StaleExplorerSearch | null>(null)

  const isProjectSwitch =
    projectId !== null &&
    committedProjectIdRef.current !== null &&
    committedProjectIdRef.current !== projectId

  const matchesSuppressedSearch =
    suppressedSearchRef.current !== null &&
    suppressedSearchRef.current.personId === search.personId &&
    suppressedSearchRef.current.distinctId === search.distinctId &&
    suppressedSearchRef.current.event === search.event

  const suppressStaleSearch = isProjectSwitch || matchesSuppressedSearch

  useEffect(() => {
    if (projectId === null) {
      return
    }
    const prevProjectId = committedProjectIdRef.current
    if (prevProjectId !== null && prevProjectId !== projectId) {
      committedProjectIdRef.current = projectId
      if (hasProjectScopedSearchParams(search)) {
        suppressedSearchRef.current = {
          personId: search.personId,
          distinctId: search.distinctId,
          event: search.event,
        }
        void navigate({
          to: '/explorer',
          search: search.tab !== undefined ? { tab: search.tab } : {},
          replace: true,
        })
      } else {
        suppressedSearchRef.current = null
      }
      return
    }
    committedProjectIdRef.current = projectId
    if (suppressedSearchRef.current !== null && !matchesSuppressedSearch) {
      suppressedSearchRef.current = null
    }
  }, [
    projectId,
    search.tab,
    search.personId,
    search.distinctId,
    search.event,
    matchesSuppressedSearch,
    navigate,
  ])

  if (projectId === null) {
    return null
  }

  const effectiveSearch: ExplorerSearchParams = suppressStaleSearch
    ? search.tab !== undefined
      ? { tab: search.tab }
      : {}
    : search

  return <ExplorerViewContent key={projectId} projectId={projectId} search={effectiveSearch} />
}

interface ExplorerViewContentProps {
  readonly projectId: number
  readonly search: ExplorerSearchParams
}

function ExplorerViewContent({ projectId, search }: ExplorerViewContentProps) {
  const api = useApiClient()
  const navigate = useNavigate()

  const activeTab: ExplorerTab = search.tab ?? 'events'

  const [eventFilter, setEventFilter] = useState(search.event ?? '')
  const [distinctIdFilter, setDistinctIdFilter] = useState(search.distinctId ?? '')
  const [personIdFilter, setPersonIdFilter] = useState(
    search.personId !== undefined && activeTab === 'events' ? String(search.personId) : '',
  )
  const [dateRange, setDateRange] = useState<DateRangeValue>(() => createDefaultDateRange('-30d'))
  const [eventsCursorStack, setEventsCursorStack] = useState(() => createCursorStack())
  const [selectedEvent, setSelectedEvent] = useState<EventRecord | null>(null)

  const [personSearch, setPersonSearch] = useState('')
  const [identifiedFilter, setIdentifiedFilter] = useState<'all' | 'identified' | 'anonymous'>('all')
  const [personsCursorStack, setPersonsCursorStack] = useState(() => createCursorStack())
  const [selectedPersonId, setSelectedPersonId] = useState<number | null>(search.personId ?? null)
  const [inspectedPersonEvent, setInspectedPersonEvent] = useState<EventRecord | null>(null)

  const [groupTypeFilter, setGroupTypeFilter] = useState('')
  const [groupTypeIndexFilter, setGroupTypeIndexFilter] = useState<string>('all')
  const [groupSearch, setGroupSearch] = useState('')
  const [groupsCursorStack, setGroupsCursorStack] = useState(() => createCursorStack())
  const [selectedGroup, setSelectedGroup] = useState<GroupRecord | null>(null)

  // Sync URL search params when navigated to externally or via deep links
  useEffect(() => {
    if (search.event !== undefined) {
      setEventFilter(search.event)
      setEventsCursorStack(cursorStackReset())
    }
  }, [search.event])

  useEffect(() => {
    if (search.distinctId !== undefined) {
      setDistinctIdFilter(search.distinctId)
      setEventsCursorStack(cursorStackReset())
    }
  }, [search.distinctId])

  useEffect(() => {
    if (search.personId !== undefined) {
      setSelectedPersonId(search.personId)
      setInspectedPersonEvent(null)
    }
  }, [search.personId])

  const setTab = (nextTab: ExplorerTab, extra?: Partial<ExplorerSearchParams>) => {
    void navigate({
      to: '/explorer',
      search: {
        tab: nextTab,
        ...(extra?.personId !== undefined ? { personId: extra.personId } : {}),
        ...(extra?.distinctId !== undefined ? { distinctId: extra.distinctId } : {}),
        ...(extra?.event !== undefined ? { event: extra.event } : {}),
      },
    })
  }

  const parsedPersonIdFilter = useMemo(() => {
    const trimmed = personIdFilter.trim()
    if (trimmed.length === 0) return undefined
    const n = Number(trimmed)
    return Number.isSafeInteger(n) && n > 0 ? n : undefined
  }, [personIdFilter])

  const eventsCursor = cursorStackCurrent(eventsCursorStack)
  const eventsQueryParams = useMemo(() => {
    const dateParams = dateRangeToQueryParams(dateRange)
    return {
      ...(eventFilter.trim().length > 0 ? { event: eventFilter.trim() } : {}),
      ...(distinctIdFilter.trim().length > 0 ? { distinct_id: distinctIdFilter.trim() } : {}),
      ...(parsedPersonIdFilter !== undefined ? { person_id: parsedPersonIdFilter } : {}),
      ...dateParams,
      limit: PAGE_LIMIT,
      ...(eventsCursor !== undefined ? { cursor: eventsCursor } : {}),
    }
  }, [eventFilter, distinctIdFilter, parsedPersonIdFilter, dateRange, eventsCursor])

  const eventsQuery = useQuery({
    queryKey: queryKeys.events(projectId, eventsQueryParams),
    queryFn: ({ signal }) => api.listEvents(projectId, eventsQueryParams, { signal }),
    enabled: activeTab === 'events',
  })

  const personsCursor = cursorStackCurrent(personsCursorStack)
  const personsQueryParams = useMemo(
    () => ({
      ...(personSearch.trim().length > 0 ? { search: personSearch.trim() } : {}),
      ...(identifiedFilter === 'identified'
        ? { is_identified: true }
        : identifiedFilter === 'anonymous'
          ? { is_identified: false }
          : {}),
      limit: PAGE_LIMIT,
      ...(personsCursor !== undefined ? { cursor: personsCursor } : {}),
    }),
    [personSearch, identifiedFilter, personsCursor],
  )

  const personsQuery = useQuery({
    queryKey: queryKeys.persons(projectId, personsQueryParams),
    queryFn: ({ signal }) => api.listPersons(projectId, personsQueryParams, { signal }),
    enabled: activeTab === 'persons',
  })

  const personDetailQuery = useQuery({
    queryKey: queryKeys.personDetail(projectId, selectedPersonId ?? 0),
    queryFn: ({ signal }) =>
      api.getPersonDetail(projectId, selectedPersonId!, { recent_events_limit: 50 }, { signal }),
    enabled: activeTab === 'persons' && selectedPersonId !== null,
  })

  const groupsCursor = cursorStackCurrent(groupsCursorStack)
  const groupsQueryParams = useMemo(() => {
    const parsedIdx =
      groupTypeIndexFilter !== 'all' ? Number(groupTypeIndexFilter) : undefined
    return {
      ...(groupTypeFilter.trim().length > 0 ? { group_type: groupTypeFilter.trim() } : {}),
      ...(parsedIdx !== undefined && Number.isInteger(parsedIdx)
        ? { group_type_index: parsedIdx }
        : {}),
      ...(groupSearch.trim().length > 0 ? { search: groupSearch.trim() } : {}),
      limit: PAGE_LIMIT,
      ...(groupsCursor !== undefined ? { cursor: groupsCursor } : {}),
    }
  }, [groupTypeFilter, groupTypeIndexFilter, groupSearch, groupsCursor])

  const groupsQuery = useQuery({
    queryKey: queryKeys.groups(projectId, groupsQueryParams),
    queryFn: ({ signal }) => api.listGroups(projectId, groupsQueryParams, { signal }),
    enabled: activeTab === 'groups',
  })

  const eventColumns = useMemo(
    () =>
      eventColHelper.columns([
        eventColHelper.accessor('timestamp', {
          header: 'Timestamp',
          cell: (info) => (
            <span className="font-mono text-xs tabular-nums" style={{ color: 'var(--text-secondary)' }}>
              {formatTimestampShort(info.getValue())}
            </span>
          ),
        }),
        eventColHelper.accessor('event', {
          header: 'Event',
          cell: (info) => (
            <span className="font-mono text-xs font-semibold" style={{ color: 'var(--text-primary)' }}>
              {info.getValue()}
            </span>
          ),
        }),
        eventColHelper.accessor('distinct_id', {
          header: 'Distinct ID',
          cell: (info) => (
            <span
              className="inline-block max-w-[160px] truncate font-mono text-xs"
              title={info.getValue()}
              style={{ color: 'var(--text-secondary)' }}
            >
              {info.getValue()}
            </span>
          ),
        }),
        eventColHelper.accessor('person_id', {
          header: 'Person',
          cell: (info) => {
            const val = info.getValue()
            return val !== undefined ? (
              <span className="font-mono text-xs tabular-nums" style={{ color: 'var(--accent-fg)' }}>
                #{val}
              </span>
            ) : (
              <span className="text-xs" style={{ color: 'var(--text-muted)' }}>
                —
              </span>
            )
          },
        }),
        eventColHelper.display({
          id: 'session',
          header: 'Session',
          cell: (info) => {
            const sid = getEventSessionId(info.row.original)
            return sid !== undefined ? (
              <Badge tone="info">Replay</Badge>
            ) : (
              <span className="text-xs" style={{ color: 'var(--text-muted)' }}>
                —
              </span>
            )
          },
        }),
        eventColHelper.display({
          id: 'summary',
          header: 'Properties',
          cell: (info) => (
            <span
              className="inline-block max-w-[260px] truncate font-mono text-xs"
              style={{ color: 'var(--text-muted)' }}
            >
              {summarizeProperties(info.row.original.properties)}
            </span>
          ),
        }),
      ]),
    [],
  )

  const personColumns = useMemo(
    () =>
      personColHelper.columns([
        personColHelper.accessor('id', {
          header: 'Person ID',
          cell: (info) => (
            <span className="font-mono text-xs font-semibold tabular-nums">#{info.getValue()}</span>
          ),
        }),
        personColHelper.accessor('is_identified', {
          header: 'Identity',
          cell: (info) =>
            info.getValue() ? (
              <Badge tone="success">Identified</Badge>
            ) : (
              <Badge tone="neutral">Anonymous</Badge>
            ),
        }),
        personColHelper.display({
          id: 'distinct_ids',
          header: 'Distinct IDs',
          cell: (info) => {
            const ids = info.row.original.distinct_ids
            const first = ids[0] ?? '—'
            const more = ids.length > 1 ? ` +${ids.length - 1}` : ''
            return (
              <span className="font-mono text-xs" style={{ color: 'var(--text-primary)' }}>
                {first}
                {more.length > 0 ? (
                  <span style={{ color: 'var(--text-muted)' }}>{more}</span>
                ) : null}
              </span>
            )
          },
        }),
        personColHelper.display({
          id: 'props',
          header: 'Properties',
          cell: (info) => (
            <span
              className="inline-block max-w-[260px] truncate font-mono text-xs"
              style={{ color: 'var(--text-muted)' }}
            >
              {summarizeProperties(info.row.original.properties)}
            </span>
          ),
        }),
        personColHelper.accessor('updated_at', {
          header: 'Updated',
          cell: (info) => (
            <span className="font-mono text-xs tabular-nums" style={{ color: 'var(--text-secondary)' }}>
              {formatTimestampShort(info.getValue())}
            </span>
          ),
        }),
      ]),
    [],
  )

  const groupColumns = useMemo(
    () =>
      groupColHelper.columns([
        groupColHelper.accessor('group_type', {
          header: 'Group Type',
          cell: (info) => <Badge tone="accent">{info.getValue()}</Badge>,
        }),
        groupColHelper.accessor('group_type_index', {
          header: 'Index',
          cell: (info) => (
            <span className="font-mono text-xs tabular-nums" style={{ color: 'var(--text-secondary)' }}>
              {info.getValue()}
            </span>
          ),
        }),
        groupColHelper.accessor('group_key', {
          header: 'Group Key',
          cell: (info) => (
            <span className="font-mono text-xs font-semibold">{info.getValue()}</span>
          ),
        }),
        groupColHelper.display({
          id: 'props',
          header: 'Properties',
          cell: (info) => (
            <span
              className="inline-block max-w-[260px] truncate font-mono text-xs"
              style={{ color: 'var(--text-muted)' }}
            >
              {summarizeProperties(info.row.original.properties)}
            </span>
          ),
        }),
        groupColHelper.accessor('updated_at', {
          header: 'Updated',
          cell: (info) => (
            <span className="font-mono text-xs tabular-nums" style={{ color: 'var(--text-secondary)' }}>
              {formatTimestampShort(info.getValue())}
            </span>
          ),
        }),
      ]),
    [],
  )

  const tabs: readonly { readonly id: ExplorerTab; readonly label: string }[] = [
    { id: 'events', label: 'Events' },
    { id: 'persons', label: 'Persons' },
    { id: 'groups', label: 'Groups' },
  ]

  const selectedEventSessionId = selectedEvent !== null ? getEventSessionId(selectedEvent) : undefined

  return (
    <div className="space-y-6">
      <PageHeader
        title="Explorer"
        subtitle="Explore events, user profiles and groups."
        actions={
          activeTab === 'events' ? (
            <DateRangePicker
              value={dateRange}
              onChange={(next) => {
                setDateRange(next)
                setEventsCursorStack(cursorStackReset())
              }}
            />
          ) : undefined
        }
      />

      <div
        role="tablist"
        aria-label="Explorer sections"
        className="rt-segmented"
      >
        {tabs.map((tab) => {
          const isActive = activeTab === tab.id
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={isActive}
              onClick={() => setTab(tab.id)}
              className="rt-segmented-btn"
              data-active={isActive}
            >
              {tab.label}
            </button>
          )
        })}
      </div>

      {/* ================================================================= */}
      {/* EVENTS TAB                                                        */}
      {/* ================================================================= */}
      {activeTab === 'events' ? (
        <div className="space-y-4">
          <Card title="Event Filters" padding="sm">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <FieldLabel htmlFor="explorer-event-name" label="Event Name">
                <ProjectEventCombobox
                  id="explorer-event-name"
                  projectId={projectId}
                  allowEmpty
                  placeholder="All events"
                  value={eventFilter}
                  onChange={(value) => {
                    setEventFilter(value)
                    setEventsCursorStack(cursorStackReset())
                  }}
                />
              </FieldLabel>
              <FieldLabel htmlFor="explorer-distinct-id" label="Distinct ID">
                <input
                  id="explorer-distinct-id"
                  type="text"
                  className="rt-input"
                  placeholder="user_123"
                  value={distinctIdFilter}
                  onChange={(e) => {
                    setDistinctIdFilter(e.target.value)
                    setEventsCursorStack(cursorStackReset())
                  }}
                />
              </FieldLabel>
              <FieldLabel htmlFor="explorer-person-id" label="Person ID">
                <input
                  id="explorer-person-id"
                  type="number"
                  min={1}
                  className="rt-input"
                  placeholder="Numeric ID"
                  value={personIdFilter}
                  onChange={(e) => {
                    setPersonIdFilter(e.target.value)
                    setEventsCursorStack(cursorStackReset())
                  }}
                />
              </FieldLabel>
              <div className="flex items-end gap-2">
                <Button
                  variant="secondary"
                  onClick={() => {
                    setEventFilter('')
                    setDistinctIdFilter('')
                    setPersonIdFilter('')
                    setEventsCursorStack(cursorStackReset())
                  }}
                >
                  Clear Filters
                </Button>
                <Button variant="ghost" onClick={() => void eventsQuery.refetch()}>
                  Refresh
                </Button>
              </div>
            </div>
          </Card>

          {eventsQuery.isError ? (
            <ErrorBanner
              title="Failed to load events"
              error={eventsQuery.error}
              onRetry={() => void eventsQuery.refetch()}
            />
          ) : null}

          <div className="grid grid-cols-1 gap-4 xl:grid-cols-12">
            <div className={selectedEvent !== null ? 'xl:col-span-7' : 'xl:col-span-12'}>
              <Card
                title="Events Stream"
                subtitle="Select an event to chart it, inspect its properties or watch the session."
              >
                {eventsQuery.isLoading ? (
                  <LoadingState label="Loading events…" />
                ) : (
                  <>
                    <VirtualDataTable
                      data={eventsQuery.data?.items ?? []}
                      columns={eventColumns}
                      height={460}
                      estimateRowHeight={42}
                      getRowId={(row) => row.uuid}
                      selectedRowId={selectedEvent?.uuid}
                      onRowClick={(row) => setSelectedEvent(row)}
                      emptyTitle="No events match these filters"
                      emptyDescription="Adjust the event name, distinct ID, person ID, or date range."
                    />
                    <CursorPaginationBar
                      stack={eventsCursorStack}
                      hasMore={eventsQuery.data?.has_more ?? false}
                      nextCursor={eventsQuery.data?.next_cursor}
                      isFetching={eventsQuery.isFetching}
                      itemCount={eventsQuery.data?.items.length ?? 0}
                      onPrev={() => setEventsCursorStack((prev) => cursorStackPopPrev(prev))}
                      onNext={() =>
                        setEventsCursorStack((prev) =>
                          cursorStackPushNext(prev, eventsQuery.data?.next_cursor),
                        )
                      }
                      onReset={() => setEventsCursorStack(cursorStackReset())}
                    />
                  </>
                )}
              </Card>
            </div>

            {selectedEvent !== null ? (
              <div className="xl:col-span-5" data-testid="event-inspector">
                <Card
                  title="Event Property Inspector"
                  subtitle={selectedEvent.event}
                  actions={
                    <Button size="sm" variant="ghost" onClick={() => setSelectedEvent(null)}>
                      Close
                    </Button>
                  }
                >
                  <div className="space-y-4">
                    <div className="flex flex-wrap gap-2">
                      {selectedEvent.person_id !== undefined ? (
                        <Button
                          size="sm"
                          variant="primary"
                          onClick={() => {
                            const pid = selectedEvent.person_id!
                            setSelectedPersonId(pid)
                            setTab('persons', { personId: pid })
                          }}
                        >
                          View Person #{selectedEvent.person_id}
                        </Button>
                      ) : null}
                      {selectedEventSessionId !== undefined ? (
                        <Link
                          to="/replays/$sessionId"
                          params={{ sessionId: selectedEventSessionId }}
                          className="inline-flex items-center justify-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium transition-opacity hover:opacity-90"
                          style={{
                            backgroundColor: 'var(--info-soft)',
                            border: '1px solid var(--info-border)',
                            color: 'var(--info-fg)',
                          }}
                        >
                          Watch Replay
                        </Link>
                      ) : null}
                      <Link to="/overview"
                        search={{ event: selectedEvent.event, project: projectId }}
                        className="rt-btn-secondary inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium">
                        <ChartNoAxesCombined size={14} />Chart this event
                      </Link>
                      <CopyButton text={selectedEvent.uuid} label="Copy UUID" />
                    </div>

                    <dl
                      className="grid grid-cols-1 gap-2 rounded-lg p-3 text-xs sm:grid-cols-2"
                      style={{
                        backgroundColor: 'var(--bg-elevated)',
                        border: '1px solid var(--border-subtle)',
                      }}
                    >
                      <div>
                        <dt style={{ color: 'var(--text-muted)' }}>Event UUID</dt>
                        <dd className="mt-0.5 break-all font-mono" style={{ color: 'var(--text-primary)' }}>
                          {selectedEvent.uuid}
                        </dd>
                      </div>
                      <div>
                        <dt style={{ color: 'var(--text-muted)' }}>Timestamp</dt>
                        <dd className="mt-0.5 font-mono tabular-nums" style={{ color: 'var(--text-primary)' }}>
                          {selectedEvent.timestamp}
                        </dd>
                      </div>
                      <div>
                        <dt style={{ color: 'var(--text-muted)' }}>Distinct ID</dt>
                        <dd className="mt-0.5 break-all font-mono" style={{ color: 'var(--text-primary)' }}>
                          {selectedEvent.distinct_id}
                        </dd>
                      </div>
                      <div>
                        <dt style={{ color: 'var(--text-muted)' }}>Person ID</dt>
                        <dd className="mt-0.5 font-mono tabular-nums" style={{ color: 'var(--text-primary)' }}>
                          {selectedEvent.person_id !== undefined ? `#${selectedEvent.person_id}` : '—'}
                        </dd>
                      </div>
                      <div className="sm:col-span-2">
                        <dt style={{ color: 'var(--text-muted)' }}>Session ID</dt>
                        <dd className="mt-0.5 break-all font-mono" style={{ color: 'var(--text-primary)' }}>
                          {selectedEventSessionId ?? '—'}
                        </dd>
                      </div>
                    </dl>

                    {Object.keys(selectedEvent.groups).length > 0 ? (
                      <div className="space-y-1.5">
                        <div className="text-xs font-semibold" style={{ color: 'var(--text-secondary)' }}>
                          Groups
                        </div>
                        <div className="flex flex-wrap gap-1.5">
                          {Object.entries(selectedEvent.groups).map(([gType, gKey]) => (
                            <Badge key={gType} tone="accent">
                              {gType}: {gKey}
                            </Badge>
                          ))}
                        </div>
                      </div>
                    ) : null}

                    <JsonViewer data={selectedEvent.properties} label="properties" maxHeight="280px" />
                  </div>
                </Card>
              </div>
            ) : null}
          </div>
        </div>
      ) : null}

      {/* ================================================================= */}
      {/* PERSONS TAB                                                       */}
      {/* ================================================================= */}
      {activeTab === 'persons' ? (
        <div className="space-y-4">
          <Card title="Person Filters" padding="sm">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <FieldLabel htmlFor="explorer-person-search" label="Search Distinct ID or Properties">
                <input
                  id="explorer-person-search"
                  type="search"
                  className="rt-input"
                  placeholder="email, distinct_id, name…"
                  value={personSearch}
                  onChange={(e) => {
                    setPersonSearch(e.target.value)
                    setPersonsCursorStack(cursorStackReset())
                  }}
                />
              </FieldLabel>
              <FieldLabel htmlFor="explorer-person-identified" label="Identification Status">
                <select
                  id="explorer-person-identified"
                  className="rt-input"
                  value={identifiedFilter}
                  onChange={(e) => {
                    const val = e.target.value
                    if (val === 'all' || val === 'identified' || val === 'anonymous') {
                      setIdentifiedFilter(val)
                      setPersonsCursorStack(cursorStackReset())
                    }
                  }}
                >
                  <option value="all">All persons</option>
                  <option value="identified">Identified only</option>
                  <option value="anonymous">Anonymous only</option>
                </select>
              </FieldLabel>
              <div className="flex items-end gap-2">
                <Button
                  variant="secondary"
                  onClick={() => {
                    setPersonSearch('')
                    setIdentifiedFilter('all')
                    setPersonsCursorStack(cursorStackReset())
                  }}
                >
                  Clear Filters
                </Button>
                <Button variant="ghost" onClick={() => void personsQuery.refetch()}>
                  Refresh
                </Button>
              </div>
            </div>
          </Card>

          {personsQuery.isError ? (
            <ErrorBanner
              title="Failed to load persons"
              error={personsQuery.error}
              onRetry={() => void personsQuery.refetch()}
            />
          ) : null}

          <div className="grid grid-cols-1 gap-4 xl:grid-cols-12">
            <div className={selectedPersonId !== null ? 'xl:col-span-6' : 'xl:col-span-12'}>
              <Card
                title="Persons Directory"
                subtitle="Click a person to load all distinct IDs, properties, cohorts, and recent events."
              >
                {personsQuery.isLoading ? (
                  <LoadingState label="Loading persons…" />
                ) : (
                  <>
                    <VirtualDataTable
                      data={personsQuery.data?.items ?? []}
                      columns={personColumns}
                      height={460}
                      estimateRowHeight={42}
                      getRowId={(row) => String(row.id)}
                      selectedRowId={selectedPersonId !== null ? String(selectedPersonId) : undefined}
                      onRowClick={(row) => {
                        setSelectedPersonId(row.id)
                        setInspectedPersonEvent(null)
                      }}
                      emptyTitle="No persons found"
                      emptyDescription="Adjust search or identification filters."
                    />
                    <CursorPaginationBar
                      stack={personsCursorStack}
                      hasMore={personsQuery.data?.has_more ?? false}
                      nextCursor={personsQuery.data?.next_cursor}
                      isFetching={personsQuery.isFetching}
                      itemCount={personsQuery.data?.items.length ?? 0}
                      onPrev={() => setPersonsCursorStack((prev) => cursorStackPopPrev(prev))}
                      onNext={() =>
                        setPersonsCursorStack((prev) =>
                          cursorStackPushNext(prev, personsQuery.data?.next_cursor),
                        )
                      }
                      onReset={() => setPersonsCursorStack(cursorStackReset())}
                    />
                  </>
                )}
              </Card>
            </div>

            {selectedPersonId !== null ? (
              <div className="xl:col-span-6" data-testid="person-detail-panel">
                <Card
                  title={`Person #${selectedPersonId}`}
                  subtitle={personDetailQuery.data?.person.uuid ?? 'Loading profile…'}
                  actions={
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => {
                        setSelectedPersonId(null)
                        setInspectedPersonEvent(null)
                      }}
                    >
                      Close
                    </Button>
                  }
                >
                  {personDetailQuery.isLoading ? (
                    <LoadingState label="Loading person detail…" compact />
                  ) : personDetailQuery.isError ? (
                    <ErrorBanner
                      title="Failed to load person detail"
                      error={personDetailQuery.error}
                      onRetry={() => void personDetailQuery.refetch()}
                    />
                  ) : personDetailQuery.data !== undefined ? (
                    <div className="space-y-4">
                      <div className="flex flex-wrap items-center gap-2">
                        {personDetailQuery.data.person.is_identified ? (
                          <Badge tone="success">Identified</Badge>
                        ) : (
                          <Badge tone="neutral">Anonymous</Badge>
                        )}
                        <span className="font-mono text-xs" style={{ color: 'var(--text-muted)' }}>
                          Created {formatTimestampShort(personDetailQuery.data.person.created_at)}
                        </span>
                      </div>

                      <div className="space-y-1.5">
                        <div className="text-xs font-semibold" style={{ color: 'var(--text-secondary)' }}>
                          Distinct IDs ({personDetailQuery.data.person.distinct_ids.length})
                        </div>
                        <div className="flex flex-wrap gap-1.5">
                          {personDetailQuery.data.person.distinct_ids.map((did) => (
                            <span
                              key={did}
                              className="inline-flex items-center gap-1.5 rounded-lg px-2 py-1 font-mono text-xs"
                              style={{
                                backgroundColor: 'var(--bg-elevated)',
                                border: '1px solid var(--border-subtle)',
                                color: 'var(--text-primary)',
                              }}
                            >
                              {did}
                              <button
                                type="button"
                                className="text-[11px] underline hover:opacity-80"
                                style={{ color: 'var(--accent-fg)' }}
                                onClick={() => {
                                  setDistinctIdFilter(did)
                                  setEventsCursorStack(cursorStackReset())
                                  setTab('events', { distinctId: did })
                                }}
                              >
                                Events
                              </button>
                            </span>
                          ))}
                        </div>
                      </div>

                      <div className="space-y-1.5">
                        <div className="text-xs font-semibold" style={{ color: 'var(--text-secondary)' }}>
                          Cohort Memberships ({personDetailQuery.data.cohorts.length})
                        </div>
                        {personDetailQuery.data.cohorts.length === 0 ? (
                          <p className="text-xs" style={{ color: 'var(--text-muted)' }}>
                            Not a member of any computed cohorts yet.
                          </p>
                        ) : (
                          <div className="flex flex-wrap gap-1.5">
                            {personDetailQuery.data.cohorts.map((cohortId) => (
                              <Badge key={cohortId} tone="accent">
                                Cohort #{cohortId}
                              </Badge>
                            ))}
                          </div>
                        )}
                      </div>

                      <JsonViewer
                        data={personDetailQuery.data.person.properties}
                        label="person.properties"
                        maxHeight="180px"
                      />

                      <div className="space-y-2">
                        <div className="text-xs font-semibold" style={{ color: 'var(--text-secondary)' }}>
                          Recent Events ({personDetailQuery.data.recent_events.length})
                        </div>
                        {personDetailQuery.data.recent_events.length === 0 ? (
                          <EmptyState title="No recent events recorded for this person." />
                        ) : (
                          <div
                            className="max-h-64 divide-y overflow-y-auto rounded-lg"
                            style={{
                              border: '1px solid var(--border-subtle)',
                              backgroundColor: 'var(--bg-elevated)',
                            }}
                          >
                            {personDetailQuery.data.recent_events.map((ev) => {
                              const evSessionId = getEventSessionId(ev)
                              const isInspected = inspectedPersonEvent?.uuid === ev.uuid
                              return (
                                <div
                                  key={ev.uuid}
                                  className="px-3 py-2 text-xs"
                                  style={{
                                    borderColor: 'var(--border-subtle)',
                                    backgroundColor: isInspected ? 'var(--accent-soft)' : undefined,
                                  }}
                                >
                                  <div className="flex flex-wrap items-center justify-between gap-2">
                                    <button
                                      type="button"
                                      onClick={() =>
                                        setInspectedPersonEvent(isInspected ? null : ev)
                                      }
                                      className="text-left font-mono font-semibold hover:underline"
                                      style={{ color: 'var(--text-primary)' }}
                                    >
                                      {ev.event}
                                    </button>
                                    <div className="flex items-center gap-2">
                                      <span
                                        className="font-mono tabular-nums"
                                        style={{ color: 'var(--text-muted)' }}
                                      >
                                        {formatTimestampShort(ev.timestamp)}
                                      </span>
                                      {evSessionId !== undefined ? (
                                        <Link
                                          to="/replays/$sessionId"
                                          params={{ sessionId: evSessionId }}
                                          className="rounded px-1.5 py-0.5 text-[11px] font-medium"
                                          style={{
                                            backgroundColor: 'var(--info-soft)',
                                            color: 'var(--info-fg)',
                                          }}
                                        >
                                          Watch Replay
                                        </Link>
                                      ) : null}
                                    </div>
                                  </div>
                                  {isInspected ? (
                                    <div className="mt-2">
                                      <JsonViewer
                                        data={ev.properties}
                                        label={`${ev.event} properties`}
                                        maxHeight="160px"
                                      />
                                    </div>
                                  ) : null}
                                </div>
                              )
                            })}
                          </div>
                        )}
                      </div>
                    </div>
                  ) : null}
                </Card>
              </div>
            ) : null}
          </div>
        </div>
      ) : null}

      {/* ================================================================= */}
      {/* GROUPS TAB                                                        */}
      {/* ================================================================= */}
      {activeTab === 'groups' ? (
        <div className="space-y-4">
          <Card title="Group Filters" padding="sm">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <FieldLabel htmlFor="explorer-group-type" label="Group Type">
                <input
                  id="explorer-group-type"
                  type="text"
                  className="rt-input"
                  placeholder="e.g. company, workspace"
                  value={groupTypeFilter}
                  onChange={(e) => {
                    setGroupTypeFilter(e.target.value)
                    setGroupsCursorStack(cursorStackReset())
                  }}
                />
              </FieldLabel>
              <FieldLabel htmlFor="explorer-group-index" label="Group Type Index">
                <select
                  id="explorer-group-index"
                  className="rt-input"
                  value={groupTypeIndexFilter}
                  onChange={(e) => {
                    setGroupTypeIndexFilter(e.target.value)
                    setGroupsCursorStack(cursorStackReset())
                  }}
                >
                  <option value="all">All slots (0–4)</option>
                  <option value="0">Slot 0</option>
                  <option value="1">Slot 1</option>
                  <option value="2">Slot 2</option>
                  <option value="3">Slot 3</option>
                  <option value="4">Slot 4</option>
                </select>
              </FieldLabel>
              <FieldLabel htmlFor="explorer-group-search" label="Search Key or Properties">
                <input
                  id="explorer-group-search"
                  type="search"
                  className="rt-input"
                  placeholder="org_42, Acme Corp…"
                  value={groupSearch}
                  onChange={(e) => {
                    setGroupSearch(e.target.value)
                    setGroupsCursorStack(cursorStackReset())
                  }}
                />
              </FieldLabel>
              <div className="flex items-end gap-2">
                <Button
                  variant="secondary"
                  onClick={() => {
                    setGroupTypeFilter('')
                    setGroupTypeIndexFilter('all')
                    setGroupSearch('')
                    setGroupsCursorStack(cursorStackReset())
                  }}
                >
                  Clear Filters
                </Button>
                <Button variant="ghost" onClick={() => void groupsQuery.refetch()}>
                  Refresh
                </Button>
              </div>
            </div>
          </Card>

          {groupsQuery.isError ? (
            <ErrorBanner
              title="Failed to load groups"
              error={groupsQuery.error}
              onRetry={() => void groupsQuery.refetch()}
            />
          ) : null}

          <div className="grid grid-cols-1 gap-4 xl:grid-cols-12">
            <div className={selectedGroup !== null ? 'xl:col-span-7' : 'xl:col-span-12'}>
              <Card
                title="Groups Directory"
                subtitle="Click any group row to inspect properties and metadata."
              >
                {groupsQuery.isLoading ? (
                  <LoadingState label="Loading groups…" />
                ) : (
                  <>
                    <VirtualDataTable
                      data={groupsQuery.data?.items ?? []}
                      columns={groupColumns}
                      height={460}
                      estimateRowHeight={42}
                      getRowId={(row) => String(row.id)}
                      selectedRowId={selectedGroup !== null ? String(selectedGroup.id) : undefined}
                      onRowClick={(row) => setSelectedGroup(row)}
                      emptyTitle="No groups match these filters"
                      emptyDescription="Try clearing the group type, slot index, or search filter."
                    />
                    <CursorPaginationBar
                      stack={groupsCursorStack}
                      hasMore={groupsQuery.data?.has_more ?? false}
                      nextCursor={groupsQuery.data?.next_cursor}
                      isFetching={groupsQuery.isFetching}
                      itemCount={groupsQuery.data?.items.length ?? 0}
                      onPrev={() => setGroupsCursorStack((prev) => cursorStackPopPrev(prev))}
                      onNext={() =>
                        setGroupsCursorStack((prev) =>
                          cursorStackPushNext(prev, groupsQuery.data?.next_cursor),
                        )
                      }
                      onReset={() => setGroupsCursorStack(cursorStackReset())}
                    />
                  </>
                )}
              </Card>
            </div>

            {selectedGroup !== null ? (
              <div className="xl:col-span-5" data-testid="group-inspector">
                <Card
                  title="Group Property Inspector"
                  subtitle={`${selectedGroup.group_type} · ${selectedGroup.group_key}`}
                  actions={
                    <Button size="sm" variant="ghost" onClick={() => setSelectedGroup(null)}>
                      Close
                    </Button>
                  }
                >
                  <div className="space-y-4">
                    <dl
                      className="grid grid-cols-1 gap-2 rounded-lg p-3 text-xs sm:grid-cols-2"
                      style={{
                        backgroundColor: 'var(--bg-elevated)',
                        border: '1px solid var(--border-subtle)',
                      }}
                    >
                      <div>
                        <dt style={{ color: 'var(--text-muted)' }}>Group Type</dt>
                        <dd className="mt-0.5 font-mono" style={{ color: 'var(--text-primary)' }}>
                          {selectedGroup.group_type}
                        </dd>
                      </div>
                      <div>
                        <dt style={{ color: 'var(--text-muted)' }}>Type Index</dt>
                        <dd className="mt-0.5 font-mono tabular-nums" style={{ color: 'var(--text-primary)' }}>
                          {selectedGroup.group_type_index}
                        </dd>
                      </div>
                      <div className="sm:col-span-2">
                        <dt style={{ color: 'var(--text-muted)' }}>Group Key</dt>
                        <dd className="mt-0.5 break-all font-mono" style={{ color: 'var(--text-primary)' }}>
                          {selectedGroup.group_key}
                        </dd>
                      </div>
                      <div>
                        <dt style={{ color: 'var(--text-muted)' }}>Created At</dt>
                        <dd className="mt-0.5 font-mono tabular-nums" style={{ color: 'var(--text-primary)' }}>
                          {formatTimestampShort(selectedGroup.created_at)}
                        </dd>
                      </div>
                      <div>
                        <dt style={{ color: 'var(--text-muted)' }}>Updated At</dt>
                        <dd className="mt-0.5 font-mono tabular-nums" style={{ color: 'var(--text-primary)' }}>
                          {formatTimestampShort(selectedGroup.updated_at)}
                        </dd>
                      </div>
                    </dl>

                    <JsonViewer data={selectedGroup.properties} label="group.properties" maxHeight="280px" />
                  </div>
                </Card>
              </div>
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  )
}
