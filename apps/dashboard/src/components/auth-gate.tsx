import { useState } from 'react'
import type { ReactNode } from 'react'
import { useForm } from '@tanstack/react-form'
import { validateAuthLogin, validateAuthSetup } from '../lib'
import { useAuth, useTheme } from '../state'
import { Button, ErrorBanner, FieldLabel, LoadingState, extractErrorMessage } from './ui-primitives'
import { Moon, Sun } from 'lucide-react'
import { Brand } from './brand'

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
        <h1 className="text-[22px] font-semibold tracking-tight" style={{ color: 'var(--text-primary)' }}>
          Create Administrator Account
        </h1>
        <p className="mt-1 text-[13px] leading-5" style={{ color: 'var(--text-secondary)' }}>
          Set up your workspace with an administrator email and password.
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
              className="rt-input h-10 w-full"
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
              className="rt-input h-10 w-full"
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
              className="rt-input h-10 w-full"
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
              className="rt-input h-10 w-full"
              value={field.state.value}
              onChange={(event) => field.handleChange(event.target.value)}
            />
          </FieldLabel>
        )}
      </form.Field>

      <form.Subscribe selector={(state) => state.isSubmitting}>
        {(isSubmitting) => (
          <Button type="submit" variant="primary" loading={isSubmitting} className="h-10 w-full">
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
        <h1 className="text-[22px] font-semibold tracking-tight" style={{ color: 'var(--text-primary)' }}>
          Sign in to Ratata
        </h1>
        <p className="mt-1 text-[13px] leading-5" style={{ color: 'var(--text-secondary)' }}>
          Use your administrator account to open your workspace.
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
              className="rt-input h-10 w-full"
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
              className="rt-input h-10 w-full"
              value={field.state.value}
              onChange={(event) => field.handleChange(event.target.value)}
            />
          </FieldLabel>
        )}
      </form.Field>

      <form.Subscribe selector={(state) => state.isSubmitting}>
        {(isSubmitting) => (
          <Button type="submit" variant="primary" loading={isSubmitting} className="h-10 w-full">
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
        <Brand />
        <Button size="sm" variant="ghost" onClick={toggleTheme} aria-label="Toggle color theme">
          {theme === 'dark' ? <Sun size={17} /> : <Moon size={17} />}
        </Button>
      </div>

      <div className="rt-surface w-full max-w-md p-6 sm:p-8">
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
