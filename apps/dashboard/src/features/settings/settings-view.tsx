import { useEffect, useMemo, useRef, useState } from 'react'
import { useForm } from '@tanstack/react-form'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { ApiKeyRecord, ApiKeyType, CreatedApiKeyRecord, ProjectRecord } from '../../api'
import {
  Badge,
  Button,
  Card,
  CopyButton,
  DataTable,
  EmptyState,
  ErrorBanner,
  FieldLabel,
  LoadingState,
  PageHeader,
  createV9ColumnHelper,
  extractErrorMessage,
} from '../../components'
import { validateApiKeyInput, validateProjectInput } from '../../lib'
import { queryKeys, useApiClient, useProject } from '../../state'

const API_KEY_TYPE_INFO: Readonly<
  Record<ApiKeyType, { readonly label: string; readonly prefix: string; readonly description: string }>
> = {
  public: {
    label: 'Public (Ingest & Flags)',
    prefix: 'rat_pk_*',
    description: 'Safe for browser & mobile SDKs — ingest events and evaluate feature flags.',
  },
  admin: {
    label: 'Admin (Full API)',
    prefix: 'rat_sk_*',
    description: 'Server-side administrative access — keep secret.',
  },
  mcp: {
    label: 'MCP (Read-Only AI Agent)',
    prefix: 'rat_mcp_*',
    description: 'Read-only SQL & analytics access for AI agents via MCP.',
  },
}

const keyColumnHelper = createV9ColumnHelper<ApiKeyRecord>()

export function SettingsView() {
  const { activeProject, createProject } = useProject()

  const [projectErrors, setProjectErrors] = useState<Readonly<Record<string, string>>>({})
  const [projectServerError, setProjectServerError] = useState<string | null>(null)
  const [projectCreatedMsg, setProjectCreatedMsg] = useState<string | null>(null)

  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const projectForm = useForm({
    defaultValues: {
      name: '',
      timezone: 'UTC',
      retentionDays: '90',
      replayTtlDays: '7',
    },
    onSubmit: async ({ value }) => {
      setProjectServerError(null)
      setProjectCreatedMsg(null)
      const payload = {
        name: value.name.trim(),
        timezone: value.timezone.trim(),
        retention_days: Number(value.retentionDays),
        replay_ttl_days: Number(value.replayTtlDays),
      }
      const check = validateProjectInput(payload)
      if (!check.valid) {
        const issues: Record<string, string> = {}
        for (const issue of check.errors) {
          issues[issue.field] ??= issue.message
        }
        setProjectErrors(issues)
        return
      }
      setProjectErrors({})
      try {
        const created = await createProject(payload)
        if (mountedRef.current) {
          setProjectCreatedMsg(`Created and switched to project "${created.name}" (#${created.id}).`)
          projectForm.reset()
        }
      } catch (err) {
        if (mountedRef.current) {
          setProjectServerError(extractErrorMessage(err, 'Failed to create project'))
        }
      }
    },
  })

  return (
    <div className="space-y-6">
      <PageHeader
        title="Settings & API Keys"
        subtitle="Manage project retention settings, create new projects, and issue scoped SDK, Admin, and MCP API keys."
      />

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <Card title="Active Project Details" subtitle="Configuration for the currently selected project">
          {activeProject === null ? (
            <EmptyState
              title="No project selected"
              description="Create a project using the form on the right to get started."
            />
          ) : (
            <dl className="grid grid-cols-2 gap-4 text-sm">
              <div>
                <dt className="text-xs" style={{ color: 'var(--text-muted)' }}>
                  Project ID
                </dt>
                <dd className="mt-0.5 font-mono font-semibold tabular-nums">#{activeProject.id}</dd>
              </div>
              <div>
                <dt className="text-xs" style={{ color: 'var(--text-muted)' }}>
                  Name
                </dt>
                <dd className="mt-0.5 font-semibold">{activeProject.name}</dd>
              </div>
              <div>
                <dt className="text-xs" style={{ color: 'var(--text-muted)' }}>
                  Timezone
                </dt>
                <dd className="mt-0.5 font-mono">{activeProject.timezone}</dd>
              </div>
              <div>
                <dt className="text-xs" style={{ color: 'var(--text-muted)' }}>
                  Event Retention
                </dt>
                <dd className="mt-0.5 font-mono tabular-nums">
                  {activeProject.retention_days} days
                </dd>
              </div>
              <div>
                <dt className="text-xs" style={{ color: 'var(--text-muted)' }}>
                  Replay TTL
                </dt>
                <dd className="mt-0.5 font-mono tabular-nums">
                  {activeProject.replay_ttl_days} days
                </dd>
              </div>
              <div>
                <dt className="text-xs" style={{ color: 'var(--text-muted)' }}>
                  Created At
                </dt>
                <dd className="mt-0.5 font-mono text-xs">{activeProject.created_at}</dd>
              </div>
            </dl>
          )}
        </Card>

        <Card title="Create New Project" subtitle="Provision a separate analytics and flags workspace">
          <form
            onSubmit={(event) => {
              event.preventDefault()
              event.stopPropagation()
              void projectForm.handleSubmit()
            }}
            className="space-y-3.5"
            noValidate
          >
            {projectServerError !== null ? (
              <ErrorBanner title="Could not create project" message={projectServerError} />
            ) : null}
            {projectCreatedMsg !== null ? (
              <div
                role="status"
                className="rounded-lg px-3.5 py-2.5 text-xs font-medium"
                style={{
                  backgroundColor: 'var(--success-soft)',
                  border: '1px solid var(--success-border)',
                  color: 'var(--success-fg)',
                }}
              >
                {projectCreatedMsg}
              </div>
            ) : null}

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <projectForm.Field name="name">
                {(field) => (
                  <FieldLabel
                    htmlFor="settings-project-name"
                    label="Project Name"
                    required
                    error={projectErrors['name']}
                  >
                    <input
                      id="settings-project-name"
                      type="text"
                      placeholder="Staging App"
                      className="rt-input w-full"
                      value={field.state.value}
                      onChange={(event) => field.handleChange(event.target.value)}
                    />
                  </FieldLabel>
                )}
              </projectForm.Field>

              <projectForm.Field name="timezone">
                {(field) => (
                  <FieldLabel
                    htmlFor="settings-project-tz"
                    label="Timezone"
                    error={projectErrors['timezone']}
                  >
                    <input
                      id="settings-project-tz"
                      type="text"
                      placeholder="UTC"
                      className="rt-input w-full"
                      value={field.state.value}
                      onChange={(event) => field.handleChange(event.target.value)}
                    />
                  </FieldLabel>
                )}
              </projectForm.Field>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <projectForm.Field name="retentionDays">
                {(field) => (
                  <FieldLabel
                    htmlFor="settings-project-retention"
                    label="Retention Days"
                    error={projectErrors['retention_days']}
                  >
                    <input
                      id="settings-project-retention"
                      type="number"
                      min={1}
                      max={3650}
                      className="rt-input w-full"
                      value={field.state.value}
                      onChange={(event) => field.handleChange(event.target.value)}
                    />
                  </FieldLabel>
                )}
              </projectForm.Field>

              <projectForm.Field name="replayTtlDays">
                {(field) => (
                  <FieldLabel
                    htmlFor="settings-project-replay-ttl"
                    label="Replay TTL Days"
                    error={projectErrors['replay_ttl_days']}
                  >
                    <input
                      id="settings-project-replay-ttl"
                      type="number"
                      min={1}
                      max={365}
                      className="rt-input w-full"
                      value={field.state.value}
                      onChange={(event) => field.handleChange(event.target.value)}
                    />
                  </FieldLabel>
                )}
              </projectForm.Field>
            </div>

            <div className="flex justify-end">
              <projectForm.Subscribe selector={(state) => state.isSubmitting}>
                {(isSubmitting) => (
                  <Button type="submit" variant="primary" loading={isSubmitting}>
                    Create Project
                  </Button>
                )}
              </projectForm.Subscribe>
            </div>
          </form>
        </Card>
      </div>

      {activeProject !== null ? (
        <ProjectApiKeysSection key={activeProject.id} project={activeProject} />
      ) : null}
    </div>
  )
}

interface ProjectApiKeysSectionProps {
  readonly project: ProjectRecord
}

function ProjectApiKeysSection({ project }: ProjectApiKeysSectionProps) {
  const api = useApiClient()
  const queryClient = useQueryClient()
  const projectId = project.id

  const [includeRevoked, setIncludeRevoked] = useState(false)
  const [createdKey, setCreatedKey] = useState<CreatedApiKeyRecord | null>(null)
  const [keyErrors, setKeyErrors] = useState<Readonly<Record<string, string>>>({})
  const [keyServerError, setKeyServerError] = useState<string | null>(null)

  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const keysQuery = useQuery({
    queryKey: queryKeys.apiKeys(projectId, includeRevoked),
    queryFn: ({ signal }) =>
      api.listApiKeys(projectId, { include_revoked: includeRevoked }, { signal }),
  })

  const createKeyMutation = useMutation({
    mutationFn: ({
      projectId: targetProjectId,
      name,
      key_type,
    }: {
      readonly projectId: number
      readonly name: string
      readonly key_type: ApiKeyType
    }) => api.createApiKey(targetProjectId, { name, key_type }),
    onSuccess: (record, variables) => {
      const targetProjectId = Number.isFinite(record.project_id)
        ? record.project_id
        : variables.projectId
      void queryClient.invalidateQueries({
        queryKey: ['project', targetProjectId, 'keys'],
      })
      if (mountedRef.current && targetProjectId === projectId) {
        setCreatedKey(record)
        setKeyServerError(null)
      }
    },
    onError: (err, variables) => {
      if (mountedRef.current && variables.projectId === projectId) {
        setKeyServerError(extractErrorMessage(err, 'Failed to create API key'))
      }
    },
  })

  const revokeKeyMutation = useMutation({
    mutationFn: ({
      projectId: targetProjectId,
      keyId,
    }: {
      readonly projectId: number
      readonly keyId: number
    }) => api.revokeApiKey(targetProjectId, keyId),
    onSuccess: (_data, variables) => {
      void queryClient.invalidateQueries({
        queryKey: ['project', variables.projectId, 'keys'],
      })
    },
  })

  const apiKeyForm = useForm({
    defaultValues: {
      name: '',
      keyType: 'public' as ApiKeyType,
    },
    onSubmit: async ({ value }) => {
      if (mountedRef.current) {
        setKeyServerError(null)
      }
      const payload = {
        name: value.name.trim(),
        key_type: value.keyType,
      }
      const check = validateApiKeyInput(payload)
      if (!check.valid) {
        const issues: Record<string, string> = {}
        for (const issue of check.errors) {
          issues[issue.field] ??= issue.message
        }
        if (mountedRef.current) {
          setKeyErrors(issues)
        }
        return
      }
      if (mountedRef.current) {
        setKeyErrors({})
      }
      try {
        await createKeyMutation.mutateAsync({
          projectId,
          ...payload,
        })
        if (mountedRef.current) {
          apiKeyForm.reset()
        }
      } catch {
        // Error surfaced via createKeyMutation.onError / keyServerError
      }
    },
  })

  const keyColumns = useMemo(
    () =>
      keyColumnHelper.columns([
        keyColumnHelper.accessor('name', {
          header: 'Name',
          cell: (info) => (
            <span className="font-medium" style={{ color: 'var(--text-primary)' }}>
              {info.getValue()}
            </span>
          ),
        }),
        keyColumnHelper.accessor('key_type', {
          header: 'Type',
          cell: (info) => {
            const type = info.getValue()
            const tone = type === 'admin' ? 'warning' : type === 'mcp' ? 'info' : 'accent'
            return <Badge tone={tone}>{type}</Badge>
          },
        }),
        keyColumnHelper.display({
          id: 'key_mask',
          header: 'Key Preview',
          enableSorting: false,
          cell: ({ row }) => (
            <code className="font-mono text-xs" style={{ color: 'var(--text-secondary)' }}>
              {row.original.key_prefix}…{row.original.key_last4}
            </code>
          ),
        }),
        keyColumnHelper.accessor('created_at', {
          header: 'Created',
          cell: (info) => (
            <span className="font-mono text-xs" style={{ color: 'var(--text-secondary)' }}>
              {info.getValue()}
            </span>
          ),
        }),
        keyColumnHelper.accessor('last_used_at', {
          header: 'Last Used',
          cell: (info) => (
            <span className="font-mono text-xs" style={{ color: 'var(--text-muted)' }}>
              {info.getValue() ?? 'Never'}
            </span>
          ),
        }),
        keyColumnHelper.display({
          id: 'status',
          header: 'Status',
          enableSorting: false,
          cell: ({ row }) =>
            row.original.revoked_at !== undefined ? (
              <Badge tone="danger">Revoked</Badge>
            ) : (
              <Badge tone="success">Active</Badge>
            ),
        }),
        keyColumnHelper.display({
          id: 'actions',
          header: 'Actions',
          enableSorting: false,
          cell: ({ row }) =>
            row.original.revoked_at !== undefined ? (
              <span className="text-xs" style={{ color: 'var(--text-muted)' }}>
                —
              </span>
            ) : (
              <Button
                size="sm"
                variant="danger"
                loading={
                  revokeKeyMutation.isPending &&
                  revokeKeyMutation.variables?.projectId === projectId &&
                  revokeKeyMutation.variables?.keyId === row.original.id
                }
                onClick={() => {
                  revokeKeyMutation.mutate({ projectId, keyId: row.original.id })
                }}
              >
                Revoke
              </Button>
            ),
        }),
      ]),
    [projectId, revokeKeyMutation],
  )

  return (
    <Card
      title="API Keys"
      subtitle={`Manage credentials scoped to ${project.name}`}
      actions={
        <label className="inline-flex cursor-pointer items-center gap-2 text-xs">
          <input
            type="checkbox"
            checked={includeRevoked}
            onChange={(event) => setIncludeRevoked(event.target.checked)}
          />
          <span style={{ color: 'var(--text-secondary)' }}>Include revoked keys</span>
        </label>
      }
    >
      <div className="space-y-5">
        {createdKey !== null && createdKey.project_id === projectId ? (
          <div
            role="status"
            className="rounded-xl p-4"
            style={{
              backgroundColor: 'var(--warning-soft)',
              border: '1px solid var(--warning-border)',
              color: 'var(--warning-fg)',
            }}
          >
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="space-y-1">
                <div className="text-sm font-semibold">
                  New {createdKey.key_type.toUpperCase()} API Key Created: {createdKey.name}
                </div>
                <p className="text-xs opacity-90">
                  Copy this secret key now — for your security, it will never be shown again once
                  dismissed.
                </p>
              </div>
              <Button size="sm" variant="secondary" onClick={() => setCreatedKey(null)}>
                Dismiss
              </Button>
            </div>
            <div
              className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-lg px-3 py-2"
              style={{
                backgroundColor: 'var(--bg-input)',
                border: '1px solid var(--border-default)',
              }}
            >
              <code
                data-testid="created-api-key-secret"
                className="break-all font-mono text-xs select-all"
                style={{ color: 'var(--text-primary)' }}
              >
                {createdKey.key}
              </code>
              <CopyButton text={createdKey.key} label="Copy Key" />
            </div>
          </div>
        ) : null}

        <form
          onSubmit={(event) => {
            event.preventDefault()
            event.stopPropagation()
            void apiKeyForm.handleSubmit()
          }}
          className="rounded-xl p-4"
          style={{
            backgroundColor: 'var(--bg-elevated)',
            border: '1px solid var(--border-subtle)',
          }}
          noValidate
        >
          <div
            className="mb-3 text-xs font-semibold uppercase tracking-wide"
            style={{ color: 'var(--text-muted)' }}
          >
            Generate New Key
          </div>

          {keyServerError !== null ? (
            <div className="mb-3">
              <ErrorBanner title="Key creation failed" message={keyServerError} />
            </div>
          ) : null}

          <div className="grid grid-cols-1 gap-3 md:grid-cols-12">
            <div className="md:col-span-5">
              <apiKeyForm.Field name="name">
                {(field) => (
                  <FieldLabel
                    htmlFor="apikey-name"
                    label="Key Name"
                    required
                    error={keyErrors['name']}
                  >
                    <input
                      id="apikey-name"
                      type="text"
                      placeholder="Web Production SDK"
                      className="rt-input w-full"
                      value={field.state.value}
                      onChange={(event) => field.handleChange(event.target.value)}
                    />
                  </FieldLabel>
                )}
              </apiKeyForm.Field>
            </div>

            <div className="md:col-span-5">
              <apiKeyForm.Field name="keyType">
                {(field) => (
                  <FieldLabel
                    htmlFor="apikey-type"
                    label="Key Scope"
                    hint={API_KEY_TYPE_INFO[field.state.value].description}
                    error={keyErrors['key_type']}
                  >
                    <select
                      id="apikey-type"
                      className="rt-input w-full"
                      value={field.state.value}
                      onChange={(event) =>
                        field.handleChange(event.target.value as ApiKeyType)
                      }
                    >
                      {(['public', 'admin', 'mcp'] as const).map((type) => (
                        <option key={type} value={type}>
                          {API_KEY_TYPE_INFO[type].label} ({API_KEY_TYPE_INFO[type].prefix})
                        </option>
                      ))}
                    </select>
                  </FieldLabel>
                )}
              </apiKeyForm.Field>
            </div>

            <div className="flex items-end md:col-span-2">
              <apiKeyForm.Subscribe selector={(state) => state.isSubmitting}>
                {(isSubmitting) => (
                  <Button
                    type="submit"
                    variant="primary"
                    loading={isSubmitting || createKeyMutation.isPending}
                    className="w-full"
                  >
                    Create Key
                  </Button>
                )}
              </apiKeyForm.Subscribe>
            </div>
          </div>
        </form>

        {revokeKeyMutation.isError && revokeKeyMutation.variables?.projectId === projectId ? (
          <ErrorBanner title="Failed to revoke key" error={revokeKeyMutation.error} />
        ) : null}

        {keysQuery.isPending ? (
          <LoadingState label="Loading API keys…" compact />
        ) : keysQuery.isError ? (
          <ErrorBanner
            title="Failed to load API keys"
            error={keysQuery.error}
            onRetry={() => void keysQuery.refetch()}
          />
        ) : (
          <DataTable
            data={keysQuery.data.keys}
            columns={keyColumns}
            getRowId={(row) => String(row.id)}
            emptyTitle="No API keys created yet"
            emptyDescription="Create a public key (rat_pk_*) to instrument your web or mobile app."
          />
        )}
      </div>
    </Card>
  )
}
