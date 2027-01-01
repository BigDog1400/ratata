import type { ReportLibrary, ReportLibraryChange } from './report-library.js'
import {
  ApiError,
  buildByteRangeHeader,
  encodePathSegment,
  joinApiUrl,
  parseApiErrorResponse,
  parseContentRangeHeader,
} from './query.js'
import type { QueryParamsRecord } from './query.js'
import type {
  AcquisitionQueryParams,
  AcquisitionResponse,
  AuthMeResponse,
  AuthStatusResponse,
  AuthUserEnvelope,
  BackupRunRequest,
  BackupRunResult,
  CohortRecord,
  CohortsListResponse,
  CreateApiKeyRequest,
  CreateCohortInput,
  CreateExperimentInput,
  CreateFlagInput,
  CreateProjectRequest,
  CreateWarehouseSourceBody,
  CreatedApiKeyRecord,
  CursorPage,
  DeleteWarehouseSourceOptions,
  DeletedResponse,
  EventRecord,
  EventsQueryParams,
  Experiment,
  ExperimentResultsQueryParams,
  ExperimentResultsResponse,
  ExperimentsListResponse,
  FeatureFlag,
  FlagsListResponse,
  FunnelPostRequest,
  FunnelResponse,
  GroupRecord,
  GroupsQueryParams,
  HealthzResponse,
  KeysListResponse,
  ListBackupsQueryParams,
  ListBackupsResponse,
  ListFlagsQueryParams,
  ListKeysQueryParams,
  ListReplaysQueryParams,
  ListWarehouseRunsQueryParams,
  LoginRequest,
  LogoutResponse,
  OverviewQueryParams,
  OverviewResponse,
  PatchExperimentRequest,
  PatchFlagRequest,
  PatchWarehouseSourceBody,
  PersonDetail,
  PersonDetailQueryParams,
  PersonRecord,
  PersonsQueryParams,
  ProjectRecord,
  ProjectsListResponse,
  RecomputeCohortResponse,
  ReplayEventsQueryParams,
  ReplayEventsResponse,
  ReplaySessionMeta,
  ReplaySessionSummary,
  ReplayStreamOptions,
  ReplayStreamResult,
  RetentionPostRequest,
  RetentionResponse,
  ServerHealthSnapshot,
  SetupRequest,
  SourceSyncReport,
  SqlQueryRequest,
  SqlQueryResponse,
  SqlSchemaResponse,
  TrendsPostRequest,
  TrendsQueryParams,
  TrendsResponse,
  WarehouseRunsListResponse,
  WarehouseSourceView,
  WarehouseSourcesListResponse,
  WarehouseTablesListResponse,
} from './types.js'

export interface RequestCallOptions {
  readonly signal?: AbortSignal
}

export interface RatataApiClientOptions {
  readonly baseUrl?: string
  readonly fetchImpl?: typeof fetch
  readonly nowMs?: () => number
}

export interface RatataApiClient {
  // Health
  getHealthz(options?: RequestCallOptions): Promise<HealthzResponse>
  getAdminHealth(options?: RequestCallOptions): Promise<ServerHealthSnapshot>

  // Auth
  getAuthStatus(options?: RequestCallOptions): Promise<AuthStatusResponse>
  setupAdmin(input: SetupRequest, options?: RequestCallOptions): Promise<AuthUserEnvelope>
  login(input: LoginRequest, options?: RequestCallOptions): Promise<AuthUserEnvelope>
  logout(options?: RequestCallOptions): Promise<LogoutResponse>
  getMe(options?: RequestCallOptions): Promise<AuthMeResponse>

  // Projects & API Keys
  listProjects(options?: RequestCallOptions): Promise<ProjectsListResponse>
  createProject(input: CreateProjectRequest, options?: RequestCallOptions): Promise<ProjectRecord>
  listApiKeys(
    projectId: number,
    params?: ListKeysQueryParams,
    options?: RequestCallOptions,
  ): Promise<KeysListResponse>
  createApiKey(
    projectId: number,
    input: CreateApiKeyRequest,
    options?: RequestCallOptions,
  ): Promise<CreatedApiKeyRecord>
  revokeApiKey(
    projectId: number,
    keyId: number,
    options?: RequestCallOptions,
  ): Promise<DeletedResponse>

  // Project boards and saved reports
  getReportLibrary(projectId: number, options?: RequestCallOptions): Promise<ReportLibrary>
  changeReportLibrary(
    projectId: number,
    change: ReportLibraryChange,
    options?: RequestCallOptions,
  ): Promise<ReportLibrary>

  // Analytics & Cohorts
  getOverview(
    projectId: number,
    params?: OverviewQueryParams,
    options?: RequestCallOptions,
  ): Promise<OverviewResponse>
  getTrends(
    projectId: number,
    params?: TrendsQueryParams,
    options?: RequestCallOptions,
  ): Promise<TrendsResponse>
  postTrends(
    projectId: number,
    input: TrendsPostRequest,
    options?: RequestCallOptions,
  ): Promise<TrendsResponse>
  getAcquisition(
    projectId: number,
    params?: AcquisitionQueryParams,
    options?: RequestCallOptions,
  ): Promise<AcquisitionResponse>
  queryFunnel(
    projectId: number,
    input: FunnelPostRequest,
    options?: RequestCallOptions,
  ): Promise<FunnelResponse>
  queryRetention(
    projectId: number,
    input: RetentionPostRequest,
    options?: RequestCallOptions,
  ): Promise<RetentionResponse>
  listCohorts(projectId: number, options?: RequestCallOptions): Promise<CohortsListResponse>
  createCohort(
    projectId: number,
    input: CreateCohortInput,
    options?: RequestCallOptions,
  ): Promise<CohortRecord>
  deleteCohort(
    projectId: number,
    cohortId: number,
    options?: RequestCallOptions,
  ): Promise<DeletedResponse>
  recomputeCohort(
    projectId: number,
    cohortId: number,
    options?: RequestCallOptions,
  ): Promise<RecomputeCohortResponse>

  // Experiments & Feature Flags
  listExperiments(projectId: number, options?: RequestCallOptions): Promise<ExperimentsListResponse>
  createExperiment(
    projectId: number,
    input: CreateExperimentInput,
    options?: RequestCallOptions,
  ): Promise<Experiment>
  getExperiment(
    projectId: number,
    experimentId: number,
    options?: RequestCallOptions,
  ): Promise<Experiment>
  patchExperiment(
    projectId: number,
    experimentId: number,
    input: PatchExperimentRequest,
    options?: RequestCallOptions,
  ): Promise<Experiment>
  deleteExperiment(
    projectId: number,
    experimentId: number,
    options?: RequestCallOptions,
  ): Promise<DeletedResponse>
  getExperimentResults(
    projectId: number,
    experimentId: number,
    params?: ExperimentResultsQueryParams,
    options?: RequestCallOptions,
  ): Promise<ExperimentResultsResponse>
  listFlags(
    projectId: number,
    params?: ListFlagsQueryParams,
    options?: RequestCallOptions,
  ): Promise<FlagsListResponse>
  createFlag(
    projectId: number,
    input: CreateFlagInput,
    options?: RequestCallOptions,
  ): Promise<FeatureFlag>
  getFlag(
    projectId: number,
    flagKey: string,
    options?: RequestCallOptions,
  ): Promise<FeatureFlag>
  patchFlag(
    projectId: number,
    flagKey: string,
    input: PatchFlagRequest,
    options?: RequestCallOptions,
  ): Promise<FeatureFlag>
  deleteFlag(
    projectId: number,
    flagKey: string,
    options?: RequestCallOptions,
  ): Promise<DeletedResponse>

  // Explorer
  listEvents(
    projectId: number,
    params?: EventsQueryParams,
    options?: RequestCallOptions,
  ): Promise<CursorPage<EventRecord>>
  listPersons(
    projectId: number,
    params?: PersonsQueryParams,
    options?: RequestCallOptions,
  ): Promise<CursorPage<PersonRecord>>
  getPersonDetail(
    projectId: number,
    personId: number,
    params?: PersonDetailQueryParams,
    options?: RequestCallOptions,
  ): Promise<PersonDetail>
  listGroups(
    projectId: number,
    params?: GroupsQueryParams,
    options?: RequestCallOptions,
  ): Promise<CursorPage<GroupRecord>>

  // Session Replays
  listReplays(
    projectId: number,
    params?: ListReplaysQueryParams,
    options?: RequestCallOptions,
  ): Promise<CursorPage<ReplaySessionSummary>>
  getReplayMeta(
    projectId: number,
    sessionId: string,
    options?: RequestCallOptions,
  ): Promise<ReplaySessionMeta>
  getReplayStream(
    projectId: number,
    sessionId: string,
    options?: ReplayStreamOptions,
  ): Promise<Uint8Array>
  getReplayStreamDetailed(
    projectId: number,
    sessionId: string,
    options?: ReplayStreamOptions,
  ): Promise<ReplayStreamResult>
  getReplayEvents(
    projectId: number,
    sessionId: string,
    params?: ReplayEventsQueryParams,
    options?: RequestCallOptions,
  ): Promise<ReplayEventsResponse>

  // SQL Console & Warehouse Sync
  runSqlQuery(
    projectId: number,
    input: SqlQueryRequest,
    options?: RequestCallOptions,
  ): Promise<SqlQueryResponse>
  getSqlSchema(projectId: number, options?: RequestCallOptions): Promise<SqlSchemaResponse>
  listWarehouseSources(
    projectId: number,
    options?: RequestCallOptions,
  ): Promise<WarehouseSourcesListResponse>
  createWarehouseSource(
    projectId: number,
    input: CreateWarehouseSourceBody,
    options?: RequestCallOptions,
  ): Promise<WarehouseSourceView>
  getWarehouseSource(
    projectId: number,
    sourceId: number,
    options?: RequestCallOptions,
  ): Promise<WarehouseSourceView>
  patchWarehouseSource(
    projectId: number,
    sourceId: number,
    input: PatchWarehouseSourceBody,
    options?: RequestCallOptions,
  ): Promise<WarehouseSourceView>
  deleteWarehouseSource(
    projectId: number,
    sourceId: number,
    options?: DeleteWarehouseSourceOptions,
  ): Promise<DeletedResponse>
  triggerWarehouseSync(
    projectId: number,
    sourceId: number,
    options?: RequestCallOptions,
  ): Promise<SourceSyncReport>
  listWarehouseSyncRuns(
    projectId: number,
    sourceId: number,
    params?: ListWarehouseRunsQueryParams,
    options?: RequestCallOptions,
  ): Promise<WarehouseRunsListResponse>
  listWarehouseTables(
    projectId: number,
    options?: RequestCallOptions,
  ): Promise<WarehouseTablesListResponse>

  // Backups
  listBackups(
    params?: ListBackupsQueryParams,
    options?: RequestCallOptions,
  ): Promise<ListBackupsResponse>
  runBackup(input?: BackupRunRequest, options?: RequestCallOptions): Promise<BackupRunResult>
}

export function createRatataApiClient(options?: RatataApiClientOptions): RatataApiClient {
  const baseUrl = options?.baseUrl ?? ''
  const fetchFn: typeof fetch =
    options?.fetchImpl ?? ((input, init) => globalThis.fetch(input, init))
  const getNowMs = options?.nowMs

  function projectPrefix(projectId: number): string {
    return `/api/admin/projects/${encodePathSegment(projectId)}`
  }

  async function requestJson<T>(
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    path: string,
    payload?: {
      readonly query?: QueryParamsRecord
      readonly body?: unknown
    },
    callOpts?: RequestCallOptions,
  ): Promise<T> {
    const url = joinApiUrl(baseUrl, path, payload?.query)
    const headers: Record<string, string> = {
      Accept: 'application/json',
    }
    const init: RequestInit = {
      method,
      credentials: 'include',
      headers,
    }
    if (payload?.body !== undefined) {
      headers['Content-Type'] = 'application/json'
      init.body = JSON.stringify(payload.body)
    }
    if (callOpts?.signal !== undefined) {
      init.signal = callOpts.signal
    }
    const response = await fetchFn(url, init)
    if (!response.ok) {
      const bodyText = await response.text()
      throw parseApiErrorResponse(
        response.status,
        response.statusText,
        bodyText,
        response.headers,
        getNowMs?.(),
      )
    }
    const text = await response.text()
    try {
      return JSON.parse(text) as T
    } catch {
      throw new ApiError({
        status: response.status,
        code: 'invalid_json',
        message: `Invalid JSON response (HTTP ${response.status})`,
      })
    }
  }

  async function requestBinary(
    path: string,
    opts?: ReplayStreamOptions,
  ): Promise<ReplayStreamResult> {
    const query: QueryParamsRecord | undefined =
      opts?.window_id !== undefined ? { window_id: opts.window_id } : undefined
    const url = joinApiUrl(baseUrl, path, query)
    const headers: Record<string, string> = {
      Accept: 'application/vnd.ratata.rtrp+bin',
    }
    if (opts?.range !== undefined) {
      headers['Range'] = buildByteRangeHeader(opts.range)
    }
    const init: RequestInit = {
      method: 'GET',
      credentials: 'include',
      headers,
    }
    if (opts?.signal !== undefined) {
      init.signal = opts.signal
    }
    const response = await fetchFn(url, init)
    if (!response.ok) {
      const bodyText = await response.text()
      throw parseApiErrorResponse(
        response.status,
        response.statusText,
        bodyText,
        response.headers,
        getNowMs?.(),
      )
    }
    const bytes = new Uint8Array(await response.arrayBuffer())
    const rawContentRange = response.headers.get('content-range')
    const contentRange =
      rawContentRange !== null && rawContentRange.trim().length > 0
        ? rawContentRange.trim()
        : undefined
    const parsedRange = parseContentRangeHeader(rawContentRange)
    const totalBytes =
      parsedRange !== null && parsedRange.total !== null ? parsedRange.total : undefined
    return {
      bytes,
      status: response.status,
      ...(contentRange !== undefined ? { contentRange } : {}),
      ...(totalBytes !== undefined ? { totalBytes } : {}),
    }
  }

  return {
    // Health
    getHealthz: (opts) => requestJson('GET', '/healthz', undefined, opts),
    getAdminHealth: (opts) => requestJson('GET', '/api/admin/health', undefined, opts),

    // Auth
    getAuthStatus: (opts) => requestJson('GET', '/api/auth/status', undefined, opts),
    setupAdmin: (input, opts) => requestJson('POST', '/api/auth/setup', { body: input }, opts),
    login: (input, opts) => requestJson('POST', '/api/auth/login', { body: input }, opts),
    logout: (opts) => requestJson('POST', '/api/auth/logout', undefined, opts),
    getMe: (opts) => requestJson('GET', '/api/auth/me', undefined, opts),

    // Projects & API Keys
    listProjects: (opts) => requestJson('GET', '/api/admin/projects', undefined, opts),
    createProject: (input, opts) =>
      requestJson('POST', '/api/admin/projects', { body: input }, opts),
    listApiKeys: (projectId, params, opts) =>
      requestJson(
        'GET',
        `${projectPrefix(projectId)}/keys`,
        { query: params as QueryParamsRecord | undefined },
        opts,
      ),
    createApiKey: (projectId, input, opts) =>
      requestJson('POST', `${projectPrefix(projectId)}/keys`, { body: input }, opts),
    revokeApiKey: (projectId, keyId, opts) =>
      requestJson(
        'DELETE',
        `${projectPrefix(projectId)}/keys/${encodePathSegment(keyId)}`,
        undefined,
        opts,
      ),

    // Boards & reports
    getReportLibrary: (projectId, opts) =>
      requestJson('GET', `${projectPrefix(projectId)}/report-library`, undefined, opts),
    changeReportLibrary: (projectId, change, opts) =>
      requestJson('PATCH', `${projectPrefix(projectId)}/report-library`, { body: change }, opts),

    // Analytics & Cohorts
    getOverview: (projectId, params, opts) =>
      requestJson(
        'GET',
        `${projectPrefix(projectId)}/analytics/overview`,
        { query: params as QueryParamsRecord | undefined },
        opts,
      ),
    getTrends: (projectId, params, opts) =>
      requestJson(
        'GET',
        `${projectPrefix(projectId)}/analytics/trends`,
        { query: params as QueryParamsRecord | undefined },
        opts,
      ),
    postTrends: (projectId, input, opts) =>
      requestJson('POST', `${projectPrefix(projectId)}/analytics/trends`, { body: input }, opts),
    getAcquisition: (projectId, params, opts) =>
      requestJson(
        'GET',
        `${projectPrefix(projectId)}/analytics/acquisition`,
        { query: params as QueryParamsRecord | undefined },
        opts,
      ),
    queryFunnel: (projectId, input, opts) =>
      requestJson('POST', `${projectPrefix(projectId)}/analytics/funnels`, { body: input }, opts),
    queryRetention: (projectId, input, opts) =>
      requestJson(
        'POST',
        `${projectPrefix(projectId)}/analytics/retention`,
        { body: input },
        opts,
      ),
    listCohorts: (projectId, opts) =>
      requestJson('GET', `${projectPrefix(projectId)}/cohorts`, undefined, opts),
    createCohort: (projectId, input, opts) =>
      requestJson('POST', `${projectPrefix(projectId)}/cohorts`, { body: input }, opts),
    deleteCohort: (projectId, cohortId, opts) =>
      requestJson(
        'DELETE',
        `${projectPrefix(projectId)}/cohorts/${encodePathSegment(cohortId)}`,
        undefined,
        opts,
      ),
    recomputeCohort: (projectId, cohortId, opts) =>
      requestJson(
        'POST',
        `${projectPrefix(projectId)}/cohorts/${encodePathSegment(cohortId)}/recompute`,
        undefined,
        opts,
      ),

    // Experiments & Flags
    listExperiments: (projectId, opts) =>
      requestJson('GET', `${projectPrefix(projectId)}/experiments`, undefined, opts),
    createExperiment: (projectId, input, opts) =>
      requestJson('POST', `${projectPrefix(projectId)}/experiments`, { body: input }, opts),
    getExperiment: (projectId, experimentId, opts) =>
      requestJson(
        'GET',
        `${projectPrefix(projectId)}/experiments/${encodePathSegment(experimentId)}`,
        undefined,
        opts,
      ),
    patchExperiment: (projectId, experimentId, input, opts) =>
      requestJson(
        'PATCH',
        `${projectPrefix(projectId)}/experiments/${encodePathSegment(experimentId)}`,
        { body: input },
        opts,
      ),
    deleteExperiment: (projectId, experimentId, opts) =>
      requestJson(
        'DELETE',
        `${projectPrefix(projectId)}/experiments/${encodePathSegment(experimentId)}`,
        undefined,
        opts,
      ),
    getExperimentResults: (projectId, experimentId, params, opts) =>
      requestJson(
        'GET',
        `${projectPrefix(projectId)}/experiments/${encodePathSegment(experimentId)}/results`,
        { query: params as QueryParamsRecord | undefined },
        opts,
      ),
    listFlags: (projectId, params, opts) =>
      requestJson(
        'GET',
        `${projectPrefix(projectId)}/flags`,
        { query: params as QueryParamsRecord | undefined },
        opts,
      ),
    createFlag: (projectId, input, opts) =>
      requestJson('POST', `${projectPrefix(projectId)}/flags`, { body: input }, opts),
    getFlag: (projectId, flagKey, opts) =>
      requestJson(
        'GET',
        `${projectPrefix(projectId)}/flags/${encodePathSegment(flagKey)}`,
        undefined,
        opts,
      ),
    patchFlag: (projectId, flagKey, input, opts) =>
      requestJson(
        'PATCH',
        `${projectPrefix(projectId)}/flags/${encodePathSegment(flagKey)}`,
        { body: input },
        opts,
      ),
    deleteFlag: (projectId, flagKey, opts) =>
      requestJson(
        'DELETE',
        `${projectPrefix(projectId)}/flags/${encodePathSegment(flagKey)}`,
        undefined,
        opts,
      ),

    // Explorer
    listEvents: (projectId, params, opts) =>
      requestJson(
        'GET',
        `${projectPrefix(projectId)}/events`,
        { query: params as QueryParamsRecord | undefined },
        opts,
      ),
    listPersons: (projectId, params, opts) =>
      requestJson(
        'GET',
        `${projectPrefix(projectId)}/persons`,
        { query: params as QueryParamsRecord | undefined },
        opts,
      ),
    getPersonDetail: (projectId, personId, params, opts) =>
      requestJson(
        'GET',
        `${projectPrefix(projectId)}/persons/${encodePathSegment(personId)}`,
        { query: params as QueryParamsRecord | undefined },
        opts,
      ),
    listGroups: (projectId, params, opts) =>
      requestJson(
        'GET',
        `${projectPrefix(projectId)}/groups`,
        { query: params as QueryParamsRecord | undefined },
        opts,
      ),

    // Replays
    listReplays: (projectId, params, opts) =>
      requestJson(
        'GET',
        `${projectPrefix(projectId)}/replays`,
        { query: params as QueryParamsRecord | undefined },
        opts,
      ),
    getReplayMeta: (projectId, sessionId, opts) =>
      requestJson(
        'GET',
        `${projectPrefix(projectId)}/replays/${encodePathSegment(sessionId)}/meta`,
        undefined,
        opts,
      ),
    getReplayStream: async (projectId, sessionId, opts) => {
      const result = await requestBinary(
        `${projectPrefix(projectId)}/replays/${encodePathSegment(sessionId)}/stream`,
        opts,
      )
      return result.bytes
    },
    getReplayStreamDetailed: (projectId, sessionId, opts) =>
      requestBinary(
        `${projectPrefix(projectId)}/replays/${encodePathSegment(sessionId)}/stream`,
        opts,
      ),
    getReplayEvents: (projectId, sessionId, params, opts) =>
      requestJson(
        'GET',
        `${projectPrefix(projectId)}/replays/${encodePathSegment(sessionId)}/events`,
        { query: params as QueryParamsRecord | undefined },
        opts,
      ),

    // SQL Console & Warehouse Sync
    runSqlQuery: (projectId, input, opts) =>
      requestJson('POST', `${projectPrefix(projectId)}/sql/query`, { body: input }, opts),
    getSqlSchema: (projectId, opts) =>
      requestJson('GET', `${projectPrefix(projectId)}/sql/schema`, undefined, opts),
    listWarehouseSources: (projectId, opts) =>
      requestJson('GET', `${projectPrefix(projectId)}/warehouse/sources`, undefined, opts),
    createWarehouseSource: (projectId, input, opts) =>
      requestJson('POST', `${projectPrefix(projectId)}/warehouse/sources`, { body: input }, opts),
    getWarehouseSource: (projectId, sourceId, opts) =>
      requestJson(
        'GET',
        `${projectPrefix(projectId)}/warehouse/sources/${encodePathSegment(sourceId)}`,
        undefined,
        opts,
      ),
    patchWarehouseSource: (projectId, sourceId, input, opts) =>
      requestJson(
        'PATCH',
        `${projectPrefix(projectId)}/warehouse/sources/${encodePathSegment(sourceId)}`,
        { body: input },
        opts,
      ),
    deleteWarehouseSource: (projectId, sourceId, opts) =>
      requestJson(
        'DELETE',
        `${projectPrefix(projectId)}/warehouse/sources/${encodePathSegment(sourceId)}`,
        opts?.drop_tables !== undefined ? { query: { drop_tables: opts.drop_tables } } : undefined,
        opts,
      ),
    triggerWarehouseSync: (projectId, sourceId, opts) =>
      requestJson(
        'POST',
        `${projectPrefix(projectId)}/warehouse/sources/${encodePathSegment(sourceId)}/sync`,
        undefined,
        opts,
      ),
    listWarehouseSyncRuns: (projectId, sourceId, params, opts) =>
      requestJson(
        'GET',
        `${projectPrefix(projectId)}/warehouse/sources/${encodePathSegment(sourceId)}/runs`,
        { query: params as QueryParamsRecord | undefined },
        opts,
      ),
    listWarehouseTables: (projectId, opts) =>
      requestJson('GET', `${projectPrefix(projectId)}/warehouse/tables`, undefined, opts),

    // Backups
    listBackups: (params, opts) =>
      requestJson(
        'GET',
        '/api/admin/backups',
        { query: params as QueryParamsRecord | undefined },
        opts,
      ),
    runBackup: (input, opts) =>
      requestJson(
        'POST',
        '/api/admin/backups/run',
        input !== undefined ? { body: input } : undefined,
        opts,
      ),
  }
}
