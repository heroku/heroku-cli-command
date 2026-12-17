import type {ErrorEvent} from '@sentry/node'

import {
  CREDENTIAL_PATTERNS,
  GDPR_FIELDS,
  HEROKU_FIELDS,
  HOME_PATH_PATTERNS,
  PCI_FIELDS,
  PII_PATTERNS,
  Scrubber,
} from '@heroku/js-blanket'
import * as Sentry from '@sentry/node'
import {readFileSync} from 'node:fs'
import {dirname, join} from 'node:path'
import {fileURLToPath} from 'node:url'

import type {CredentialStore} from './credential-storage-selector.js'

const DSN
  = 'https://4eb3812769d649a09ae76ef3fcd03dbb@o4508609692368896.ingest.us.sentry.io/4511095245832192'

// Credential patterns run before the PII patterns, so a URL's username and
// password are replaced together before the email pattern can match part of them.
// The home path patterns replace the user name in paths in error text and stack frames.
const scrubber = new Scrubber({
  fields: [...HEROKU_FIELDS, ...GDPR_FIELDS, ...PCI_FIELDS],
  patterns: [...CREDENTIAL_PATTERNS, ...PII_PATTERNS, ...HOME_PATH_PATTERNS],
})

/** Indirection so tests can `sinon.stub` without stubbing the ESM `@sentry/node` namespace. */
export const credentialSentrySdk = {
  captureException: Sentry.captureException.bind(Sentry),
  flush: Sentry.flush.bind(Sentry),
  getClient: Sentry.getClient.bind(Sentry),
  init: Sentry.init.bind(Sentry),
}

let releaseCache: string | undefined
let sentryClient: ReturnType<typeof Sentry.init> | undefined

function readPackageVersion(): string {
  if (releaseCache !== undefined) {
    return releaseCache
  }

  const dir = dirname(fileURLToPath(import.meta.url))
  const pkgPath = join(dir, '../../../package.json')
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as {version?: string}
  releaseCache = pkg.version ?? 'unknown'
  return releaseCache
}

const OPT_OUT_VALUES = new Set(['1', 'true', 'yes'])

/** Whether an opt-out variable is set to turn telemetry off, as the Heroku CLI reads it. */
function isOptOut(value: string | undefined): boolean {
  return value !== undefined && OPT_OUT_VALUES.has(value.trim().toLowerCase())
}

export function shouldReportCredentialErrorsToSentry(): boolean {
  if (process.env.CI === 'true') {
    return false
  }

  if (process.env.NODE_ENV === 'test') {
    return false
  }

  if (process.env.IS_HEROKU_TEST_ENV === 'true') {
    return false
  }

  if (isOptOut(process.env.DISABLE_TELEMETRY) || isOptOut(process.env.DO_NOT_TRACK)) {
    return false
  }

  return true
}

function ensureCredentialSentryInitialized(): void {
  if (!shouldReportCredentialErrorsToSentry()) {
    return
  }

  if (sentryClient || credentialSentrySdk.getClient()) {
    return
  }

  const isDev = process.env.IS_DEV_ENVIRONMENT === 'true'

  sentryClient = credentialSentrySdk.init({
    beforeSend(event) {
      const scrubbed
        = scrubber.scrub(event as unknown as Record<string, unknown>).data
      return scrubbed as unknown as ErrorEvent
    },
    // Reports only the credential errors captured here, with no process-wide
    // error handlers or breadcrumbs.
    defaultIntegrations: false,
    dsn: DSN,
    environment: isDev ? 'development' : 'production',
    // The machine's hostname often contains the user's name.
    includeServerName: false,
    release: `@heroku-cli/command@${readPackageVersion()}`,
    skipOpenTelemetrySetup: true,
  })
}

export type CredentialSentryOperation = 'getAuth' | 'listKeychainAccounts' | 'removeAuth' | 'saveAuth'

export async function reportCredentialStoreError(
  error: unknown,
  context: {credentialStore: CredentialStore; operation: CredentialSentryOperation},
): Promise<void> {
  if (!shouldReportCredentialErrorsToSentry()) {
    return
  }

  try {
    ensureCredentialSentryInitialized()
    credentialSentrySdk.captureException(error, {
      tags: {
        component: 'heroku-cli-command',
        credential_operation: context.operation,
        credential_store: context.credentialStore,
      },
    })
    await credentialSentrySdk.flush(2000)
    await credentialSentrySdk.getClient()?.close()
    // Clear the cached client so it can be re-initialized on the next error
    sentryClient = undefined
  } catch {
    // avoid impacting credential flows if Sentry fails
  }
}
