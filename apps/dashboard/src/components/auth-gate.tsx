import { useState } from 'react'
import type { ReactNode } from 'react'
import { useForm } from '@tanstack/react-form'
import { validateAuthLogin, validateAuthSetup } from '../lib'
import { useAuth, useTheme } from '../state'
import { Button, ErrorBanner, FieldLabel, LoadingState, extractErrorMessage } from './ui-primitives'

function BrandLogo() {
  return (
    <div className="flex items-center gap-2.5">
      <div
        className="flex h-9 w-9 items-center justify-center rounded-xl font-bold text-white shadow-sm"
        style={{ backgroundColor: 'var(--accent)' }}
      >
        <svg viewBox="0 0 24 24" className="h-5 w-5" fill="none" aria-hidden="true">
          <path
            d="M6 18V6h5.5a4 4 0 0 1 0 8H9.5v4H6zm3.5-7h2a1.5 1.5 0 0 0 0-3h-2v3zm5.2 2.4L18.5 18h-3.6l-3.2-4.6h3z"
            fill="currentColor"
          />
        </svg>
      </div>
      <div>
        <div className="text-base font-semibold tracking-tight" style={{ color: 'var(--text-primary)' }}>
          Ratata
        </div>
        <div className="text-xs" style={{ color: 'var(--text-muted)' }}>
          Product Analytics &amp; Flags
        </div>
      </div>
    </div>
  )
}

function SetupAdminForm() {
  const { setupAdmin } = useAuth()
  const [serverError, setServerError] = useState<string | null>(null)
  const [validationErrors, setValidationErrors] = useState<Readonly<Record<string, string>>>({})

  const form = useForm({
    defaultValues: {
      email: '',
      name: '',
      password: '',
      confirmPassword: '',
    },
    onSubmit: async ({ value }) => {
      setServerError(null)
      const trimmedName = value.name.trim()
      const payload = {
        email: value.email.trim(),
        password: value.password,
        ...(trimmedName.length > 0 ? { name: trimmedName } : {}),
      }
      const check = validateAuthSetup(payload)
      const issues: Record<string, string> = {}
      if (!check.valid) {
        for (const issue of check.errors) {
          issues[issue.field] ??= issue.message
        }
      }
      if (value.password !== value.confirmPassword) {
        issues['confirmPassword'] = 'Passwords must match'
      }
      if (Object.keys(issues).length > 0) {
        setValidationErrors(issues)
        return
      }
      setValidationErrors({})
      try {
        await setupAdmin(payload)
      } catch (err) {
        setServerError(extractErrorMessage(err, 'Unable to create admin account'))
      }
    },
  })

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault()
        event.stopPropagation()
        void form.handleSubmit()
      }}
      className="space-y-4"
      noValidate
    >
      <div>
        <h1 className="text-lg font-semibold" style={{ color: 'var(--text-primary)' }}>
          Create Administrator Account
        </h1>
        <p className="mt-1 text-xs" style={{ color: 'var(--text-secondary)' }}>
          First-run setup: configure the owner account for this Ratata instance.
        </p>
      </div>

      {serverError !== null ? <ErrorBanner title="Setup failed" message={serverError} /> : null}

      <form.Field name="email">
        {(field) => (
          <FieldLabel
            htmlFor="setup-email"
            label="Admin Email"
            required
            error={validationErrors['email']}
          >
            <input
              id="setup-email"
              type="email"
              autoComplete="email"
              placeholder="admin@company.com"
              className="rt-input w-full"
              value={field.state.value}
              onChange={(event) => field.handleChange(event.target.value)}
            />
          </FieldLabel>
        )}
      </form.Field>

      <form.Field name="name">
        {(field) => (
          <FieldLabel htmlFor="setup-name" label="Display Name (optional)" error={validationErrors['name']}>
            <input
              id="setup-name"
              type="text"
              autoComplete="name"
              placeholder="Founder"
              className="rt-input w-full"
              value={field.state.value}
              onChange={(event) => field.handleChange(event.target.value)}
            />
          </FieldLabel>
        )}
      </form.Field>

      <form.Field name="password">
        {(field) => (
          <FieldLabel
            htmlFor="setup-password"
            label="Password"
            hint="At least 8 characters"
            required
            error={validationErrors['password']}
          >
            <input
              id="setup-password"
              type="password"
              autoComplete="new-password"
              placeholder="••••••••"
              className="rt-input w-full"
              value={field.state.value}
              onChange={(event) => field.handleChange(event.target.value)}
            />
          </FieldLabel>
        )}
      </form.Field>

      <form.Field name="confirmPassword">
        {(field) => (
          <FieldLabel
            htmlFor="setup-confirm-password"
            label="Confirm Password"
            required
            error={validationErrors['confirmPassword']}
          >
            <input
              id="setup-confirm-password"
              type="password"
              autoComplete="new-password"
              placeholder="••••••••"
              className="rt-input w-full"
              value={field.state.value}
              onChange={(event) => field.handleChange(event.target.value)}
            />
          </FieldLabel>
        )}
      </form.Field>

      <form.Subscribe selector={(state) => state.isSubmitting}>
        {(isSubmitting) => (
          <Button type="submit" variant="primary" loading={isSubmitting} className="w-full">
            Create Admin Account
          </Button>
        )}
      </form.Subscribe>
    </form>
  )
}

function LoginForm() {
  const { login } = useAuth()
  const [serverError, setServerError] = useState<string | null>(null)
  const [validationErrors, setValidationErrors] = useState<Readonly<Record<string, string>>>({})

  const form = useForm({
    defaultValues: {
      email: '',
      password: '',
    },
    onSubmit: async ({ value }) => {
      setServerError(null)
      const payload = {
        email: value.email.trim(),
        password: value.password,
      }
      const check = validateAuthLogin(payload)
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
        await login(payload)
      } catch (err) {
        setServerError(extractErrorMessage(err, 'Invalid credentials'))
      }
    },
  })

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault()
        event.stopPropagation()
        void form.handleSubmit()
      }}
      className="space-y-4"
      noValidate
    >
      <div>
        <h1 className="text-lg font-semibold" style={{ color: 'var(--text-primary)' }}>
          Sign in to Ratata
        </h1>
        <p className="mt-1 text-xs" style={{ color: 'var(--text-secondary)' }}>
          Authenticate with your administrator credentials to access analytics and flags.
        </p>
      </div>

      {serverError !== null ? <ErrorBanner title="Sign in failed" message={serverError} /> : null}

      <form.Field name="email">
        {(field) => (
          <FieldLabel htmlFor="login-email" label="Email" required error={validationErrors['email']}>
            <input
              id="login-email"
              type="email"
              autoComplete="email"
              placeholder="admin@company.com"
              className="rt-input w-full"
              value={field.state.value}
              onChange={(event) => field.handleChange(event.target.value)}
            />
          </FieldLabel>
        )}
      </form.Field>

      <form.Field name="password">
        {(field) => (
          <FieldLabel
            htmlFor="login-password"
            label="Password"
            required
            error={validationErrors['password']}
          >
            <input
              id="login-password"
              type="password"
              autoComplete="current-password"
              placeholder="••••••••"
              className="rt-input w-full"
              value={field.state.value}
              onChange={(event) => field.handleChange(event.target.value)}
            />
          </FieldLabel>
        )}
      </form.Field>

      <form.Subscribe selector={(state) => state.isSubmitting}>
        {(isSubmitting) => (
          <Button type="submit" variant="primary" loading={isSubmitting} className="w-full">
            Sign In
          </Button>
        )}
      </form.Subscribe>
    </form>
  )
}

export interface AuthGateProps {
  readonly children: ReactNode
}

export function AuthGate({ children }: AuthGateProps) {
  const auth = useAuth()
  const { theme, toggleTheme } = useTheme()

  if (auth.status === 'authenticated') {
    return <>{children}</>
  }

  return (
    <div
      className="flex min-h-screen flex-col items-center justify-center p-4"
      style={{ backgroundColor: 'var(--bg-app)' }}
    >
      <div className="mb-6 flex w-full max-w-md items-center justify-between">
        <BrandLogo />
        <Button size="sm" variant="ghost" onClick={toggleTheme} aria-label="Toggle color theme">
          {theme === 'dark' ? 'Light mode' : 'Dark mode'}
        </Button>
      </div>

      <div className="rt-surface w-full max-w-md rounded-2xl p-6">
        {auth.status === 'loading' ? (
          <LoadingState label="Checking authentication status…" />
        ) : auth.status === 'error' ? (
          <ErrorBanner
            title="Unable to reach Ratata server"
            error={auth.error}
            onRetry={auth.retryAuth}
          />
        ) : auth.status === 'setup_required' ? (
          <SetupAdminForm />
        ) : (
          <LoginForm />
        )}
      </div>
    </div>
  )
}
