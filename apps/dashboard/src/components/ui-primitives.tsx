import { useEffect, useId, useRef, useState } from 'react'
import type { ButtonHTMLAttributes, ReactNode } from 'react'
import { CalendarDays, Check, ChevronDown } from 'lucide-react'
import { PopoverContent, PopoverRoot, PopoverTrigger } from './popover'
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
    border: 'var(--border-subtle)',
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
      className={`inline-flex items-center gap-1 rounded px-2 py-0.5 text-[11px] font-medium whitespace-nowrap ${className}`}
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
  const sizeClass = size === 'sm' ? 'min-h-8 px-2.5 py-1 text-xs' : 'min-h-9 px-3.5 py-1.5 text-[13px]'
  const variantClass =
    variant === 'primary'
      ? 'rt-btn-primary'
      : variant === 'danger'
        ? 'rt-btn-danger'
        : variant === 'ghost'
          ? 'rt-btn-ghost'
          : 'rt-btn-secondary'

  return (
    <button
      type={type}
      disabled={disabled === true || loading}
      className={`inline-flex cursor-pointer items-center justify-center gap-1.5 rounded-lg font-medium disabled:cursor-not-allowed disabled:opacity-50 ${variantClass} ${sizeClass} ${className}`}
      style={style}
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
    <div className="mb-5 flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-2">
          <h1
            className="text-2xl font-semibold tracking-[-0.035em] sm:text-[26px]"
            style={{ color: 'var(--text-primary)' }}
          >
            {title}
          </h1>
          {badge}
        </div>
        {subtitle !== undefined ? (
          <p className="mt-1 text-[13px] leading-5" style={{ color: 'var(--text-secondary)' }}>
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
    <section className={`rt-surface min-w-0 ${className}`}>
      {hasHeader ? (
        <div
          className="flex flex-wrap items-start justify-between gap-3 px-5 py-4"
          style={{ borderBottom: '1px solid var(--border-subtle)' }}
        >
          <div className="min-w-0">
            {title !== undefined ? (
              <h2 className="text-[15px] font-semibold tracking-tight" style={{ color: 'var(--text-primary)' }}>
                {title}
              </h2>
            ) : null}
            {subtitle !== undefined ? (
              <p className="mt-1 text-xs leading-5 [overflow-wrap:anywhere]" style={{ color: 'var(--text-muted)' }}>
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
  readonly icon?: ReactNode
  readonly subtext?: string
  readonly badge?: ReactNode
  readonly tone?: SemanticTone
}

export function StatCard({ label, value, subtext, badge, icon, tone = 'neutral' }: StatCardProps) {
  const colors = BADGE_TONE_STYLES[tone]
  return (
    <div className="rt-surface min-w-0 p-3 sm:p-4">
      <div className="flex items-center justify-between gap-2">
        <span className="flex items-center gap-2 text-xs font-medium text-[var(--text-secondary)]">
          {icon && <span className="grid size-7 shrink-0 place-items-center rounded-lg"
            style={{ backgroundColor: colors.bg, color: colors.fg }}>{icon}</span>}
          {label}
        </span>
        {badge}
      </div>
      <div
        title={value}
        className="mt-1.5 truncate text-lg font-semibold tracking-tight tabular-nums sm:text-xl"
        style={{ color: 'var(--text-primary)' }}
      >
        {value}
      </div>
      {subtext !== undefined ? (
        <p className="mt-1 text-xs text-[var(--text-muted)]">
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
      className="flex flex-col items-center justify-center rounded-lg px-6 py-10 text-center"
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
  title = 'Request failed',
  onRetry,
}: ErrorBannerProps) {
  const detail = message ?? extractErrorMessage(error)
  return (
    <div
      role="alert"
      className="flex flex-wrap items-start justify-between gap-3 rounded-lg px-4 py-3 text-sm"
      style={{
        backgroundColor: 'var(--danger-soft)',
        border: '1px solid var(--danger-border)',
        color: 'var(--danger-fg)',
      }}
    >
      <div className="min-w-0">
        <div className="text-xs font-semibold">{title}</div>
        <div className="mt-0.5 text-xs break-words opacity-90">{detail}</div>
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
      aria-live="polite"
      className={`flex items-center justify-center gap-2 ${compact ? 'py-4' : 'py-10'}`}
      style={{ color: 'var(--text-secondary)' }}
    >
      <span
        className="inline-block h-3.5 w-3.5 animate-spin rounded-full border-2 border-current border-t-transparent"
        aria-hidden="true"
      />
      <span className="text-xs">{label}</span>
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
      className="fixed inset-0 z-50 flex items-center justify-center overflow-y-auto overscroll-contain bg-slate-950/35 p-4 backdrop-blur-[2px]"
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
        className={`flex max-h-[90vh] w-full flex-col overscroll-contain rounded-xl ${MODAL_WIDTH_CLASS[maxWidth]}`}
        style={{
          backgroundColor: 'var(--bg-surface)',
          boxShadow: 'var(--shadow-modal)',
        }}
      >
        <div
          className="flex items-start justify-between gap-4 px-5 py-4"
          style={{ borderBottom: '1px solid var(--border-subtle)' }}
        >
          <div className="min-w-0">
            <h2 id={titleId} className="text-sm font-semibold" style={{ color: 'var(--text-primary)' }}>
              {title}
            </h2>
            {subtitle !== undefined ? (
              <p className="mt-0.5 text-xs" style={{ color: 'var(--text-secondary)' }}>
                {subtitle}
              </p>
            ) : null}
          </div>
          <Button size="sm" variant="ghost" aria-label="Close modal" onClick={onClose}>
            <svg
              viewBox="0 0 16 16"
              className="h-3.5 w-3.5"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.6"
              strokeLinecap="round"
              aria-hidden="true"
            >
              <path d="M4 4l8 8M12 4l-8 8" />
            </svg>
          </Button>
        </div>
        <div className="rt-scrollbar overflow-y-auto overscroll-contain px-5 py-4">{children}</div>
        {footer !== undefined ? (
          <div
            className="flex items-center justify-end gap-2 px-5 py-3"
            style={{ borderTop: '1px solid var(--border-subtle)' }}
          >
            {footer}
          </div>
        ) : null}
      </div>
    </div>
  )
}

export type DateRangePreset = '-1d' | '-7d' | '-14d' | '-30d' | '-90d' | 'custom'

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

export function createDefaultDateRange(
  preset: Exclude<DateRangePreset, 'custom'> = '-30d',
): DateRangeValue {
  const now = new Date()
  const days =
    preset === '-1d' ? 1 : preset === '-7d' ? 7 : preset === '-14d' ? 14 : preset === '-90d' ? 90 : 30
  // A preset includes today. The API treats a date string as midnight UTC.
  const start = new Date(now.getTime() - (days - 1) * 86_400_000)
  return {
    preset,
    from: formatIsoDateInput(start),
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
  readonly value: DateRangeValue | undefined
  readonly onReset?: () => void
  readonly onChange: (next: DateRangeValue) => void
}

const DATE_PRESETS = [
  { key: '-1d', label: 'Today' },
  { key: '-7d', label: 'Last 7 days' },
  { key: '-14d', label: 'Last 14 days' },
  { key: '-30d', label: 'Last 30 days' },
  { key: '-90d', label: 'Last 90 days' },
] as const

export function dateRangeLabel(value: DateRangeValue) {
  const preset = DATE_PRESETS.find((item) => item.key === value.preset)
  return preset?.label ?? `${value.customStartDate} – ${value.customEndDate}`
}

export function DateRangePicker({ value: selected, onChange, onReset }: DateRangePickerProps) {
  const value = selected ?? createDefaultDateRange()
  const [open, setOpen] = useState(false)
  const [customStart, setCustomStart] = useState(value.customStartDate)
  const [customEnd, setCustomEnd] = useState(value.customEndDate)
  const [error, setError] = useState('')
  const label = selected ? dateRangeLabel(selected) : 'Report dates'

  const applyCustom = () => {
    const bounds = parseDateBoundsMs(customStart, customEnd)
    if (bounds === null) {
      setError('Choose a start and end date.')
      return
    }
    const validation = validateDateRangeMs(bounds.fromMs, bounds.toMs)
    if (!validation.valid) {
      setError(validation.errors[0]?.message ?? 'Choose an end date after the start date.')
      return
    }
    onChange({
      preset: 'custom',
      from: new Date(bounds.fromMs).toISOString(),
      to: new Date(bounds.toMs).toISOString(),
      customStartDate: customStart,
      customEndDate: customEnd,
      ...bounds,
    })
    setOpen(false)
  }

  return (
    <PopoverRoot open={open} onOpenChange={(next) => {
      if (next) {
        setCustomStart(value.customStartDate)
        setCustomEnd(value.customEndDate)
        setError('')
      }
      setOpen(next)
    }}>
      <PopoverTrigger asChild>
        <Button aria-label={`Date range, ${label}`} className="whitespace-nowrap">
          <CalendarDays size={15} />{label}<ChevronDown size={14} className="text-[var(--text-muted)]" />
        </Button>
      </PopoverTrigger>
      <PopoverContent aria-label="Date range" className="w-[320px]">
        <div role="group" aria-label="Date range presets">
          {onReset && <button type="button" className="rt-menu-item justify-between" aria-pressed={!selected}
            onClick={()=>{onReset();setOpen(false)}}>
            Report dates{!selected && <Check size={15}/>}
          </button>}
          {DATE_PRESETS.map((item) => (
            <button key={item.key} type="button" aria-pressed={selected?.preset === item.key}
              className="rt-menu-item justify-between"
              onClick={() => {
                onChange(createDefaultDateRange(item.key))
                setOpen(false)
              }}>
              {item.label}
              {item.key === selected?.preset && <Check size={15} />}
            </button>
          ))}
        </div>
        <div className="mt-1 space-y-2.5 border-t border-[var(--border-subtle)] px-2 py-3">
          <div className="text-xs font-medium text-[var(--text-secondary)]">Custom range · UTC</div>
          <div className="grid grid-cols-2 gap-2">
            <input type="date" aria-label="Start date" className="rt-input min-w-0"
              value={customStart} onChange={(event) => setCustomStart(event.target.value)} />
            <input type="date" aria-label="End date" className="rt-input min-w-0"
              value={customEnd} onChange={(event) => setCustomEnd(event.target.value)} />
          </div>
          {error && <p role="alert" className="text-xs text-[var(--danger-fg)]">{error}</p>}
          <Button variant="primary" className="w-full" onClick={applyCustom}>Apply dates</Button>
        </div>
      </PopoverContent>
    </PopoverRoot>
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
      className="overflow-hidden rounded-md"
      style={{
        backgroundColor: 'var(--bg-input)',
        border: '1px solid var(--border-subtle)',
      }}
    >
      <div
        className="flex items-center justify-between px-3 py-1.5 text-xs"
        style={{ borderBottom: '1px solid var(--border-subtle)', color: 'var(--text-muted)' }}
      >
        <span className="font-mono" translate="no">
          {label ?? 'JSON'}
        </span>
        <CopyButton text={formatted} size="sm" />
      </div>
      <pre
        className="rt-scrollbar overflow-auto p-3 font-mono text-xs leading-relaxed"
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
    <div className="flex flex-col gap-1">
      <label
        htmlFor={htmlFor}
        className="text-xs font-medium"
        style={{ color: 'var(--text-secondary)' }}
      >
        {label}
        {required ? (
          <span className="ml-0.5" style={{ color: 'var(--danger)' }} aria-hidden="true">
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
      className="relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full transition-[background-color,border-color] duration-150 disabled:cursor-not-allowed disabled:opacity-50"
      style={{
        backgroundColor: checked ? 'var(--accent)' : 'var(--bg-subtle)',
        border: `1px solid ${checked ? 'var(--accent-border)' : 'var(--border-strong)'}`,
      }}
    >
      <span
        className="inline-block h-3.5 w-3.5 rounded-full bg-white transition-transform duration-150"
        style={{
          transform: checked ? 'translateX(17px)' : 'translateX(2px)',
        }}
      />
    </button>
  )
}
