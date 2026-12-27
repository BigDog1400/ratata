import { useEffect, useId, useRef, useState } from 'react'
import type { ButtonHTMLAttributes, ReactNode } from 'react'
import { ApiError } from '../api'
import { validateDateRangeMs } from '../lib'

export function extractErrorMessage(error: unknown, fallback = 'An unexpected error occurred'): string {
  if (error instanceof ApiError) {
    return error.message.length > 0 ? error.message : `Request failed (HTTP ${error.status})`
  }
  if (error instanceof Error) {
    return error.message.length > 0 ? error.message : fallback
  }
  if (typeof error === 'string' && error.length > 0) {
    return error
  }
  return fallback
}

export type SemanticTone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger' | 'info'

const BADGE_TONE_STYLES: Readonly<Record<SemanticTone, { bg: string; border: string; fg: string }>> = {
  neutral: {
    bg: 'var(--bg-subtle)',
    border: 'var(--border-default)',
    fg: 'var(--text-secondary)',
  },
  accent: {
    bg: 'var(--accent-soft)',
    border: 'var(--accent-border)',
    fg: 'var(--accent-fg)',
  },
  success: {
    bg: 'var(--success-soft)',
    border: 'var(--success-border)',
    fg: 'var(--success-fg)',
  },
  warning: {
    bg: 'var(--warning-soft)',
    border: 'var(--warning-border)',
    fg: 'var(--warning-fg)',
  },
  danger: {
    bg: 'var(--danger-soft)',
    border: 'var(--danger-border)',
    fg: 'var(--danger-fg)',
  },
  info: {
    bg: 'var(--info-soft)',
    border: 'var(--info-border)',
    fg: 'var(--info-fg)',
  },
}

export interface BadgeProps {
  readonly tone?: SemanticTone
  readonly children: ReactNode
  readonly className?: string
}

export function Badge({ tone = 'neutral', children, className = '' }: BadgeProps) {
  const colors = BADGE_TONE_STYLES[tone]
  return (
    <span
      className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-xs font-medium whitespace-nowrap ${className}`}
      style={{
        backgroundColor: colors.bg,
        border: `1px solid ${colors.border}`,
        color: colors.fg,
      }}
    >
      {children}
    </span>
  )
}

export type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger'
export type ButtonSize = 'sm' | 'md'

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  readonly variant?: ButtonVariant
  readonly size?: ButtonSize
  readonly loading?: boolean
}

export function Button({
  variant = 'secondary',
  size = 'md',
  loading = false,
  disabled,
  className = '',
  type = 'button',
  children,
  style,
  ...rest
}: ButtonProps) {
  const sizeClass = size === 'sm' ? 'px-2.5 py-1.5 text-xs' : 'px-3.5 py-2 text-sm'
  let variantStyle: Record<string, string>
  switch (variant) {
    case 'primary':
      variantStyle = {
        backgroundColor: 'var(--accent)',
        color: '#ffffff',
        border: '1px solid transparent',
      }
      break
    case 'danger':
      variantStyle = {
        backgroundColor: 'var(--danger-soft)',
        color: 'var(--danger-fg)',
        border: '1px solid var(--danger-border)',
      }
      break
    case 'ghost':
      variantStyle = {
        backgroundColor: 'transparent',
        color: 'var(--text-secondary)',
        border: '1px solid transparent',
      }
      break
    case 'secondary':
    default:
      variantStyle = {
        backgroundColor: 'var(--bg-elevated)',
        color: 'var(--text-primary)',
        border: '1px solid var(--border-default)',
      }
      break
  }

  return (
    <button
      type={type}
      disabled={disabled === true || loading}
      className={`inline-flex items-center justify-center gap-1.5 rounded-lg font-medium transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50 ${sizeClass} ${className}`}
      style={{ ...variantStyle, ...style }}
      {...rest}
    >
      {loading ? (
        <span
          className="inline-block h-3.5 w-3.5 animate-spin rounded-full border-2 border-current border-t-transparent"
          aria-hidden="true"
        />
      ) : null}
      {children}
    </button>
  )
}

export interface PageHeaderProps {
  readonly title: string
  readonly subtitle?: string
  readonly badge?: ReactNode
  readonly actions?: ReactNode
}

export function PageHeader({ title, subtitle, badge, actions }: PageHeaderProps) {
  return (
    <div className="mb-6 flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-2.5">
          <h1
            className="text-xl font-semibold tracking-tight sm:text-2xl"
            style={{ color: 'var(--text-primary)' }}
          >
            {title}
          </h1>
          {badge}
        </div>
        {subtitle !== undefined ? (
          <p className="mt-1 text-sm" style={{ color: 'var(--text-secondary)' }}>
            {subtitle}
          </p>
        ) : null}
      </div>
      {actions !== undefined ? (
        <div className="flex flex-wrap items-center gap-2">{actions}</div>
      ) : null}
    </div>
  )
}

export interface CardProps {
  readonly title?: string
  readonly subtitle?: string
  readonly actions?: ReactNode
  readonly children: ReactNode
  readonly className?: string
  readonly padding?: 'none' | 'sm' | 'md'
}

export function Card({
  title,
  subtitle,
  actions,
  children,
  className = '',
  padding = 'md',
}: CardProps) {
  const padClass = padding === 'none' ? '' : padding === 'sm' ? 'p-4' : 'p-5'
  const hasHeader = title !== undefined || subtitle !== undefined || actions !== undefined
  return (
    <section className={`rt-surface rounded-xl ${className}`}>
      {hasHeader ? (
        <div
          className="flex flex-wrap items-start justify-between gap-3 px-5 py-3.5"
          style={{ borderBottom: '1px solid var(--border-subtle)' }}
        >
          <div className="min-w-0">
            {title !== undefined ? (
              <h2 className="text-sm font-semibold" style={{ color: 'var(--text-primary)' }}>
                {title}
              </h2>
            ) : null}
            {subtitle !== undefined ? (
              <p className="mt-0.5 text-xs" style={{ color: 'var(--text-muted)' }}>
                {subtitle}
              </p>
            ) : null}
          </div>
          {actions !== undefined ? (
            <div className="flex flex-wrap items-center gap-2">{actions}</div>
          ) : null}
        </div>
      ) : null}
      <div className={padClass}>{children}</div>
    </section>
  )
}

export interface StatCardProps {
  readonly label: string
  readonly value: string
  readonly subtext?: string
  readonly badge?: ReactNode
  readonly tone?: SemanticTone
}

export function StatCard({ label, value, subtext, badge, tone }: StatCardProps) {
  const accentColor =
    tone === 'success'
      ? 'var(--success)'
      : tone === 'warning'
        ? 'var(--warning)'
        : tone === 'danger'
          ? 'var(--danger)'
          : tone === 'accent'
            ? 'var(--accent)'
            : undefined

  return (
    <div
      className="rt-surface rounded-xl p-4"
      style={accentColor !== undefined ? { borderTop: `2px solid ${accentColor}` } : undefined}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium tracking-wide uppercase" style={{ color: 'var(--text-muted)' }}>
          {label}
        </span>
        {badge}
      </div>
      <div
        className="mt-2 text-2xl font-semibold tracking-tight tabular-nums"
        style={{ color: 'var(--text-primary)' }}
      >
        {value}
      </div>
      {subtext !== undefined ? (
        <p className="mt-1 text-xs" style={{ color: 'var(--text-secondary)' }}>
          {subtext}
        </p>
      ) : null}
    </div>
  )
}

export interface EmptyStateProps {
  readonly title: string
  readonly description?: string
  readonly action?: ReactNode
}

export function EmptyState({ title, description, action }: EmptyStateProps) {
  return (
    <div
      className="flex flex-col items-center justify-center rounded-xl px-6 py-10 text-center"
      style={{
        backgroundColor: 'var(--bg-elevated)',
        border: '1px dashed var(--border-default)',
      }}
    >
      <p className="text-sm font-medium" style={{ color: 'var(--text-primary)' }}>
        {title}
      </p>
      {description !== undefined ? (
        <p className="mt-1 max-w-md text-xs" style={{ color: 'var(--text-secondary)' }}>
          {description}
        </p>
      ) : null}
      {action !== undefined ? <div className="mt-4">{action}</div> : null}
    </div>
  )
}

export interface ErrorBannerProps {
  readonly error?: unknown
  readonly message?: string
  readonly title?: string
  readonly onRetry?: () => void
}

export function ErrorBanner({
  error,
  message,
  title = 'Something went wrong',
  onRetry,
}: ErrorBannerProps) {
  const detail = message ?? extractErrorMessage(error)
  return (
    <div
      role="alert"
      className="flex flex-wrap items-start justify-between gap-3 rounded-xl px-4 py-3 text-sm"
      style={{
        backgroundColor: 'var(--danger-soft)',
        border: '1px solid var(--danger-border)',
        color: 'var(--danger-fg)',
      }}
    >
      <div>
        <div className="font-semibold">{title}</div>
        <div className="mt-0.5 text-xs opacity-90">{detail}</div>
      </div>
      {onRetry !== undefined ? (
        <Button size="sm" variant="secondary" onClick={onRetry}>
          Retry
        </Button>
      ) : null}
    </div>
  )
}

export interface LoadingStateProps {
  readonly label?: string
  readonly compact?: boolean
}

export function LoadingState({ label = 'Loading…', compact = false }: LoadingStateProps) {
  return (
    <div
      role="status"
      className={`flex items-center justify-center gap-2.5 ${compact ? 'py-4' : 'py-12'}`}
      style={{ color: 'var(--text-secondary)' }}
    >
      <span
        className="inline-block h-4 w-4 animate-spin rounded-full border-2 border-current border-t-transparent"
        aria-hidden="true"
      />
      <span className="text-sm">{label}</span>
    </div>
  )
}

export interface ModalProps {
  readonly open: boolean
  readonly onClose: () => void
  readonly title: string
  readonly subtitle?: string
  readonly maxWidth?: 'sm' | 'md' | 'lg' | 'xl'
  readonly children: ReactNode
  readonly footer?: ReactNode
}

const MODAL_WIDTH_CLASS: Readonly<Record<'sm' | 'md' | 'lg' | 'xl', string>> = {
  sm: 'max-w-md',
  md: 'max-w-xl',
  lg: 'max-w-3xl',
  xl: 'max-w-5xl',
}

export function Modal({
  open,
  onClose,
  title,
  subtitle,
  maxWidth = 'md',
  children,
  footer,
}: ModalProps) {
  const titleId = useId()

  useEffect(() => {
    if (!open) {
      return
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        onClose()
      }
    }
    globalThis.addEventListener('keydown', handleKeyDown)
    return () => {
      globalThis.removeEventListener('keydown', handleKeyDown)
    }
  }, [open, onClose])

  if (!open) {
    return null
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center overflow-y-auto bg-black/65 p-4 backdrop-blur-[2px]"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) {
          onClose()
        }
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className={`flex max-h-[90vh] w-full flex-col rounded-2xl ${MODAL_WIDTH_CLASS[maxWidth]}`}
        style={{
          backgroundColor: 'var(--bg-surface)',
          boxShadow: 'var(--shadow-modal)',
        }}
      >
        <div
          className="flex items-start justify-between gap-4 px-6 py-4"
          style={{ borderBottom: '1px solid var(--border-subtle)' }}
        >
          <div>
            <h2 id={titleId} className="text-base font-semibold" style={{ color: 'var(--text-primary)' }}>
              {title}
            </h2>
            {subtitle !== undefined ? (
              <p className="mt-0.5 text-xs" style={{ color: 'var(--text-secondary)' }}>
                {subtitle}
              </p>
            ) : null}
          </div>
          <Button size="sm" variant="ghost" aria-label="Close modal" onClick={onClose}>
            ✕
          </Button>
        </div>
        <div className="overflow-y-auto px-6 py-4">{children}</div>
        {footer !== undefined ? (
          <div
            className="flex items-center justify-end gap-2 px-6 py-3.5"
            style={{ borderTop: '1px solid var(--border-subtle)' }}
          >
            {footer}
          </div>
        ) : null}
      </div>
    </div>
  )
}

export type DateRangePreset = '-7d' | '-30d' | '-90d' | 'custom'

export interface DateRangeValue {
  readonly preset: DateRangePreset
  readonly from: string
  readonly to: string
  readonly customStartDate: string
  readonly customEndDate: string
  readonly fromMs?: number
  readonly toMs?: number
}

function formatIsoDateInput(date: Date): string {
  const year = date.getUTCFullYear()
  const month = String(date.getUTCMonth() + 1).padStart(2, '0')
  const day = String(date.getUTCDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

export function createDefaultDateRange(preset: Exclude<DateRangePreset, 'custom'> = '-30d'): DateRangeValue {
  const now = new Date()
  const days = preset === '-7d' ? 7 : preset === '-90d' ? 90 : 30
  const start = new Date(now.getTime() - days * 86_400_000)
  return {
    preset,
    from: preset,
    to: '',
    customStartDate: formatIsoDateInput(start),
    customEndDate: formatIsoDateInput(now),
  }
}

export function dateRangeToQueryParams(range: DateRangeValue): {
  readonly from?: string
  readonly to?: string
  readonly from_ms?: number
  readonly to_ms?: number
} {
  if (range.preset === 'custom' && range.fromMs !== undefined && range.toMs !== undefined) {
    return { from_ms: range.fromMs, to_ms: range.toMs }
  }
  return {
    from: range.from,
    ...(range.to.trim().length > 0 && range.to.trim() !== 'now' ? { to: range.to } : {}),
  }
}

function parseDateBoundsMs(startDate: string, endDate: string): { fromMs: number; toMs: number } | null {
  const startMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(startDate)
  const endMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(endDate)
  if (startMatch === null || endMatch === null) {
    return null
  }
  const fromMs = Date.UTC(Number(startMatch[1]), Number(startMatch[2]) - 1, Number(startMatch[3]), 0, 0, 0, 0)
  const toMs = Date.UTC(Number(endMatch[1]), Number(endMatch[2]) - 1, Number(endMatch[3]), 23, 59, 59, 999)
  return { fromMs, toMs }
}

export interface DateRangePickerProps {
  readonly value: DateRangeValue
  readonly onChange: (next: DateRangeValue) => void
}

const DATE_PRESETS: readonly { readonly key: Exclude<DateRangePreset, 'custom'>; readonly label: string }[] = [
  { key: '-7d', label: '7D' },
  { key: '-30d', label: '30D' },
  { key: '-90d', label: '90D' },
]

export function DateRangePicker({ value, onChange }: DateRangePickerProps) {
  const [customStart, setCustomStart] = useState(value.customStartDate)
  const [customEnd, setCustomEnd] = useState(value.customEndDate)
  const [validationError, setValidationError] = useState<string | null>(null)

  const selectPreset = (preset: Exclude<DateRangePreset, 'custom'>) => {
    setValidationError(null)
    onChange({
      ...value,
      preset,
      from: preset,
      to: '',
      fromMs: undefined,
      toMs: undefined,
    })
  }

  const applyCustom = (nextStart: string, nextEnd: string) => {
    setCustomStart(nextStart)
    setCustomEnd(nextEnd)
    const bounds = parseDateBoundsMs(nextStart, nextEnd)
    if (bounds === null) {
      setValidationError('Use YYYY-MM-DD start and end dates')
      return
    }
    const validation = validateDateRangeMs(bounds.fromMs, bounds.toMs)
    if (!validation.valid) {
      setValidationError(validation.errors[0]?.message ?? 'Invalid date range')
      return
    }
    setValidationError(null)
    onChange({
      preset: 'custom',
      from: new Date(bounds.fromMs).toISOString(),
      to: new Date(bounds.toMs).toISOString(),
      customStartDate: nextStart,
      customEndDate: nextEnd,
      fromMs: bounds.fromMs,
      toMs: bounds.toMs,
    })
  }

  return (
    <div className="flex flex-col items-end gap-1.5">
      <div
        className="inline-flex flex-wrap items-center gap-1 rounded-lg p-1"
        style={{
          backgroundColor: 'var(--bg-elevated)',
          border: '1px solid var(--border-default)',
        }}
      >
        {DATE_PRESETS.map((preset) => {
          const active = value.preset === preset.key
          return (
            <button
              key={preset.key}
              type="button"
              onClick={() => selectPreset(preset.key)}
              aria-pressed={active}
              className="rounded-md px-2.5 py-1 text-xs font-medium transition-colors"
              style={
                active
                  ? { backgroundColor: 'var(--accent)', color: '#ffffff' }
                  : { color: 'var(--text-secondary)' }
              }
            >
              {preset.label}
            </button>
          )
        })}
        <button
          type="button"
          onClick={() => applyCustom(customStart, customEnd)}
          aria-pressed={value.preset === 'custom'}
          className="rounded-md px-2.5 py-1 text-xs font-medium transition-colors"
          style={
            value.preset === 'custom'
              ? { backgroundColor: 'var(--accent)', color: '#ffffff' }
              : { color: 'var(--text-secondary)' }
          }
        >
          Custom
        </button>
      </div>
      {value.preset === 'custom' ? (
        <div className="flex flex-wrap items-center gap-1.5 text-xs">
          <input
            type="date"
            aria-label="Start date"
            className="rt-input py-1 text-xs"
            value={customStart}
            onChange={(event) => applyCustom(event.target.value, customEnd)}
          />
          <span style={{ color: 'var(--text-muted)' }}>to</span>
          <input
            type="date"
            aria-label="End date"
            className="rt-input py-1 text-xs"
            value={customEnd}
            onChange={(event) => applyCustom(customStart, event.target.value)}
          />
        </div>
      ) : null}
      {validationError !== null ? (
        <p role="alert" className="text-xs" style={{ color: 'var(--danger-fg)' }}>
          {validationError}
        </p>
      ) : null}
    </div>
  )
}

export interface CopyButtonProps {
  readonly text: string
  readonly label?: string
  readonly copiedLabel?: string
  readonly size?: ButtonSize
}

export function CopyButton({
  text,
  label = 'Copy',
  copiedLabel = 'Copied!',
  size = 'sm',
}: CopyButtonProps) {
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle')
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (timerRef.current !== null) {
        globalThis.clearTimeout(timerRef.current)
        timerRef.current = null
      }
    }
  }, [])

  const handleCopy = async () => {
    let succeeded = false
    if (typeof navigator !== 'undefined' && navigator.clipboard !== undefined) {
      try {
        await navigator.clipboard.writeText(text)
        succeeded = true
      } catch {
        succeeded = false
      }
    }
    if (!mountedRef.current) {
      return
    }
    if (!succeeded && typeof document !== 'undefined') {
      const textarea = document.createElement('textarea')
      try {
        textarea.value = text
        textarea.setAttribute('readonly', '')
        textarea.style.position = 'fixed'
        textarea.style.top = '-9999px'
        textarea.style.left = '-9999px'
        textarea.style.opacity = '0'
        document.body.appendChild(textarea)
        textarea.select()
        succeeded = typeof document.execCommand === 'function' && document.execCommand('copy')
      } catch {
        succeeded = false
      } finally {
        textarea.value = ''
        textarea.remove()
      }
    }
    if (!mountedRef.current) {
      return
    }
    if (timerRef.current !== null) {
      globalThis.clearTimeout(timerRef.current)
    }
    setCopyState(succeeded ? 'copied' : 'failed')
    timerRef.current = globalThis.setTimeout(() => {
      if (!mountedRef.current) {
        return
      }
      setCopyState('idle')
      timerRef.current = null
    }, 2000)
  }

  const displayLabel =
    copyState === 'copied' ? copiedLabel : copyState === 'failed' ? 'Copy failed' : label

  return (
    <Button size={size} variant="secondary" onClick={() => void handleCopy()}>
      {displayLabel}
    </Button>
  )
}

export interface JsonViewerProps {
  readonly data: unknown
  readonly maxHeight?: string
  readonly label?: string
}

export function JsonViewer({ data, maxHeight = '280px', label }: JsonViewerProps) {
  let formatted: string
  try {
    formatted = JSON.stringify(data, null, 2)
  } catch {
    formatted = String(data)
  }

  return (
    <div
      className="overflow-hidden rounded-lg"
      style={{
        backgroundColor: 'var(--bg-input)',
        border: '1px solid var(--border-default)',
      }}
    >
      <div
        className="flex items-center justify-between px-3 py-1.5 text-xs"
        style={{ borderBottom: '1px solid var(--border-subtle)', color: 'var(--text-muted)' }}
      >
        <span className="font-mono">{label ?? 'JSON'}</span>
        <CopyButton text={formatted} size="sm" />
      </div>
      <pre
        className="overflow-auto p-3 font-mono text-xs leading-relaxed"
        style={{ maxHeight, color: 'var(--text-primary)' }}
      >
        {formatted}
      </pre>
    </div>
  )
}

export interface FieldLabelProps {
  readonly htmlFor?: string
  readonly label: string
  readonly hint?: string
  readonly error?: string
  readonly required?: boolean
  readonly children: ReactNode
}

export function FieldLabel({
  htmlFor,
  label,
  hint,
  error,
  required = false,
  children,
}: FieldLabelProps) {
  return (
    <div className="flex flex-col gap-1.5">
      <label
        htmlFor={htmlFor}
        className="text-xs font-medium"
        style={{ color: 'var(--text-secondary)' }}
      >
        {label}
        {required ? (
          <span className="ml-0.5" style={{ color: 'var(--danger)' }}>
            *
          </span>
        ) : null}
      </label>
      {children}
      {error !== undefined && error.length > 0 ? (
        <p role="alert" className="text-xs" style={{ color: 'var(--danger-fg)' }}>
          {error}
        </p>
      ) : hint !== undefined ? (
        <p className="text-xs" style={{ color: 'var(--text-muted)' }}>
          {hint}
        </p>
      ) : null}
    </div>
  )
}

export interface ToggleSwitchProps {
  readonly checked: boolean
  readonly onChange: (checked: boolean) => void
  readonly disabled?: boolean
  readonly label: string
}

export function ToggleSwitch({ checked, onChange, disabled = false, label }: ToggleSwitchProps) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className="relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full transition-colors disabled:cursor-not-allowed disabled:opacity-50"
      style={{
        backgroundColor: checked ? 'var(--success)' : 'var(--bg-subtle)',
        border: `1px solid ${checked ? 'var(--success-border)' : 'var(--border-strong)'}`,
      }}
    >
      <span
        className="inline-block h-3.5 w-3.5 rounded-full bg-white shadow transition-transform"
        style={{
          transform: checked ? 'translateX(17px)' : 'translateX(2px)',
        }}
      />
    </button>
  )
}
