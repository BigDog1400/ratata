import { useEffect, useMemo, useRef, useState } from 'react'
import { useForm } from '@tanstack/react-form'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type {
  CreateFlagInput,
  FeatureFlag,
  FlagCondition,
  FlagFilters,
  MultivariateVariant,
  PatchFlagRequest,
  PropertyFilter,
  PropertyFilterType,
  PropertyOperator,
} from '../../api'
import {
  Badge,
  Button,
  Card,
  EmptyState,
  ErrorBanner,
  FieldLabel,
  LoadingState,
  Modal,
  PageHeader,
  ToggleSwitch,
  extractErrorMessage,
} from '../../components'
import {
  PROPERTY_OPERATORS,
  parseJsonPayload,
  validateFlagInput,
  validateFlagKey,
} from '../../lib'
import { queryKeys, useApiClient, useProject } from '../../state'

interface PropertyFilterDraft {
  readonly type: PropertyFilterType
  readonly key: string
  readonly operator: PropertyOperator
  readonly value: string
  readonly negation: boolean
}

interface ConditionGroupDraft {
  readonly rolloutPercentage: string
  readonly variant: string
  readonly properties: readonly PropertyFilterDraft[]
}

interface VariantDraft {
  readonly key: string
  readonly name: string
  readonly rolloutPercentage: string
}

function serializePropertyValue(value: unknown): string {
  if (value === undefined || value === null) return ''
  if (typeof value === 'string') return value
  return JSON.stringify(value)
}

function parsePropertyDraftValue(raw: string): unknown {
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

function initialConditionGroups(flag: FeatureFlag | null): readonly ConditionGroupDraft[] {
  const groups = flag?.filters.groups
  if (groups === undefined || groups.length === 0) {
    return [{ rolloutPercentage: '100', variant: '', properties: [] }]
  }
  return groups.map((group) => ({
    rolloutPercentage:
      group.rollout_percentage !== undefined ? String(group.rollout_percentage) : '100',
    variant: group.variant ?? '',
    properties: (group.properties ?? []).map((prop) => ({
      type: prop.type ?? 'person',
      key: prop.key,
      operator: prop.operator ?? 'exact',
      value: serializePropertyValue(prop.value),
      negation: prop.negation === true,
    })),
  }))
}

function initialPayloadsMap(flag: FeatureFlag | null): Readonly<Record<string, string>> {
  const map: Record<string, string> = {}
  const payloads = flag?.filters.payloads
  if (payloads !== undefined) {
    for (const [k, v] of Object.entries(payloads)) {
      map[k] = JSON.stringify(v, null, 2)
    }
  }
  return map
}

interface FlagEditorModalProps {
  readonly open: boolean
  readonly projectId: number
  readonly editing: FeatureFlag | null
  readonly onClose: () => void
  readonly onCreate: (projectId: number, input: CreateFlagInput) => Promise<void>
  readonly onUpdate: (projectId: number, flagKey: string, input: PatchFlagRequest) => Promise<void>
}

function FlagEditorModal({
  open,
  projectId,
  editing,
  onClose,
  onCreate,
  onUpdate,
}: FlagEditorModalProps) {
  const [validationMessages, setValidationMessages] = useState<readonly string[]>([])
  const [serverError, setServerError] = useState<string | null>(null)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const form = useForm({
    defaultValues: {
      key: editing?.key ?? '',
      name: editing?.name ?? '',
      active: editing?.active ?? true,
      ensureExperienceContinuity: editing?.ensure_experience_continuity ?? false,
      bucketingTarget:
        editing?.filters.aggregation_group_type_index !== undefined
          ? String(editing.filters.aggregation_group_type_index)
          : 'user',
      isMultivariate:
        editing?.filters.multivariate !== undefined &&
        editing.filters.multivariate.variants.length > 0,
      variants: (editing?.filters.multivariate?.variants.map((v) => ({
        key: v.key,
        name: v.name ?? '',
        rolloutPercentage: String(v.rollout_percentage),
      })) ?? [
        { key: 'control', name: 'Control', rolloutPercentage: '50' },
        { key: 'treatment', name: 'Treatment', rolloutPercentage: '50' },
      ]) as readonly VariantDraft[],
      groups: initialConditionGroups(editing),
      enableHoldout: editing?.filters.holdout !== undefined,
      holdoutId: String(editing?.filters.holdout?.id ?? 1),
      holdoutExclusionPct: String(editing?.filters.holdout?.exclusion_percentage ?? 10),
      payloadTexts: initialPayloadsMap(editing),
    },
    onSubmit: async ({ value }) => {
      setServerError(null)
      const errors: string[] = []

      const parsedPayloads: Record<string, unknown> = {}
      const relevantPayloadKeys = value.isMultivariate
        ? value.variants.map((v) => v.key.trim()).filter((k) => k.length > 0)
        : ['true']

      for (const pKey of relevantPayloadKeys) {
        const raw = (value.payloadTexts[pKey] ?? '').trim()
        if (raw.length > 0) {
          const parsed = parseJsonPayload(raw)
          if (!parsed.ok) {
            errors.push(`Payload for '${pKey}' is invalid JSON: ${parsed.error}`)
          } else {
            parsedPayloads[pKey] = parsed.value
          }
        }
      }

      const groups: FlagCondition[] = value.groups.map((grp) => {
        const props: PropertyFilter[] = grp.properties
          .filter((p) => p.key.trim().length > 0)
          .map((p) => ({
            type: p.type,
            key: p.key.trim(),
            operator: p.operator,
            ...(p.negation ? { negation: true } : {}),
            ...(p.operator !== 'is_set' && p.operator !== 'is_not_set'
              ? { value: parsePropertyDraftValue(p.value) }
              : {}),
          }))
        const rolloutNum = Number(grp.rolloutPercentage)
        const trimmedVariant = grp.variant.trim()
        return {
          ...(props.length > 0 ? { properties: props } : {}),
          rollout_percentage: rolloutNum,
          ...(value.isMultivariate && trimmedVariant.length > 0
            ? { variant: trimmedVariant }
            : {}),
        }
      })

      const variants: MultivariateVariant[] = value.variants.map((v) => {
        const trimmedName = v.name.trim()
        return {
          key: v.key.trim(),
          ...(trimmedName.length > 0 ? { name: trimmedName } : {}),
          rollout_percentage: Number(v.rolloutPercentage),
        }
      })

      const groupIdx = value.bucketingTarget === 'user' ? undefined : Number(value.bucketingTarget)

      const filters: FlagFilters = {
        groups,
        ...(groupIdx !== undefined ? { aggregation_group_type_index: groupIdx } : {}),
        ...(value.isMultivariate ? { multivariate: { variants } } : {}),
        ...(value.enableHoldout
          ? {
              holdout: {
                id: Number(value.holdoutId),
                exclusion_percentage: Number(value.holdoutExclusionPct),
              },
            }
          : {}),
        ...(Object.keys(parsedPayloads).length > 0 ? { payloads: parsedPayloads } : {}),
      }

      const trimmedKey = value.key.trim()
      const trimmedName = value.name.trim()
      const createInput: CreateFlagInput = {
        key: trimmedKey,
        ...(trimmedName.length > 0 ? { name: trimmedName } : {}),
        active: value.active,
        ensure_experience_continuity: value.ensureExperienceContinuity,
        filters,
      }

      const validation = validateFlagInput(createInput)
      if (!validation.valid) {
        for (const issue of validation.errors) {
          errors.push(`${issue.field}: ${issue.message}`)
        }
      }
      if (errors.length > 0) {
        setValidationMessages(errors)
        return
      }
      setValidationMessages([])

      try {
        if (editing === null) {
          await onCreate(projectId, createInput)
        } else {
          if (editing.project_id !== projectId) {
            if (mountedRef.current) {
              setServerError('Feature flag belongs to a different project')
            }
            return
          }
          const patchInput: PatchFlagRequest = {
            name: trimmedName.length > 0 ? trimmedName : null,
            active: value.active,
            ensure_experience_continuity: value.ensureExperienceContinuity,
            filters,
          }
          await onUpdate(projectId, editing.key, patchInput)
        }
        if (mountedRef.current) {
          onClose()
        }
      } catch (err) {
        if (mountedRef.current) {
          setServerError(extractErrorMessage(err, 'Failed to save feature flag'))
        }
      }
    },
  })

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={editing === null ? 'Create Feature Flag' : `Edit Feature Flag: ${editing.key}`}
      subtitle="Configure targeting conditions, rollout percentage, multivariate splits, holdouts, and JSON payloads."
      maxWidth="xl"
    >
      <form
        onSubmit={(event) => {
          event.preventDefault()
          event.stopPropagation()
          void form.handleSubmit()
        }}
        className="space-y-5"
        noValidate
      >
        {validationMessages.length > 0 ? (
          <ErrorBanner title="Flag validation error" message={validationMessages.join(' • ')} />
        ) : null}
        {serverError !== null ? <ErrorBanner title="Save failed" message={serverError} /> : null}

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <form.Field name="key">
            {(field) => {
              const keyCheck =
                field.state.value.length > 0 ? validateFlagKey(field.state.value.trim()) : null
              return (
                <FieldLabel
                  htmlFor="flag-key"
                  label="Flag Key"
                  required
                  hint={editing !== null ? 'Immutable after creation' : 'Letters, numbers, ., _, -'}
                  error={
                    keyCheck !== null && !keyCheck.valid ? keyCheck.errors[0]?.message : undefined
                  }
                >
                  <input
                    id="flag-key"
                    type="text"
                    disabled={editing !== null}
                    placeholder="new_onboarding_flow"
                    className="rt-input w-full font-mono"
                    value={field.state.value}
                    onChange={(event) => field.handleChange(event.target.value)}
                  />
                </FieldLabel>
              )
            }}
          </form.Field>

          <form.Field name="name">
            {(field) => (
              <FieldLabel htmlFor="flag-name" label="Display Name">
                <input
                  id="flag-name"
                  type="text"
                  placeholder="New Onboarding Flow"
                  className="rt-input w-full"
                  value={field.state.value}
                  onChange={(event) => field.handleChange(event.target.value)}
                />
              </FieldLabel>
            )}
          </form.Field>

          <form.Field name="bucketingTarget">
            {(field) => (
              <FieldLabel htmlFor="flag-bucketing" label="Bucketing Target">
                <select
                  id="flag-bucketing"
                  className="rt-input w-full"
                  value={field.state.value}
                  onChange={(event) => field.handleChange(event.target.value)}
                >
                  <option value="user">User (distinct_id)</option>
                  <option value="0">Group Type 0</option>
                  <option value="1">Group Type 1</option>
                  <option value="2">Group Type 2</option>
                  <option value="3">Group Type 3</option>
                  <option value="4">Group Type 4</option>
                </select>
              </FieldLabel>
            )}
          </form.Field>
        </div>

        <div className="flex flex-wrap items-center gap-6">
          <form.Field name="active">
            {(field) => (
              <div className="flex items-center gap-2">
                <ToggleSwitch
                  checked={field.state.value}
                  onChange={field.handleChange}
                  label="Flag active"
                />
                <span className="text-xs font-medium">Flag Active</span>
              </div>
            )}
          </form.Field>

          <form.Field name="ensureExperienceContinuity">
            {(field) => (
              <label className="inline-flex cursor-pointer items-center gap-2 text-xs">
                <input
                  type="checkbox"
                  checked={field.state.value}
                  onChange={(event) => field.handleChange(event.target.checked)}
                />
                <span>Ensure experience continuity across identify()</span>
              </label>
            )}
          </form.Field>

          <form.Field name="isMultivariate">
            {(field) => (
              <div className="flex items-center gap-1.5">
                <Button
                  size="sm"
                  variant={!field.state.value ? 'primary' : 'secondary'}
                  onClick={() => field.handleChange(false)}
                >
                  Boolean Flag
                </Button>
                <Button
                  size="sm"
                  variant={field.state.value ? 'primary' : 'secondary'}
                  onClick={() => field.handleChange(true)}
                >
                  Multivariate Flag
                </Button>
              </div>
            )}
          </form.Field>
        </div>

        <form.Subscribe selector={(state) => state.values.isMultivariate}>
          {(isMultivariate) =>
            isMultivariate ? (
              <form.Field name="variants">
                {(variantsField) => {
                  const variants = variantsField.state.value
                  const rolloutSum = variants.reduce((sum, v) => {
                    const n = Number(v.rolloutPercentage)
                    return Number.isFinite(n) ? sum + n : sum
                  }, 0)
                  const overLimit = rolloutSum > 100 + 1e-6

                  return (
                    <div
                      className="space-y-2.5 rounded-xl p-4"
                      style={{
                        backgroundColor: 'var(--bg-elevated)',
                        border: overLimit
                          ? '1px solid var(--danger)'
                          : '1px solid var(--border-subtle)',
                      }}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <span className="text-xs font-semibold uppercase tracking-wide">
                            Multivariate Variants
                          </span>
                          <Badge tone={overLimit ? 'danger' : 'success'}>
                            Total: {rolloutSum}% / 100%
                          </Badge>
                        </div>
                        <Button
                          size="sm"
                          variant="secondary"
                          onClick={() =>
                            variantsField.handleChange([
                              ...variants,
                              {
                                key: `variant_${variants.length}`,
                                name: '',
                                rolloutPercentage: '0',
                              },
                            ])
                          }
                        >
                          + Add Variant
                        </Button>
                      </div>

                      {variants.map((variant, idx) => (
                        <div key={idx} className="flex flex-wrap items-center gap-2">
                          <input
                            type="text"
                            aria-label={`Multivariate variant ${idx + 1} key`}
                            placeholder="Variant key"
                            className="rt-input flex-1 font-mono text-xs"
                            value={variant.key}
                            onChange={(event) =>
                              variantsField.handleChange(
                                variants.map((v, i) =>
                                  i === idx ? { ...v, key: event.target.value } : v,
                                ),
                              )
                            }
                          />
                          <input
                            type="text"
                            aria-label={`Multivariate variant ${idx + 1} name`}
                            placeholder="Label (optional)"
                            className="rt-input flex-1 text-xs"
                            value={variant.name}
                            onChange={(event) =>
                              variantsField.handleChange(
                                variants.map((v, i) =>
                                  i === idx ? { ...v, name: event.target.value } : v,
                                ),
                              )
                            }
                          />
                          <input
                            type="number"
                            min={0}
                            max={100}
                            aria-label={`Multivariate variant ${idx + 1} rollout`}
                            className="rt-input w-24 text-xs"
                            value={variant.rolloutPercentage}
                            onChange={(event) =>
                              variantsField.handleChange(
                                variants.map((v, i) =>
                                  i === idx
                                    ? { ...v, rolloutPercentage: event.target.value }
                                    : v,
                                ),
                              )
                            }
                          />
                          <span className="text-xs" style={{ color: 'var(--text-muted)' }}>
                            %
                          </span>
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={variants.length <= 2}
                            onClick={() =>
                              variantsField.handleChange(variants.filter((_, i) => i !== idx))
                            }
                          >
                            ✕
                          </Button>
                        </div>
                      ))}
                    </div>
                  )
                }}
              </form.Field>
            ) : null
          }
        </form.Subscribe>

        <form.Subscribe
          selector={(state) => ({
            isMultivariate: state.values.isMultivariate,
            variants: state.values.variants,
          })}
        >
          {({ isMultivariate, variants }) => (
            <form.Field name="groups">
              {(groupsField) => {
                const groups = groupsField.state.value
                const updateGroup = (idx: number, patch: Partial<ConditionGroupDraft>) => {
                  groupsField.handleChange(
                    groups.map((g, i) => (i === idx ? { ...g, ...patch } : g)),
                  )
                }

                return (
                  <div className="space-y-3">
                    <div className="flex items-center justify-between">
                      <span
                        className="text-xs font-semibold uppercase tracking-wide"
                        style={{ color: 'var(--text-muted)' }}
                      >
                        Condition Groups ({groups.length})
                      </span>
                      <Button
                        size="sm"
                        variant="secondary"
                        onClick={() =>
                          groupsField.handleChange([
                            ...groups,
                            { rolloutPercentage: '100', variant: '', properties: [] },
                          ])
                        }
                      >
                        + Add Condition Group
                      </Button>
                    </div>

                    {groups.map((grp, gIdx) => (
                      <div
                        key={gIdx}
                        className="space-y-3 rounded-xl p-3.5"
                        style={{
                          backgroundColor: 'var(--bg-elevated)',
                          border: '1px solid var(--border-subtle)',
                        }}
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex flex-wrap items-center gap-3">
                            <span className="text-xs font-semibold">Condition Set #{gIdx + 1}</span>
                            <label className="inline-flex items-center gap-1.5 text-xs">
                              <span style={{ color: 'var(--text-muted)' }}>Rollout %</span>
                              <input
                                type="number"
                                min={0}
                                max={100}
                                aria-label={`Condition group ${gIdx + 1} rollout`}
                                className="rt-input w-20 py-1 text-xs"
                                value={grp.rolloutPercentage}
                                onChange={(event) =>
                                  updateGroup(gIdx, { rolloutPercentage: event.target.value })
                                }
                              />
                            </label>
                            {isMultivariate ? (
                              <select
                                aria-label={`Condition group ${gIdx + 1} variant override`}
                                className="rt-input py-1 text-xs"
                                value={grp.variant}
                                onChange={(event) =>
                                  updateGroup(gIdx, { variant: event.target.value })
                                }
                              >
                                <option value="">Use multivariate split</option>
                                {variants
                                  .filter((v) => v.key.trim().length > 0)
                                  .map((v) => (
                                    <option key={v.key} value={v.key}>
                                      Force variant: {v.key}
                                    </option>
                                  ))}
                              </select>
                            ) : null}
                          </div>
                          <div className="flex items-center gap-1.5">
                            <Button
                              size="sm"
                              variant="ghost"
                              onClick={() =>
                                updateGroup(gIdx, {
                                  properties: [
                                    ...grp.properties,
                                    {
                                      type: 'person',
                                      key: '',
                                      operator: 'exact',
                                      value: '',
                                      negation: false,
                                    },
                                  ],
                                })
                              }
                            >
                              + Property Rule
                            </Button>
                            <Button
                              size="sm"
                              variant="ghost"
                              disabled={groups.length <= 1}
                              onClick={() =>
                                groupsField.handleChange(groups.filter((_, i) => i !== gIdx))
                              }
                            >
                              Remove Group
                            </Button>
                          </div>
                        </div>

                        {grp.properties.length === 0 ? (
                          <p className="text-xs" style={{ color: 'var(--text-muted)' }}>
                            Matches all users/groups in this rollout bucket.
                          </p>
                        ) : (
                          <div className="space-y-2">
                            {grp.properties.map((prop, pIdx) => (
                              <div key={pIdx} className="flex flex-wrap items-center gap-2">
                                <select
                                  aria-label={`Group ${gIdx + 1} property ${pIdx + 1} type`}
                                  className="rt-input py-1 text-xs"
                                  value={prop.type}
                                  onChange={(event) =>
                                    updateGroup(gIdx, {
                                      properties: grp.properties.map((item, pi) =>
                                        pi === pIdx
                                          ? {
                                              ...item,
                                              type: event.target.value as PropertyFilterType,
                                            }
                                          : item,
                                      ),
                                    })
                                  }
                                >
                                  <option value="person">person</option>
                                  <option value="group">group</option>
                                  <option value="cohort">cohort</option>
                                  <option value="flag">flag</option>
                                </select>

                                <input
                                  type="text"
                                  aria-label={`Group ${gIdx + 1} property ${pIdx + 1} key`}
                                  placeholder="Property key"
                                  className="rt-input py-1 text-xs"
                                  value={prop.key}
                                  onChange={(event) =>
                                    updateGroup(gIdx, {
                                      properties: grp.properties.map((item, pi) =>
                                        pi === pIdx ? { ...item, key: event.target.value } : item,
                                      ),
                                    })
                                  }
                                />

                                <select
                                  aria-label={`Group ${gIdx + 1} property ${pIdx + 1} operator`}
                                  className="rt-input py-1 text-xs"
                                  value={prop.operator}
                                  onChange={(event) =>
                                    updateGroup(gIdx, {
                                      properties: grp.properties.map((item, pi) =>
                                        pi === pIdx
                                          ? {
                                              ...item,
                                              operator: event.target.value as PropertyOperator,
                                            }
                                          : item,
                                      ),
                                    })
                                  }
                                >
                                  {PROPERTY_OPERATORS.map((op) => (
                                    <option key={op} value={op}>
                                      {op}
                                    </option>
                                  ))}
                                </select>

                                {prop.operator !== 'is_set' && prop.operator !== 'is_not_set' ? (
                                  <input
                                    type="text"
                                    aria-label={`Group ${gIdx + 1} property ${pIdx + 1} value`}
                                    placeholder="Value"
                                    className="rt-input py-1 text-xs"
                                    value={prop.value}
                                    onChange={(event) =>
                                      updateGroup(gIdx, {
                                        properties: grp.properties.map((item, pi) =>
                                          pi === pIdx
                                            ? { ...item, value: event.target.value }
                                            : item,
                                        ),
                                      })
                                    }
                                  />
                                ) : null}

                                <label className="inline-flex items-center gap-1 text-xs">
                                  <input
                                    type="checkbox"
                                    checked={prop.negation}
                                    onChange={(event) =>
                                      updateGroup(gIdx, {
                                        properties: grp.properties.map((item, pi) =>
                                          pi === pIdx
                                            ? { ...item, negation: event.target.checked }
                                            : item,
                                        ),
                                      })
                                    }
                                  />
                                  <span>NOT</span>
                                </label>

                                <Button
                                  size="sm"
                                  variant="ghost"
                                  onClick={() =>
                                    updateGroup(gIdx, {
                                      properties: grp.properties.filter((_, pi) => pi !== pIdx),
                                    })
                                  }
                                >
                                  ✕
                                </Button>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                )
              }}
            </form.Field>
          )}
        </form.Subscribe>

        <div
          className="space-y-3 rounded-xl p-4"
          style={{
            backgroundColor: 'var(--bg-elevated)',
            border: '1px solid var(--border-subtle)',
          }}
        >
          <form.Field name="enableHoldout">
            {(field) => (
              <label className="inline-flex cursor-pointer items-center gap-2 text-xs font-semibold">
                <input
                  type="checkbox"
                  checked={field.state.value}
                  onChange={(event) => field.handleChange(event.target.checked)}
                />
                <span>Enable Holdout Exclusion Group</span>
              </label>
            )}
          </form.Field>

          <form.Subscribe selector={(state) => state.values.enableHoldout}>
            {(enableHoldout) =>
              enableHoldout ? (
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <form.Field name="holdoutId">
                    {(field) => (
                      <FieldLabel htmlFor="flag-holdout-id" label="Holdout ID">
                        <input
                          id="flag-holdout-id"
                          type="number"
                          min={1}
                          className="rt-input w-full"
                          value={field.state.value}
                          onChange={(event) => field.handleChange(event.target.value)}
                        />
                      </FieldLabel>
                    )}
                  </form.Field>
                  <form.Field name="holdoutExclusionPct">
                    {(field) => (
                      <FieldLabel htmlFor="flag-holdout-pct" label="Exclusion % (0–100)">
                        <input
                          id="flag-holdout-pct"
                          type="number"
                          min={0}
                          max={100}
                          className="rt-input w-full"
                          value={field.state.value}
                          onChange={(event) => field.handleChange(event.target.value)}
                        />
                      </FieldLabel>
                    )}
                  </form.Field>
                </div>
              ) : null
            }
          </form.Subscribe>
        </div>

        <form.Subscribe
          selector={(state) => ({
            isMultivariate: state.values.isMultivariate,
            variants: state.values.variants,
          })}
        >
          {({ isMultivariate, variants }) => {
            const payloadKeys = isMultivariate
              ? variants.map((v) => v.key.trim()).filter((k) => k.length > 0)
              : ['true']

            return (
              <form.Field name="payloadTexts">
                {(field) => (
                  <div className="space-y-3">
                    <div
                      className="text-xs font-semibold uppercase tracking-wide"
                      style={{ color: 'var(--text-muted)' }}
                    >
                      JSON Payloads (Validated Live)
                    </div>
                    <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                      {payloadKeys.map((pKey) => {
                        const raw = field.state.value[pKey] ?? ''
                        const parsed = raw.trim().length > 0 ? parseJsonPayload(raw) : null
                        return (
                          <div key={pKey} className="space-y-1.5">
                            <div className="flex items-center justify-between gap-2">
                              <label
                                htmlFor={`flag-payload-${pKey}`}
                                className="font-mono text-xs font-medium"
                                style={{ color: 'var(--text-secondary)' }}
                              >
                                Payload for "{pKey}"
                              </label>
                              {parsed !== null ? (
                                parsed.ok ? (
                                  <Badge tone="success">Valid JSON</Badge>
                                ) : (
                                  <Badge tone="danger">Invalid JSON</Badge>
                                )
                              ) : null}
                            </div>
                            <textarea
                              id={`flag-payload-${pKey}`}
                              rows={3}
                              placeholder='{"banner": "Welcome!"}'
                              className="rt-input w-full font-mono text-xs"
                              value={raw}
                              onChange={(event) =>
                                field.handleChange({
                                  ...field.state.value,
                                  [pKey]: event.target.value,
                                })
                              }
                            />
                            {parsed !== null && !parsed.ok ? (
                              <p role="alert" className="text-xs" style={{ color: 'var(--danger-fg)' }}>
                                {parsed.error}
                              </p>
                            ) : null}
                          </div>
                        )
                      })}
                    </div>
                  </div>
                )}
              </form.Field>
            )
          }}
        </form.Subscribe>

        <div className="flex justify-end gap-2 pt-2">
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <form.Subscribe selector={(state) => state.isSubmitting}>
            {(isSubmitting) => (
              <Button type="submit" variant="primary" loading={isSubmitting}>
                {editing === null ? 'Create Flag' : 'Save Flag'}
              </Button>
            )}
          </form.Subscribe>
        </div>
      </form>
    </Modal>
  )
}

export function FlagsView() {
  const { activeProjectId } = useProject()
  if (activeProjectId === null) {
    return null
  }
  return <FlagsViewContent key={activeProjectId} projectId={activeProjectId} />
}

interface FlagsViewContentProps {
  readonly projectId: number
}

function FlagsViewContent({ projectId }: FlagsViewContentProps) {
  const api = useApiClient()
  const queryClient = useQueryClient()

  const [search, setSearch] = useState('')
  const [includeDeleted, setIncludeDeleted] = useState(false)
  const [modalOpen, setModalOpen] = useState(false)
  const [editingFlag, setEditingFlag] = useState<FeatureFlag | null>(null)

  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const flagsQuery = useQuery({
    queryKey: queryKeys.flags(projectId, includeDeleted),
    queryFn: ({ signal }) =>
      api.listFlags(projectId, { include_deleted: includeDeleted }, { signal }),
  })

  const toggleMutation = useMutation({
    mutationFn: ({
      projectId: targetProjectId,
      key,
      active,
    }: {
      readonly projectId: number
      readonly key: string
      readonly active: boolean
    }) => api.patchFlag(targetProjectId, key, { active }),
    onSuccess: (_data, variables) => {
      void queryClient.invalidateQueries({ queryKey: ['project', variables.projectId, 'flags'] })
    },
  })

  const createMutation = useMutation({
    mutationFn: ({
      projectId: targetProjectId,
      input,
    }: {
      readonly projectId: number
      readonly input: CreateFlagInput
    }) => api.createFlag(targetProjectId, input),
    onSuccess: (_data, variables) => {
      void queryClient.invalidateQueries({ queryKey: ['project', variables.projectId, 'flags'] })
    },
  })

  const updateMutation = useMutation({
    mutationFn: ({
      projectId: targetProjectId,
      key,
      input,
    }: {
      readonly projectId: number
      readonly key: string
      readonly input: PatchFlagRequest
    }) => api.patchFlag(targetProjectId, key, input),
    onSuccess: (_data, variables) => {
      void queryClient.invalidateQueries({ queryKey: ['project', variables.projectId, 'flags'] })
    },
  })

  const deleteMutation = useMutation({
    mutationFn: ({
      projectId: targetProjectId,
      key,
    }: {
      readonly projectId: number
      readonly key: string
    }) => api.deleteFlag(targetProjectId, key),
    onSuccess: (_data, variables) => {
      void queryClient.invalidateQueries({ queryKey: ['project', variables.projectId, 'flags'] })
    },
  })

  const filteredFlags = useMemo(() => {
    const all = flagsQuery.data?.flags ?? []
    const q = search.trim().toLowerCase()
    if (q.length === 0) return all
    return all.filter(
      (flag) =>
        flag.key.toLowerCase().includes(q) ||
        (flag.name !== undefined && flag.name.toLowerCase().includes(q)),
    )
  }, [flagsQuery.data?.flags, search])

  return (
    <div className="space-y-6">
      <PageHeader
        title="Feature Flags"
        subtitle="Deterministic user & group rollouts, instant kill switches, multivariate variants, and validated JSON payloads."
        actions={
          <Button
            variant="primary"
            onClick={() => {
              setEditingFlag(null)
              setModalOpen(true)
            }}
          >
            + New Flag
          </Button>
        }
      />

      <div className="flex flex-wrap items-center justify-between gap-3">
        <input
          id="flags-search"
          type="search"
          aria-label="Search feature flags"
          placeholder="Search flags by key or name…"
          className="rt-input w-full max-w-sm"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
        />
        <label className="inline-flex cursor-pointer items-center gap-2 text-xs">
          <input
            type="checkbox"
            checked={includeDeleted}
            onChange={(event) => setIncludeDeleted(event.target.checked)}
          />
          <span style={{ color: 'var(--text-secondary)' }}>Include deleted flags</span>
        </label>
      </div>

      {toggleMutation.isError && toggleMutation.variables?.projectId === projectId ? (
        <ErrorBanner title="Failed to toggle flag" error={toggleMutation.error} />
      ) : null}
      {deleteMutation.isError && deleteMutation.variables?.projectId === projectId ? (
        <ErrorBanner title="Failed to delete flag" error={deleteMutation.error} />
      ) : null}

      {flagsQuery.isPending ? (
        <LoadingState label="Loading feature flags…" />
      ) : flagsQuery.isError ? (
        <ErrorBanner
          title="Failed to load feature flags"
          error={flagsQuery.error}
          onRetry={() => void flagsQuery.refetch()}
        />
      ) : filteredFlags.length === 0 ? (
        <EmptyState
          title="No feature flags found"
          description="Create a boolean or multivariate flag with property targeting rules and instant kill-switch control."
          action={
            <Button
              variant="primary"
              onClick={() => {
                setEditingFlag(null)
                setModalOpen(true)
              }}
            >
              + Create Feature Flag
            </Button>
          }
        />
      ) : (
        <div className="space-y-3">
          {filteredFlags.map((flag) => {
            const variants = flag.filters.multivariate?.variants ?? []
            const groupCount = flag.filters.groups?.length ?? 0
            const payloadCount =
              flag.filters.payloads !== undefined ? Object.keys(flag.filters.payloads).length : 0
            const isToggling =
              toggleMutation.isPending &&
              toggleMutation.variables?.projectId === projectId &&
              toggleMutation.variables?.key === flag.key

            return (
              <Card key={flag.key} padding="sm">
                <div className="flex flex-wrap items-center justify-between gap-4">
                  <div className="flex min-w-0 items-start gap-3.5">
                    <div className="pt-0.5">
                      <ToggleSwitch
                        checked={flag.active}
                        disabled={flag.deleted || isToggling}
                        label={`Toggle feature flag ${flag.key}`}
                        onChange={(nextActive) => {
                          toggleMutation.mutate({
                            projectId,
                            key: flag.key,
                            active: nextActive,
                          })
                        }}
                      />
                    </div>
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <code
                          className="font-mono text-sm font-semibold"
                          style={{ color: 'var(--text-primary)' }}
                        >
                          {flag.key}
                        </code>
                        {flag.deleted ? (
                          <Badge tone="danger">Deleted</Badge>
                        ) : flag.active ? (
                          <Badge tone="success">Active</Badge>
                        ) : (
                          <Badge tone="neutral">Off</Badge>
                        )}
                        {variants.length > 0 ? (
                          <Badge tone="accent">Multivariate ({variants.length})</Badge>
                        ) : (
                          <Badge tone="neutral">Boolean</Badge>
                        )}
                        {flag.filters.aggregation_group_type_index !== undefined ? (
                          <Badge tone="info">
                            Group {flag.filters.aggregation_group_type_index}
                          </Badge>
                        ) : null}
                        {flag.filters.holdout !== undefined ? (
                          <Badge tone="warning">
                            Holdout {flag.filters.holdout.exclusion_percentage}%
                          </Badge>
                        ) : null}
                        {payloadCount > 0 ? (
                          <Badge tone="neutral">{payloadCount} JSON payload(s)</Badge>
                        ) : null}
                      </div>

                      {flag.name !== undefined && flag.name.length > 0 ? (
                        <div className="text-xs" style={{ color: 'var(--text-secondary)' }}>
                          {flag.name}
                        </div>
                      ) : null}

                      <div className="flex flex-wrap items-center gap-3 text-xs" style={{ color: 'var(--text-muted)' }}>
                        <span>
                          {groupCount} condition {groupCount === 1 ? 'group' : 'groups'}
                        </span>
                        {variants.length > 0 ? (
                          <span className="font-mono">
                            Splits:{' '}
                            {variants
                              .map((v) => `${v.key} (${v.rollout_percentage}%)`)
                              .join(', ')}
                          </span>
                        ) : flag.filters.groups?.[0]?.rollout_percentage !== undefined ? (
                          <span className="font-mono">
                            Rollout: {flag.filters.groups[0].rollout_percentage}%
                          </span>
                        ) : null}
                      </div>
                    </div>
                  </div>

                  <div className="flex items-center gap-2">
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={flag.deleted}
                      onClick={() => {
                        setEditingFlag(flag)
                        setModalOpen(true)
                      }}
                    >
                      Edit
                    </Button>
                    <Button
                      size="sm"
                      variant="danger"
                      disabled={flag.deleted}
                      loading={
                        deleteMutation.isPending &&
                        deleteMutation.variables?.projectId === projectId &&
                        deleteMutation.variables?.key === flag.key
                      }
                      onClick={() => {
                        deleteMutation.mutate({ projectId, key: flag.key })
                      }}
                    >
                      Delete
                    </Button>
                  </div>
                </div>
              </Card>
            )
          })}
        </div>
      )}

      {modalOpen && (editingFlag === null || editingFlag.project_id === projectId) ? (
        <FlagEditorModal
          key={`${projectId}-${editingFlag?.id ?? 'new'}`}
          open={modalOpen}
          projectId={projectId}
          editing={editingFlag}
          onClose={() => {
            if (mountedRef.current) {
              setModalOpen(false)
              setEditingFlag(null)
            }
          }}
          onCreate={async (targetProjectId, input) => {
            await createMutation.mutateAsync({ projectId: targetProjectId, input })
          }}
          onUpdate={async (targetProjectId, flagKey, input) => {
            await updateMutation.mutateAsync({ projectId: targetProjectId, key: flagKey, input })
          }}
        />
      ) : null}
    </div>
  )
}
