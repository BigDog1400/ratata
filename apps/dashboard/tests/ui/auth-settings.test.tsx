// @vitest-environment jsdom
import { StrictMode, act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createMemoryHistory } from '@tanstack/react-router'
import { ApiError } from '../../src/api'
import type { ApiKeyRecord, CreatedApiKeyRecord, ProjectRecord } from '../../src/api'
import { CopyButton } from '../../src/components'
import { DashboardApp } from '../../src/components/dashboard-app'
import { createDashboardQueryClient } from '../../src/state'
import {
  DEFAULT_AUTH_ME,
  DEFAULT_PROJECT,
  clickElement,
  createMockApiClient,
  findButtonByText,
  mountDashboard,
  setInputValue,
  setSelectValue,
  submitForm,
  waitFor,
} from './test-utils'
import type { MountedDashboard } from './test-utils'

describe('Auth, Project Shell & Settings UI', () => {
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

  it('completes first-run admin setup with client validation and transitions into dashboard', async () => {
    let setupDone = false
    const setupAdmin = vi.fn(async (input) => {
      setupDone = true
      return {
        user: { id: 1, email: input.email, name: input.name ?? null, role: 'owner' },
      }
    })
    const client = createMockApiClient({
      getAuthStatus: vi.fn(async () => ({ setup_required: !setupDone })),
      setupAdmin,
    })

    mounted = await mountDashboard({ client, initialPath: '/overview' })

    await waitFor(() => {
      expect(mounted!.container.textContent).toContain('Create Administrator Account')
    })

    const emailInput = mounted.container.querySelector('#setup-email') as HTMLInputElement
    const pwInput = mounted.container.querySelector('#setup-password') as HTMLInputElement
    const confirmInput = mounted.container.querySelector('#setup-confirm-password') as HTMLInputElement
    const form = mounted.container.querySelector('form') as HTMLFormElement

    // Validation catches mismatch before calling API
    await setInputValue(emailInput, 'founder@acme.io')
    await setInputValue(pwInput, 'supersecret123')
    await setInputValue(confirmInput, 'different123')
    await submitForm(form)

    await waitFor(() => {
      expect(mounted!.container.textContent).toContain('Passwords must match')
    })
    expect(setupAdmin).not.toHaveBeenCalled()

    // Valid setup succeeds and enters dashboard
    await setInputValue(confirmInput, 'supersecret123')
    await submitForm(form)

    await waitFor(() => {
      expect(setupAdmin).toHaveBeenCalledWith({
        email: 'founder@acme.io',
        password: 'supersecret123',
      })
      expect(mounted!.container.textContent).toContain('Daily Active Users')
      expect(mounted!.container.textContent).toContain('founder@acme.io')
    })
  })

  it('handles login from 401 getMe and clears QueryClient cache cleanly on logout', async () => {
    let authed = false
    const login = vi.fn(async (input) => {
      authed = true
      return {
        user: { id: 1, email: input.email, name: 'Admin', role: 'owner' },
      }
    })
    const logout = vi.fn(async () => {
      authed = false
      return { ok: true }
    })
    const client = createMockApiClient({
      getMe: vi.fn(async () => {
        if (!authed) {
          throw new ApiError({ status: 401, code: 'unauthorized', message: 'Not logged in' })
        }
        return DEFAULT_AUTH_ME
      }),
      login,
      logout,
    })

    const testQueryClient = createDashboardQueryClient()
    mounted = await mountDashboard({
      client,
      initialPath: '/overview',
      queryClient: testQueryClient,
    })

    await waitFor(() => {
      expect(mounted!.container.textContent).toContain('Sign in to Ratata')
    })

    const emailInput = mounted.container.querySelector('#login-email') as HTMLInputElement
    const pwInput = mounted.container.querySelector('#login-password') as HTMLInputElement
    const form = mounted.container.querySelector('form') as HTMLFormElement

    await setInputValue(emailInput, 'admin@acme.test')
    await setInputValue(pwInput, 'correct-password')
    await submitForm(form)

    await waitFor(() => {
      expect(login).toHaveBeenCalledWith({
        email: 'admin@acme.test',
        password: 'correct-password',
      })
      expect(mounted!.container.textContent).toContain('Total Events')
    })

    const clearSpy = vi.spyOn(testQueryClient, 'clear')
    expect(
      testQueryClient.getQueryCache().getAll().some((q) => q.state.data !== undefined),
    ).toBe(true)

    const logoutBtn = findButtonByText(mounted.container, 'Logout')
    await clickElement(logoutBtn)

    await waitFor(() => {
      expect(logout).toHaveBeenCalledTimes(1)
      expect(clearSpy).toHaveBeenCalledTimes(1)
      expect(mounted!.container.textContent).toContain('Sign in to Ratata')
      expect(
        testQueryClient.getQueryCache().getAll().every((q) => q.state.data === undefined),
      ).toBe(true)
    })
  })

  it('redirects back to Login when a protected API query returns 401 Unauthorized', async () => {
    const client = createMockApiClient({
      getOverview: vi.fn(async () => {
        throw new ApiError({ status: 401, code: 'unauthorized', message: 'Session expired' })
      }),
    })

    mounted = await mountDashboard({ client, initialPath: '/overview' })

    await waitFor(() => {
      expect(mounted!.container.textContent).toContain('Sign in to Ratata')
    })
  })

  it('shows zero-project onboarding on analytics routes, allows /settings, and creates + switches projects', async () => {
    const projectStore: ProjectRecord[] = []
    const createProject = vi.fn(async (input) => {
      const created: ProjectRecord = {
        id: projectStore.length + 1,
        name: input.name,
        timezone: input.timezone ?? 'UTC',
        retention_days: input.retention_days ?? 90,
        replay_ttl_days: input.replay_ttl_days ?? 7,
        created_at: '2026-06-01T00:00:00Z',
        updated_at: '2026-06-01T00:00:00Z',
      }
      projectStore.push(created)
      return created
    })
    const client = createMockApiClient({
      listProjects: vi.fn(async () => ({ projects: [...projectStore] })),
      createProject,
    })

    mounted = await mountDashboard({ client, initialPath: '/overview' })

    await waitFor(() => {
      expect(mounted!.container.textContent).toContain('create your first project')
    })

    // Open New Project modal and create first project
    const newProjectBtn = findButtonByText(mounted.container, '+ Create First Project')
    await clickElement(newProjectBtn)

    const nameInput = mounted.container.querySelector('#modal-project-name') as HTMLInputElement
    expect(nameInput).not.toBeNull()
    await setInputValue(nameInput, 'Mobile iOS & Android')
    const modalForm = nameInput.closest('form') as HTMLFormElement
    await submitForm(modalForm)

    await waitFor(() => {
      expect(createProject).toHaveBeenCalledWith({
        name: 'Mobile iOS & Android',
        timezone: 'UTC',
        retention_days: 90,
        replay_ttl_days: 7,
      })
      expect(mounted!.container.textContent).toContain('Daily Active Users')
    })

    const switcher = mounted.container.querySelector('#project-switcher') as HTMLSelectElement
    expect(switcher.value).toBe('1')
  })

  it('keeps /settings reachable when authenticated with zero projects', async () => {
    const client = createMockApiClient({
      listProjects: vi.fn(async () => ({ projects: [] })),
    })

    mounted = await mountDashboard({ client, initialPath: '/settings' })

    await waitFor(() => {
      expect(mounted!.container.textContent).toContain('Settings & API Keys')
      expect(mounted!.container.textContent).toContain('Create New Project')
      expect(mounted!.container.textContent).not.toContain('Welcome to Ratata — create your first project')
    })
  })

  it('switches active project via project switcher and toggles dark/light theme', async () => {
    const secondProject: ProjectRecord = {
      ...DEFAULT_PROJECT,
      id: 2,
      name: 'Beta Project',
    }
    const getOverview = vi.fn(async (projectId: number) => ({
      from: '2026-05-01',
      to: '2026-05-30',
      total_events: projectId === 2 ? 9_999 : 1_234,
      total_persons: 100,
      total_groups: 5,
      dau: projectId === 2 ? 777 : 111,
      wau: 500,
      mau: 1000,
      dau_series: [],
      top_events: [],
    }))
    const client = createMockApiClient({
      listProjects: vi.fn(async () => ({ projects: [DEFAULT_PROJECT, secondProject] })),
      getOverview,
    })

    mounted = await mountDashboard({ client, initialPath: '/overview' })

    await waitFor(() => {
      expect(mounted!.container.textContent).toContain('111')
    })

    const switcher = mounted.container.querySelector('#project-switcher') as HTMLSelectElement
    await setSelectValue(switcher, '2')

    await waitFor(() => {
      expect(getOverview).toHaveBeenCalledWith(2, expect.anything(), expect.anything())
      expect(mounted!.container.textContent).toContain('777')
    })

    // Theme toggle switches data-theme
    expect(document.documentElement.dataset.theme).toBe('dark')
    const themeBtn = mounted.container.querySelector(
      'button[aria-label="Toggle color theme"]',
    ) as HTMLButtonElement
    await clickElement(themeBtn)
    expect(document.documentElement.dataset.theme).toBe('light')
  })

  it('creates public/admin/mcp API keys with copy-once secret display, dismissal, and revocation', async () => {
    const keys: ApiKeyRecord[] = [
      {
        id: 1,
        project_id: 1,
        key_type: 'public',
        name: 'Existing Web Key',
        key_prefix: 'rat_pk_',
        key_last4: 'abcd',
        created_at: '2026-05-01T00:00:00Z',
      },
    ]

    const createApiKey = vi.fn(async (_projectId: number, input: { readonly name: string; readonly key_type: 'public' | 'admin' | 'mcp' }) => {
      const prefix =
        input.key_type === 'admin'
          ? 'rat_sk_'
          : input.key_type === 'mcp'
            ? 'rat_mcp_'
            : 'rat_pk_'
      const id = keys.length + 10
      const secret = `${prefix}one_time_secret_${id}`
      keys.push({
        id,
        project_id: 1,
        key_type: input.key_type,
        name: input.name,
        key_prefix: prefix,
        key_last4: String(id).padStart(4, '0'),
        created_at: '2026-06-01T00:00:00Z',
      })
      return {
        id,
        project_id: 1,
        key_type: input.key_type,
        name: input.name,
        key_prefix: prefix,
        key_last4: String(id).padStart(4, '0'),
        key: secret,
        created_at: '2026-06-01T00:00:00Z',
      }
    })

    const revokeApiKey = vi.fn(async (_projectId: number, keyId: number) => {
      const idx = keys.findIndex((k) => k.id === keyId)
      if (idx >= 0) {
        keys[idx] = { ...keys[idx]!, revoked_at: '2026-06-02T00:00:00Z' }
      }
      return { deleted: true }
    })

    const client = createMockApiClient({
      listApiKeys: vi.fn(async (_projectId, params) => ({
        keys:
          params?.include_revoked === true
            ? [...keys]
            : keys.filter((k) => k.revoked_at === undefined),
      })),
      createApiKey,
      revokeApiKey,
    })

    mounted = await mountDashboard({ client, initialPath: '/settings' })

    await waitFor(() => {
      expect(mounted!.container.textContent).toContain('Settings & API Keys')
      expect(mounted!.container.textContent).toContain('Existing Web Key')
    })

    // Create an MCP key and verify copy-once secret banner
    const keyNameInput = mounted.container.querySelector('#apikey-name') as HTMLInputElement
    const keyTypeSelect = mounted.container.querySelector('#apikey-type') as HTMLSelectElement
    await setInputValue(keyNameInput, 'Claude MCP Agent')
    await setSelectValue(keyTypeSelect, 'mcp')
    const keyForm = keyNameInput.closest('form') as HTMLFormElement
    await submitForm(keyForm)

    await waitFor(() => {
      expect(createApiKey).toHaveBeenCalledWith(1, {
        name: 'Claude MCP Agent',
        key_type: 'mcp',
      })
      const secretEl = mounted!.container.querySelector('[data-testid="created-api-key-secret"]')
      expect(secretEl?.textContent).toBe('rat_mcp_one_time_secret_11')
      expect(mounted!.container.textContent).toContain('never be shown again')
    })

    // Dismissing hides the one-time secret
    const dismissBtn = findButtonByText(mounted.container, 'Dismiss')
    await clickElement(dismissBtn)
    expect(mounted.container.querySelector('[data-testid="created-api-key-secret"]')).toBeNull()

    // Revoke key
    const revokeBtn = findButtonByText(mounted.container, 'Revoke')
    await clickElement(revokeBtn)

    await waitFor(() => {
      expect(revokeApiKey).toHaveBeenCalledWith(1, 1)
    })
  })

  it('FIX-2: retryAuth refetches /api/auth/me after a transient 500 error and recovers into Overview', async () => {
    let meCalls = 0
    const getAuthStatus = vi.fn(async () => ({ setup_required: false }))
    const getMe = vi.fn(async () => {
      meCalls += 1
      if (meCalls === 1) {
        throw new ApiError({ status: 500, code: 'internal_error', message: 'Transient getMe 500' })
      }
      return DEFAULT_AUTH_ME
    })
    const client = createMockApiClient({ getAuthStatus, getMe })

    mounted = await mountDashboard({ client, initialPath: '/overview' })

    await waitFor(() => {
      expect(mounted!.container.textContent).toContain('Transient getMe 500')
    })
    expect(meCalls).toBe(1)

    const retryBtn = findButtonByText(mounted.container, 'Retry')
    await clickElement(retryBtn)

    await waitFor(() => {
      expect(meCalls).toBeGreaterThanOrEqual(2)
      expect(mounted!.container.textContent).toContain('Daily Active Users')
    })
  })

  it('FIX-3: createProject returning ApiError(401) triggers immediate Login recovery', async () => {
    const client = createMockApiClient({
      listProjects: vi.fn(async () => ({ projects: [] })),
      createProject: vi.fn(async () => {
        throw new ApiError({ status: 401, code: 'unauthorized', message: 'Session expired' })
      }),
    })

    mounted = await mountDashboard({ client, initialPath: '/overview' })

    await waitFor(() => {
      expect(mounted!.container.textContent).toContain('create your first project')
    })

    // FIX-14: verify zero nested <button> inside <a> in zero-project onboarding
    expect(mounted.container.querySelectorAll('a button')).toHaveLength(0)

    await clickElement(findButtonByText(mounted.container, '+ Create First Project'))
    const nameInput = mounted.container.querySelector('#modal-project-name') as HTMLInputElement
    await setInputValue(nameInput, 'Expired Session Project')
    await submitForm(nameInput.closest('form') as HTMLFormElement)

    await waitFor(() => {
      expect(mounted!.container.textContent).toContain('Sign in to Ratata')
    })
  })

  it('FIX-5 & FIX-6: Settings API key error emits zero unhandled rejections and project switch clears copy-once secret', async () => {
    const secondProject: ProjectRecord = { ...DEFAULT_PROJECT, id: 2, name: 'Project Two' }
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason)
    }
    process.on('unhandledRejection', onUnhandled)

    let call = 0
    const createApiKey = vi.fn(async (projectId: number, input: { readonly name: string; readonly key_type: 'public' | 'admin' | 'mcp' }) => {
      call += 1
      if (call === 1) {
        throw new ApiError({ status: 500, code: 'internal_error', message: 'Key creation failed' })
      }
      return {
        id: 99,
        project_id: projectId,
        key_type: input.key_type,
        name: input.name,
        key_prefix: 'rat_pk_',
        key_last4: '9999',
        key: 'rat_pk_project_one_secret',
        created_at: '2026-06-01T00:00:00Z',
      }
    })

    const client = createMockApiClient({
      listProjects: vi.fn(async () => ({ projects: [DEFAULT_PROJECT, secondProject] })),
      listApiKeys: vi.fn(async () => ({ keys: [] })),
      createApiKey,
    })

    try {
      mounted = await mountDashboard({ client, initialPath: '/settings' })

      await waitFor(() => {
        expect(mounted!.container.textContent).toContain('Settings & API Keys')
        expect(mounted!.container.querySelector('#apikey-name')).not.toBeNull()
      })

      const keyNameInput = mounted.container.querySelector('#apikey-name') as HTMLInputElement
      const keyForm = keyNameInput.closest('form') as HTMLFormElement
      await setInputValue(keyNameInput, 'Broken Key')
      await submitForm(keyForm)

      await waitFor(() => {
        expect(mounted!.container.textContent).toContain('Key creation failed')
      })
      await new Promise((resolve) => setTimeout(resolve, 25))
      expect(unhandled).toHaveLength(0)

      // Second submit succeeds and shows secret for Project 1
      await setInputValue(keyNameInput, 'P1 Secret Key')
      await submitForm(keyForm)
      await waitFor(() => {
        expect(
          mounted!.container.querySelector('[data-testid="created-api-key-secret"]')?.textContent,
        ).toBe('rat_pk_project_one_secret')
      })

      // Switch to Project 2 -> one-time secret banner MUST clear immediately
      const switcher = mounted.container.querySelector('#project-switcher') as HTMLSelectElement
      await setSelectValue(switcher, '2')

      await waitFor(() => {
        expect(mounted!.container.querySelector('[data-testid="created-api-key-secret"]')).toBeNull()
        expect(mounted!.container.textContent).not.toContain('rat_pk_project_one_secret')
      })
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })

  it('FIX-14: CopyButton reports Copy failed when clipboard and execCommand fail, and Copied! on success', async () => {
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    const originalClipboard = navigator.clipboard
    const originalExecCommand = document.execCommand

    try {
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: {
          writeText: vi.fn(async () => {
            throw new Error('Clipboard denied')
          }),
        },
      })
      document.execCommand = vi.fn(() => false)

      await act(async () => {
        root.render(<CopyButton text="rat_sk_secret" />)
      })

      const btn = host.querySelector('button')!
      expect(btn.textContent).toBe('Copy')

      await clickElement(btn)
      await waitFor(() => {
        expect(btn.textContent).toBe('Copy failed')
      })

      // When clipboard succeeds, reports Copied!
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: {
          writeText: vi.fn(async () => undefined),
        },
      })
      await clickElement(btn)
      await waitFor(() => {
        expect(btn.textContent).toBe('Copied!')
      })
    } finally {
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: originalClipboard,
      })
      document.execCommand = originalExecCommand
      await act(async () => {
        root.unmount()
      })
      host.remove()
    }
  })

  it('FIX-B (N1): In-flight createApiKey resolving or rejecting after switching projects never leaks secret or error into Project 2 and invalidates Project 1 keys', async () => {
    const projectTwo: ProjectRecord = { ...DEFAULT_PROJECT, id: 2, name: 'Beta Staging' }
    const listCallsByProject = new Map<number, number>()
    const listApiKeys = vi.fn(async (projectId: number) => {
      listCallsByProject.set(projectId, (listCallsByProject.get(projectId) ?? 0) + 1)
      return { keys: [] }
    })

    let resolvePendingKey: ((record: CreatedApiKeyRecord) => void) | null = null
    let rejectPendingKey: ((err: Error) => void) | null = null
    let createCall = 0
    const createApiKey = vi.fn(
      (_projectId: number, _input: { readonly name: string; readonly key_type: 'public' | 'admin' | 'mcp' }) => {
        createCall += 1
        if (createCall === 1) {
          return new Promise<CreatedApiKeyRecord>((resolve) => {
            resolvePendingKey = resolve
          })
        }
        return new Promise<CreatedApiKeyRecord>((_resolve, reject) => {
          rejectPendingKey = reject
        })
      },
    )

    const client = createMockApiClient({
      listProjects: vi.fn(async () => ({ projects: [DEFAULT_PROJECT, projectTwo] })),
      listApiKeys,
      createApiKey,
    })

    mounted = await mountDashboard({ client, initialPath: '/settings' })
    await waitFor(() => {
      expect(mounted!.container.textContent).toContain(`Manage credentials scoped to ${DEFAULT_PROJECT.name}`)
    })

    const keyNameInput = mounted.container.querySelector('#apikey-name') as HTMLInputElement
    const keyTypeSelect = mounted.container.querySelector('#apikey-type') as HTMLSelectElement
    const keyForm = keyNameInput.closest('form') as HTMLFormElement
    await setInputValue(keyNameInput, 'Prod Admin Secret')
    await setSelectValue(keyTypeSelect, 'admin')
    await submitForm(keyForm)

    await waitFor(() => {
      expect(createApiKey).toHaveBeenCalledTimes(1)
      expect(createApiKey).toHaveBeenCalledWith(1, { name: 'Prod Admin Secret', key_type: 'admin' })
      expect(resolvePendingKey).not.toBeNull()
    })

    // Switch to Project 2 while Project 1's createApiKey is still in flight
    const switcher = mounted.container.querySelector('#project-switcher') as HTMLSelectElement
    await setSelectValue(switcher, '2')
    await waitFor(() => {
      expect(mounted!.container.textContent).toContain('Manage credentials scoped to Beta Staging')
      expect(listCallsByProject.get(2) ?? 0).toBeGreaterThanOrEqual(1)
    })
    const proj2CallsBeforeResolve = listCallsByProject.get(2) ?? 0
    const proj1CallsBeforeResolve = listCallsByProject.get(1) ?? 0

    // Resolve Project 1's in-flight key creation while Project 2 is active
    await act(async () => {
      resolvePendingKey!({
        id: 77,
        project_id: 1,
        key_type: 'admin',
        name: 'Prod Admin Secret',
        key_prefix: 'rat_sk_',
        key_last4: '7777',
        key: 'rat_sk_PROJ1_SECRET_MUST_NOT_LEAK_INTO_PROJ2',
        created_at: '2026-06-01T00:00:00Z',
      })
      await Promise.resolve()
    })
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25))
    })

    // Project 1's secret MUST NOT appear in Project 2, and Project 2's cache MUST NOT be invalidated
    expect(mounted.container.querySelector('[data-testid="created-api-key-secret"]')).toBeNull()
    expect(mounted.container.textContent).not.toContain('rat_sk_PROJ1_SECRET_MUST_NOT_LEAK_INTO_PROJ2')
    expect(listCallsByProject.get(2)).toBe(proj2CallsBeforeResolve)

    // Switching back to Project 1 MUST refetch because Project 1's key cache WAS invalidated
    await setSelectValue(switcher, '1')
    await waitFor(() => {
      expect(listCallsByProject.get(1) ?? 0).toBeGreaterThan(proj1CallsBeforeResolve)
    })

    // In-flight error from Project 1 rejecting after switching to Project 2 MUST NOT show in Project 2
    await setInputValue(mounted.container.querySelector('#apikey-name') as HTMLInputElement, 'Failing P1 Key')
    await submitForm(mounted.container.querySelector('#apikey-name')!.closest('form') as HTMLFormElement)
    await waitFor(() => {
      expect(rejectPendingKey).not.toBeNull()
    })
    await setSelectValue(switcher, '2')
    await waitFor(() => {
      expect(mounted!.container.textContent).toContain('Manage credentials scoped to Beta Staging')
    })
    await act(async () => {
      rejectPendingKey!(new ApiError({ status: 500, code: 'err', message: 'Proj1 delayed failure' }))
      await Promise.resolve()
    })
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25))
    })
    expect(mounted.container.textContent).not.toContain('Proj1 delayed failure')
  })

  it('FIX-C (N2): CopyButton leaves 0 textarea nodes in document.body when clipboard.writeText and execCommand both throw, and guards unmount', async () => {
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    const originalClipboard = navigator.clipboard
    const originalExecCommand = document.execCommand

    try {
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: {
          writeText: vi.fn(async () => {
            throw new Error('Clipboard blocked')
          }),
        },
      })
      document.execCommand = vi.fn(() => {
        throw new Error('execCommand blocked by policy')
      })

      await act(async () => {
        root.render(<CopyButton text="rat_sk_SECRET_MUST_NOT_LEAK_IN_DOM" label="Copy Key" />)
      })

      const btn = host.querySelector('button')!
      await clickElement(btn)
      await waitFor(() => {
        expect(btn.textContent).toBe('Copy failed')
      })

      // ZERO <textarea> nodes containing secrets may remain attached to document.body
      expect(document.body.querySelectorAll('textarea')).toHaveLength(0)

      // Unmount while clipboard.writeText is pending -> rejecting after unmount must not touch DOM or throw
      let rejectPendingCopy: ((err: Error) => void) | null = null
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: {
          writeText: vi.fn(
            () =>
              new Promise<void>((_resolve, reject) => {
                rejectPendingCopy = reject
              }),
          ),
        },
      })

      await clickElement(btn)
      await waitFor(() => {
        expect(rejectPendingCopy).not.toBeNull()
      })
      await act(async () => {
        root.unmount()
      })
      await act(async () => {
        rejectPendingCopy!(new Error('Late rejection after unmount'))
        await Promise.resolve()
      })
      expect(document.body.querySelectorAll('textarea')).toHaveLength(0)
    } finally {
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: originalClipboard,
      })
      document.execCommand = originalExecCommand
      host.remove()
    }
  })

  it('FIX-P1 (ProjectCreateModal): Clears stale validation/server errors on reopen, guards in-flight resolve/reject races, and closes cleanly under StrictMode', async () => {
    const projectStore: ProjectRecord[] = [DEFAULT_PROJECT]
    let resolveSlowCreate: ((project: ProjectRecord) => void) | null = null
    let rejectSlowCreate: ((err: Error) => void) | null = null
    let createCall = 0

    const createProject = vi.fn(
      (input: { readonly name: string; readonly timezone?: string; readonly retention_days?: number; readonly replay_ttl_days?: number }) => {
        createCall += 1
        if (createCall === 1) {
          return Promise.reject(
            new ApiError({
              status: 500,
              code: 'internal_error',
              message: 'Immediate Server Create Boom',
            }),
          )
        }
        if (createCall === 2) {
          return new Promise<ProjectRecord>((resolve) => {
            resolveSlowCreate = (created) => {
              projectStore.push(created)
              resolve(created)
            }
          })
        }
        return new Promise<ProjectRecord>((_resolve, reject) => {
          rejectSlowCreate = reject
        })
      },
    )

    const client = createMockApiClient({
      listProjects: vi.fn(async () => ({ projects: [...projectStore] })),
      createProject,
    })

    mounted = await mountDashboard({ client, initialPath: '/overview' })
    await waitFor(() => {
      expect(mounted!.container.textContent).toContain('Daily Active Users')
    })

    // (1) Client validation error clears across Cancel -> reopen
    await clickElement(findButtonByText(mounted.container, '+ New Project'))
    await waitFor(() => {
      expect(mounted!.container.querySelector('[role="dialog"]')).not.toBeNull()
    })
    await submitForm(mounted.container.querySelector('[role="dialog"] form') as HTMLFormElement)
    await waitFor(() => {
      expect(mounted!.container.querySelector('[role="dialog"]')?.textContent).toContain(
        'Project name must be 1..=128 characters',
      )
    })
    expect(createProject).toHaveBeenCalledTimes(0)

    await clickElement(findButtonByText(mounted.container.querySelector('[role="dialog"]')!, 'Cancel'))
    await waitFor(() => {
      expect(mounted!.container.querySelector('[role="dialog"]')).toBeNull()
    })

    await clickElement(findButtonByText(mounted.container, '+ New Project'))
    await waitFor(() => {
      expect(mounted!.container.querySelector('#modal-project-name')).not.toBeNull()
    })
    expect((mounted.container.querySelector('#modal-project-name') as HTMLInputElement).value).toBe('')
    expect(mounted.container.querySelector('[role="dialog"]')?.textContent).not.toContain(
      'Project name must be 1..=128 characters',
    )

    // (2) Server error clears across Cancel -> reopen
    await setInputValue(
      mounted.container.querySelector('#modal-project-name') as HTMLInputElement,
      'Failing Server Project',
    )
    await submitForm(mounted.container.querySelector('[role="dialog"] form') as HTMLFormElement)
    await waitFor(() => {
      expect(createProject).toHaveBeenCalledTimes(1)
      expect(mounted!.container.querySelector('[role="dialog"]')?.textContent).toContain('Create failed')
      expect(mounted!.container.querySelector('[role="dialog"]')?.textContent).toContain(
        'Immediate Server Create Boom',
      )
    })

    await clickElement(findButtonByText(mounted.container.querySelector('[role="dialog"]')!, 'Cancel'))
    await waitFor(() => {
      expect(mounted!.container.querySelector('[role="dialog"]')).toBeNull()
    })

    await clickElement(findButtonByText(mounted.container, '+ New Project'))
    await waitFor(() => {
      expect(mounted!.container.querySelector('#modal-project-name')).not.toBeNull()
    })
    expect((mounted.container.querySelector('#modal-project-name') as HTMLInputElement).value).toBe('')
    expect(mounted.container.querySelector('[role="dialog"]')?.textContent).not.toContain('Create failed')
    expect(mounted.container.querySelector('[role="dialog"]')?.textContent).not.toContain(
      'Immediate Server Create Boom',
    )

    // (3) Slow createProject resolving after Cancel -> reopen MUST NOT close reopened modal or wipe draft
    await setInputValue(
      mounted.container.querySelector('#modal-project-name') as HTMLInputElement,
      'First Slow Project',
    )
    await submitForm(mounted.container.querySelector('[role="dialog"] form') as HTMLFormElement)
    await waitFor(() => {
      expect(createProject).toHaveBeenCalledTimes(2)
      expect(resolveSlowCreate).not.toBeNull()
    })

    await clickElement(findButtonByText(mounted.container.querySelector('[role="dialog"]')!, 'Cancel'))
    await waitFor(() => {
      expect(mounted!.container.querySelector('[role="dialog"]')).toBeNull()
    })

    await clickElement(findButtonByText(mounted.container, '+ New Project'))
    await waitFor(() => {
      expect(mounted!.container.querySelector('#modal-project-name')).not.toBeNull()
    })
    expect((mounted.container.querySelector('#modal-project-name') as HTMLInputElement).value).toBe('')

    await setInputValue(
      mounted.container.querySelector('#modal-project-name') as HTMLInputElement,
      'Second Fresh Draft',
    )

    await act(async () => {
      resolveSlowCreate!({
        id: 2,
        name: 'First Slow Project',
        timezone: 'UTC',
        retention_days: 90,
        replay_ttl_days: 7,
        created_at: '2026-06-01T00:00:00Z',
        updated_at: '2026-06-01T00:00:00Z',
      })
      await Promise.resolve()
    })

    await waitFor(() => {
      const switcher = mounted!.container.querySelector('#project-switcher') as HTMLSelectElement
      expect(switcher.textContent).toContain('First Slow Project')
    })

    expect(mounted.container.querySelector('[role="dialog"]')).not.toBeNull()
    expect((mounted.container.querySelector('#modal-project-name') as HTMLInputElement).value).toBe(
      'Second Fresh Draft',
    )

    // (4) Slow createProject rejecting after Cancel -> reopen MUST NOT inject stale error or wipe draft
    await setInputValue(
      mounted.container.querySelector('#modal-project-name') as HTMLInputElement,
      'Slow Reject Project',
    )
    await submitForm(mounted.container.querySelector('[role="dialog"] form') as HTMLFormElement)
    await waitFor(() => {
      expect(createProject).toHaveBeenCalledTimes(3)
      expect(rejectSlowCreate).not.toBeNull()
    })

    await clickElement(findButtonByText(mounted.container.querySelector('[role="dialog"]')!, 'Cancel'))
    await waitFor(() => {
      expect(mounted!.container.querySelector('[role="dialog"]')).toBeNull()
    })

    await clickElement(findButtonByText(mounted.container, '+ New Project'))
    await waitFor(() => {
      expect(mounted!.container.querySelector('#modal-project-name')).not.toBeNull()
    })
    expect((mounted.container.querySelector('#modal-project-name') as HTMLInputElement).value).toBe('')

    await setInputValue(
      mounted.container.querySelector('#modal-project-name') as HTMLInputElement,
      'Third Clean Draft',
    )

    await act(async () => {
      rejectSlowCreate!(
        new ApiError({
          status: 500,
          code: 'internal_error',
          message: 'Stale Create Project Boom',
        }),
      )
      await Promise.resolve()
    })
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25))
    })

    const dialogAfterReject = mounted.container.querySelector('[role="dialog"]')
    expect(dialogAfterReject).not.toBeNull()
    expect(dialogAfterReject?.textContent).not.toContain('Create failed')
    expect(dialogAfterReject?.textContent).not.toContain('Stale Create Project Boom')
    expect((mounted.container.querySelector('#modal-project-name') as HTMLInputElement).value).toBe(
      'Third Clean Draft',
    )

    await mounted.unmount()
    mounted = null

    // (5) React <StrictMode> + New Project submission closes cleanly on success
    globalThis.localStorage.clear()
    const strictProjects: ProjectRecord[] = [DEFAULT_PROJECT]
    const strictCreateProject = vi.fn(
      async (input: {
        readonly name: string
        readonly timezone?: string
        readonly retention_days?: number
        readonly replay_ttl_days?: number
      }) => {
        const created: ProjectRecord = {
          id: 3,
          name: input.name,
          timezone: input.timezone ?? 'UTC',
          retention_days: input.retention_days ?? 90,
          replay_ttl_days: input.replay_ttl_days ?? 7,
          created_at: '2026-06-01T00:00:00Z',
          updated_at: '2026-06-01T00:00:00Z',
        }
        strictProjects.push(created)
        return created
      },
    )
    const strictClient = createMockApiClient({
      listProjects: vi.fn(async () => ({ projects: [...strictProjects] })),
      createProject: strictCreateProject,
    })

    const strictHost = document.createElement('div')
    document.body.appendChild(strictHost)
    const strictRoot = createRoot(strictHost)
    const strictHistory = createMemoryHistory({ initialEntries: ['/overview'] })
    try {
      await act(async () => {
        strictRoot.render(
          <StrictMode>
            <DashboardApp client={strictClient} history={strictHistory} />
          </StrictMode>,
        )
      })
      await waitFor(() => {
        expect(strictHost.textContent).toContain('Daily Active Users')
      })

      await clickElement(findButtonByText(strictHost, '+ New Project'))
      await waitFor(() => {
        expect(strictHost.querySelector('#modal-project-name')).not.toBeNull()
      })
      await setInputValue(
        strictHost.querySelector('#modal-project-name') as HTMLInputElement,
        'Strict Mode Project',
      )
      await submitForm(strictHost.querySelector('[role="dialog"] form') as HTMLFormElement)

      await waitFor(() => {
        expect(strictCreateProject).toHaveBeenCalledWith({
          name: 'Strict Mode Project',
          timezone: 'UTC',
          retention_days: 90,
          replay_ttl_days: 7,
        })
        expect(strictHost.querySelector('[role="dialog"]')).toBeNull()
        const switcher = strictHost.querySelector('#project-switcher') as HTMLSelectElement
        expect(switcher.value).toBe('3')
        expect(switcher.textContent).toContain('Strict Mode Project')
      })
    } finally {
      await act(async () => {
        strictRoot.unmount()
      })
      strictHost.remove()
    }
  })

  it('FIX-C2 (SettingsView): Switching projects mid-submit releases Create Key deadlock, resets draft & includeRevoked, isolates late P1 resolve/reject, and preserves zero-project Settings under StrictMode', async () => {
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason)
    }
    process.on('unhandledRejection', onUnhandled)

    const consoleErrorCalls: unknown[][] = []
    const origConsoleError = console.error.bind(console)
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      consoleErrorCalls.push(args)
      origConsoleError(...args)
    })

    const projectTwo: ProjectRecord = { ...DEFAULT_PROJECT, id: 2, name: 'Beta Keys' }
    const p2ListCalls: Array<{ readonly include_revoked: boolean | undefined }> = []
    const listApiKeys = vi.fn(
      async (pid: number, params?: { readonly include_revoked?: boolean }) => {
        if (pid === 2) {
          p2ListCalls.push({ include_revoked: params?.include_revoked })
        }
        return { keys: [] }
      },
    )

    let resolveP1Key: ((record: CreatedApiKeyRecord) => void) | null = null
    let rejectP1Key: ((err: Error) => void) | null = null
    let p1CreateCalls = 0

    const createApiKey = vi.fn(
      (
        projectId: number,
        input: { readonly name: string; readonly key_type: 'public' | 'admin' | 'mcp' },
      ): Promise<CreatedApiKeyRecord> => {
        if (projectId === 1) {
          p1CreateCalls += 1
          if (p1CreateCalls === 1) {
            return new Promise<CreatedApiKeyRecord>((resolve) => {
              resolveP1Key = resolve
            })
          }
          return new Promise<CreatedApiKeyRecord>((_resolve, reject) => {
            rejectP1Key = reject
          })
        }
        return Promise.resolve({
          id: 202,
          project_id: 2,
          key_type: input.key_type,
          name: input.name,
          key_prefix: 'rat_pk_',
          key_last4: '2020',
          key: 'rat_pk_p2_clean_secret',
          created_at: '2026-06-01T00:00:00Z',
        })
      },
    )

    const client = createMockApiClient({
      listProjects: vi.fn(async () => ({ projects: [DEFAULT_PROJECT, projectTwo] })),
      listApiKeys,
      createApiKey,
    })

    try {
      const host = document.createElement('div')
      document.body.appendChild(host)
      const root = createRoot(host)
      const history = createMemoryHistory({ initialEntries: ['/settings'] })
      try {
        await act(async () => {
          root.render(
            <StrictMode>
              <DashboardApp client={client} history={history} />
            </StrictMode>,
          )
        })

        await waitFor(() => {
          expect(host.textContent).toContain(`Manage credentials scoped to ${DEFAULT_PROJECT.name}`)
        })

        // Fill P1 key draft, check Include revoked keys, and submit deferred createApiKey(1)
        await setInputValue(
          host.querySelector<HTMLInputElement>('#apikey-name')!,
          'P1 Confidential Key',
        )
        const p1RevokedCheckbox = host.querySelector<HTMLInputElement>('input[type="checkbox"]')!
        await clickElement(p1RevokedCheckbox)
        await waitFor(() => {
          expect(listApiKeys).toHaveBeenCalledWith(
            1,
            { include_revoked: true },
            expect.anything(),
          )
        })

        await submitForm(host.querySelector<HTMLInputElement>('#apikey-name')!.closest('form')!)
        await waitFor(() => {
          expect(resolveP1Key).not.toBeNull()
          expect(findButtonByText(host, 'Create Key').disabled).toBe(true)
        })

        // Switch P1 -> P2 while P1 createApiKey is STILL pending
        await setSelectValue(host.querySelector<HTMLSelectElement>('#project-switcher')!, '2')

        await waitFor(() => {
          expect(host.textContent).toContain('Manage credentials scoped to Beta Keys')
          expect(p2ListCalls.length).toBeGreaterThanOrEqual(1)
        })

        // P2 Create Key MUST be immediately enabled, draft empty, checkbox unchecked
        expect(findButtonByText(host, 'Create Key').disabled).toBe(false)
        expect(host.querySelector<HTMLInputElement>('#apikey-name')!.value).toBe('')
        expect(host.querySelector<HTMLInputElement>('input[type="checkbox"]')!.checked).toBe(false)
        for (const call of p2ListCalls) {
          expect(call.include_revoked).toBe(false)
        }

        // P2 can immediately submit and create its own key while P1 is still in flight
        await setInputValue(host.querySelector<HTMLInputElement>('#apikey-name')!, 'P2 Clean Key')
        await submitForm(host.querySelector<HTMLInputElement>('#apikey-name')!.closest('form')!)

        await waitFor(() => {
          expect(createApiKey).toHaveBeenCalledWith(2, {
            name: 'P2 Clean Key',
            key_type: 'public',
          })
          expect(
            host.querySelector('[data-testid="created-api-key-secret"]')?.textContent,
          ).toBe('rat_pk_p2_clean_secret')
        })

        // Late P1 resolution MUST NOT overwrite P2's banner or leak P1 secret
        await act(async () => {
          resolveP1Key!({
            id: 101,
            project_id: 1,
            key_type: 'public',
            name: 'P1 Confidential Key',
            key_prefix: 'rat_pk_',
            key_last4: '1010',
            key: 'rat_pk_p1_late_secret_must_not_leak',
            created_at: '2026-06-01T00:00:00Z',
          })
          await Promise.resolve()
        })
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 20))
        })

        expect(host.querySelector('[data-testid="created-api-key-secret"]')?.textContent).toBe(
          'rat_pk_p2_clean_secret',
        )
        expect(host.textContent).not.toContain('rat_pk_p1_late_secret_must_not_leak')

        // Trigger a slow rejecting P1 createApiKey, switch P1 -> P2, then reject P1
        await setSelectValue(host.querySelector<HTMLSelectElement>('#project-switcher')!, '1')
        await setInputValue(host.querySelector<HTMLInputElement>('#apikey-name')!, 'P1 Failing Key')
        await submitForm(host.querySelector<HTMLInputElement>('#apikey-name')!.closest('form')!)
        await waitFor(() => {
          expect(rejectP1Key).not.toBeNull()
        })

        await setSelectValue(host.querySelector<HTMLSelectElement>('#project-switcher')!, '2')
        await waitFor(() => {
          expect(host.textContent).toContain('Manage credentials scoped to Beta Keys')
        })
        expect(findButtonByText(host, 'Create Key').disabled).toBe(false)

        await act(async () => {
          rejectP1Key!(new ApiError({ status: 500, code: 'err', message: 'P1 Delayed Key Failure' }))
          await Promise.resolve()
        })
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 20))
        })
        expect(host.textContent).not.toContain('P1 Delayed Key Failure')
      } finally {
        await act(async () => {
          root.unmount()
        })
        host.remove()
      }

      // Zero-project Settings still renders Create New Project cleanly under StrictMode
      globalThis.localStorage.clear()
      const zeroClient = createMockApiClient({
        listProjects: vi.fn(async () => ({ projects: [] })),
      })
      const zeroHost = document.createElement('div')
      document.body.appendChild(zeroHost)
      const zeroRoot = createRoot(zeroHost)
      const zeroHistory = createMemoryHistory({ initialEntries: ['/settings'] })
      try {
        await act(async () => {
          zeroRoot.render(
            <StrictMode>
              <DashboardApp client={zeroClient} history={zeroHistory} />
            </StrictMode>,
          )
        })
        await waitFor(() => {
          expect(zeroHost.textContent).toContain('Settings & API Keys')
          expect(zeroHost.textContent).toContain('No project selected')
          expect(zeroHost.textContent).toContain('Create New Project')
        })
        expect(zeroHost.querySelector('#apikey-name')).toBeNull()
      } finally {
        await act(async () => {
          zeroRoot.unmount()
        })
        zeroHost.remove()
      }

      expect(unhandled).toHaveLength(0)
      expect(consoleErrorCalls).toEqual([])
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })
})
