import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react'
import type { ReactNode } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { ApiError } from '../api'
import type { CreateProjectRequest, ProjectRecord, ProjectsListResponse } from '../api'
import { useApiClient } from './api-context'
import { useAuth } from './auth-context'
import { queryKeys } from './query-client'

const PROJECT_STORAGE_KEY = 'ratata.dashboard.projectId'

function readStoredProjectId(): number | null {
  try {
    const raw = globalThis.localStorage?.getItem(PROJECT_STORAGE_KEY)
    if (raw === null || raw === undefined || raw.trim().length === 0) {
      return null
    }
    const parsed = Number(raw)
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null
  } catch {
    return null
  }
}

function writeStoredProjectId(projectId: number | null): void {
  try {
    if (projectId === null) {
      globalThis.localStorage?.removeItem(PROJECT_STORAGE_KEY)
    } else {
      globalThis.localStorage?.setItem(PROJECT_STORAGE_KEY, String(projectId))
    }
  } catch {
    // Ignore storage write errors.
  }
}

export interface ProjectContextValue {
  readonly projects: readonly ProjectRecord[]
  readonly activeProject: ProjectRecord | null
  readonly activeProjectId: number | null
  readonly setActiveProjectId: (projectId: number) => void
  readonly isLoading: boolean
  readonly error: Error | null
  readonly refetchProjects: () => Promise<void>
  readonly createProject: (input: CreateProjectRequest) => Promise<ProjectRecord>
}

const ProjectContext = createContext<ProjectContextValue | null>(null)

export interface ProjectProviderProps {
  readonly children: ReactNode
}

export function ProjectProvider({ children }: ProjectProviderProps) {
  const api = useApiClient()
  const auth = useAuth()
  const queryClient = useQueryClient()
  const [selectedId, setSelectedId] = useState<number | null>(() => readStoredProjectId())

  const isAuthenticated = auth.status === 'authenticated'

  const projectsQuery = useQuery({
    queryKey: queryKeys.projects,
    queryFn: ({ signal }) => api.listProjects({ signal }),
    enabled: isAuthenticated,
    staleTime: 15_000,
  })

  const projects = useMemo(
    () => (isAuthenticated ? (projectsQuery.data?.projects ?? []) : []),
    [isAuthenticated, projectsQuery.data?.projects],
  )

  const activeProject = useMemo<ProjectRecord | null>(() => {
    if (projects.length === 0) {
      return null
    }
    if (selectedId !== null) {
      const matched = projects.find((project) => project.id === selectedId)
      if (matched !== undefined) {
        return matched
      }
    }
    return projects[0] ?? null
  }, [projects, selectedId])

  const activeProjectId = activeProject?.id ?? null

  useEffect(() => {
    if (!isAuthenticated || projectsQuery.isPending) {
      return
    }
    if (activeProjectId !== null && activeProjectId !== selectedId) {
      setSelectedId(activeProjectId)
      writeStoredProjectId(activeProjectId)
    } else if (activeProjectId === null && selectedId !== null && projects.length === 0) {
      setSelectedId(null)
      writeStoredProjectId(null)
    }
  }, [isAuthenticated, projectsQuery.isPending, activeProjectId, selectedId, projects.length])

  const setActiveProjectId = useCallback((projectId: number) => {
    setSelectedId(projectId)
    writeStoredProjectId(projectId)
  }, [])

  const refetchProjects = useCallback(async () => {
    await projectsQuery.refetch()
  }, [projectsQuery])

  const { handleUnauthorized } = auth

  const createProject = useCallback(
    async (input: CreateProjectRequest): Promise<ProjectRecord> => {
      let created: ProjectRecord
      try {
        created = await api.createProject(input)
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) {
          handleUnauthorized()
        }
        throw err
      }
      queryClient.setQueryData<ProjectsListResponse>(queryKeys.projects, (previous) => {
        const current = previous?.projects ?? []
        const filtered = current.filter((item) => item.id !== created.id)
        return { projects: [...filtered, created] }
      })
      setSelectedId(created.id)
      writeStoredProjectId(created.id)
      void queryClient.invalidateQueries({ queryKey: queryKeys.projects })
      return created
    },
    [api, handleUnauthorized, queryClient],
  )

  const error =
    projectsQuery.error instanceof Error
      ? projectsQuery.error
      : projectsQuery.error !== null && projectsQuery.error !== undefined
        ? new Error(String(projectsQuery.error))
        : null

  const value = useMemo<ProjectContextValue>(
    () => ({
      projects,
      activeProject,
      activeProjectId,
      setActiveProjectId,
      isLoading: isAuthenticated && projectsQuery.isPending,
      error,
      refetchProjects,
      createProject,
    }),
    [
      projects,
      activeProject,
      activeProjectId,
      setActiveProjectId,
      isAuthenticated,
      projectsQuery.isPending,
      error,
      refetchProjects,
      createProject,
    ],
  )

  return <ProjectContext.Provider value={value}>{children}</ProjectContext.Provider>
}

export function useProject(): ProjectContextValue {
  const ctx = useContext(ProjectContext)
  if (ctx === null) {
    throw new Error('useProject must be used inside <ProjectProvider>')
  }
  return ctx
}
