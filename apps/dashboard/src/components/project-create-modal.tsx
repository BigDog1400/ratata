import { useEffect, useRef, useState } from 'react'
import { useForm } from '@tanstack/react-form'
import type { ProjectRecord } from '../api'
import { validateProjectInput } from '../lib'
import { useProject } from '../state'
import { Button, ErrorBanner, FieldLabel, Modal, extractErrorMessage } from './ui-primitives'

export interface ProjectCreateModalProps {
  readonly open: boolean
  readonly onClose: () => void
  readonly onCreated?: (project: ProjectRecord) => void
}

export function ProjectCreateModal({ open, onClose, onCreated }: ProjectCreateModalProps) {
  if (!open) {
    return null
  }
  return <ProjectCreateModalContent onClose={onClose} onCreated={onCreated} />
}

function ProjectCreateModalContent({
  onClose,
  onCreated,
}: Omit<ProjectCreateModalProps, 'open'>) {
  const { createProject } = useProject()
  const [serverError, setServerError] = useState<string | null>(null)
  const [validationErrors, setValidationErrors] = useState<Readonly<Record<string, string>>>({})
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const form = useForm({
    defaultValues: {
      name: '',
      timezone: 'UTC',
      retentionDays: '90',
      replayTtlDays: '7',
    },
    onSubmit: async ({ value }) => {
      setServerError(null)
      const retentionDaysNum = Number(value.retentionDays)
      const replayTtlDaysNum = Number(value.replayTtlDays)
      const payload = {
        name: value.name.trim(),
        timezone: value.timezone.trim(),
        retention_days: retentionDaysNum,
        replay_ttl_days: replayTtlDaysNum,
      }
      const check = validateProjectInput(payload)
      if (!check.valid) {
        const issues: Record<string, string> = {}
        for (const issue of check.errors) {
          issues[issue.field] ??= issue.message
        }
        setValidationErrors(issues)
        return
      }
      setValidationErrors({})
      try {
        const created = await createProject(payload)
        if (!mountedRef.current) {
          return
        }
        form.reset()
        onCreated?.(created)
        onClose()
      } catch (err) {
        if (mountedRef.current) {
          setServerError(extractErrorMessage(err, 'Failed to create project'))
        }
      }
    },
  })

  return (
    <Modal
      open={true}
      onClose={onClose}
      title="Create New Project"
      subtitle="Isolate events, feature flags, experiments, and replays in a dedicated project."
    >
      <form
        onSubmit={(event) => {
          event.preventDefault()
          event.stopPropagation()
          void form.handleSubmit()
        }}
        className="space-y-4"
        noValidate
      >
        {serverError !== null ? <ErrorBanner title="Create failed" message={serverError} /> : null}

        <form.Field name="name">
          {(field) => (
            <FieldLabel
              htmlFor="modal-project-name"
              label="Project Name"
              required
              error={validationErrors['name']}
            >
              <input
                id="modal-project-name"
                type="text"
                placeholder="Production Web & Mobile"
                className="rt-input w-full"
                value={field.state.value}
                onChange={(event) => field.handleChange(event.target.value)}
              />
            </FieldLabel>
          )}
        </form.Field>

        <form.Field name="timezone">
          {(field) => (
            <FieldLabel
              htmlFor="modal-project-tz"
              label="Timezone"
              error={validationErrors['timezone']}
            >
              <input
                id="modal-project-tz"
                type="text"
                placeholder="UTC"
                className="rt-input w-full"
                value={field.state.value}
                onChange={(event) => field.handleChange(event.target.value)}
              />
            </FieldLabel>
          )}
        </form.Field>

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <form.Field name="retentionDays">
            {(field) => (
              <FieldLabel
                htmlFor="modal-project-retention"
                label="Event Retention (days)"
                hint="1–3650 days"
                error={validationErrors['retention_days']}
              >
                <input
                  id="modal-project-retention"
                  type="number"
                  min={1}
                  max={3650}
                  className="rt-input w-full"
                  value={field.state.value}
                  onChange={(event) => field.handleChange(event.target.value)}
                />
              </FieldLabel>
            )}
          </form.Field>

          <form.Field name="replayTtlDays">
            {(field) => (
              <FieldLabel
                htmlFor="modal-project-replay-ttl"
                label="Replay TTL (days)"
                hint="1–365 days"
                error={validationErrors['replay_ttl_days']}
              >
                <input
                  id="modal-project-replay-ttl"
                  type="number"
                  min={1}
                  max={365}
                  className="rt-input w-full"
                  value={field.state.value}
                  onChange={(event) => field.handleChange(event.target.value)}
                />
              </FieldLabel>
            )}
          </form.Field>
        </div>

        <div className="flex items-center justify-end gap-2 pt-2">
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <form.Subscribe selector={(state) => state.isSubmitting}>
            {(isSubmitting) => (
              <Button type="submit" variant="primary" loading={isSubmitting}>
                Create Project
              </Button>
            )}
          </form.Subscribe>
        </div>
      </form>
    </Modal>
  )
}
