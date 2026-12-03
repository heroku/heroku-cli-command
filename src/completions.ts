import {nativeStorageSelected, resolveStoredAuth} from '@heroku/heroku-credential-manager'
import {type HerokuApiClientOptions, HerokuSDK} from '@heroku/sdk'
import {execSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {readFile} from 'node:fs/promises'
import path from 'node:path'

import type {Completion, CompletionContext} from './completion-types.js'

import {getAuth} from './credential-manager.js'
import {resolveEnvToken} from './env-auth.js'
import {readLoginStateOrDefault} from './login-state-coordinator.js'
import {vars} from './vars.js'

export const oneDay = 60 * 60 * 24

/**
 * Upper bound (ms) on each asynchronous step of a completion: the auth lookup
 * and each API request. The SDK otherwise defaults to a 30s-per-attempt timeout
 * with retries, so a stale network could block a TAB for well over a minute. We
 * abort after this deadline and offer nothing instead. A synchronous keychain
 * read blocks the event loop, so it isn't covered.
 */
const COMPLETION_TIMEOUT_MS = 2500

/**
 * The auth token for this process, memoized.
 *
 * Each `autocomplete:__suggest` invocation completes exactly one flag, calling
 * both `cacheKey` (which needs the token) and `options` (which needs an authed
 * client) once each. Resolving auth separately in each would read the keychain /
 * netrc twice per TAB — two `security` touches on macOS. Resolve it once and
 * share.
 */
let tokenPromise: Promise<string | undefined> | undefined

/**
 * Race a promise against the completion deadline, so a slow netrc read (a stale
 * network mount, say) is treated as "no auth" rather than hanging the TAB. This
 * can't interrupt a synchronous call: the platform keychain helpers run with
 * `spawnSync`, and the timer only fires once they return.
 */
async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout>
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error('completion auth resolution timed out'))
    }, ms)
  })
  try {
    return await Promise.race([promise, deadline])
  } finally {
    clearTimeout(timer!)
  }
}

/**
 * The token for the Platform API at `vars.apiHost`: `HEROKU_API_KEY`, then the
 * stored credential the CLI's commands use (login state, keychain, netrc). Never
 * prompts, and only reads: a TAB doesn't print the `HEROKU_API_TOKEN` warning or
 * clean up stale login state, which commands do.
 */
async function lookUpToken(ctx: CompletionContext): Promise<string | undefined> {
  const envToken = resolveEnvToken(() => {})
  if (envToken) return envToken

  const auth = await resolveStoredAuth({
    dataDir: ctx.config.dataDir,
    host: vars.apiHost,
    storage: {getAuth, hasNativeStorage: nativeStorageSelected, readLoginState: readLoginStateOrDefault},
  })
  return auth.found ? auth.token : undefined
}

/**
 * The auth token, or `undefined` when the user is not logged in or the lookup
 * failed or timed out. Never rejects. A failure is memoized like a success, so
 * `cacheKey` and `options` see the same token: retrying in `options` could
 * otherwise cache one account's values under the anonymous key. Each TAB is a
 * new process, so the next one looks again.
 */
async function completionToken(ctx: CompletionContext): Promise<string | undefined> {
  tokenPromise ??= withTimeout(lookUpToken(ctx), COMPLETION_TIMEOUT_MS).catch(() => undefined)
  return tokenPromise
}

/**
 * Test-only: clear the memoized token so specs don't leak a resolved (or
 * rejected) lookup into one another. Intentionally NOT re-exported from the
 * package entry (index.ts) — it is not part of the public API.
 */
export function resetCompletionAuth(): void {
  tokenPromise = undefined
}

/**
 * `vars.apiHost` for a cache key, or a fixed placeholder when a host variable is
 * invalid. A `cacheKey` must never throw, or the host's TAB handler errors
 * instead of offering nothing; `options` fails the same way and returns `[]`.
 */
function completionHost(): string {
  try {
    return vars.apiHost
  } catch {
    return 'invalid-host'
  }
}

async function accountKey(kind: string, ctx: CompletionContext): Promise<string> {
  return accountCacheKey(kind, completionHost(), await completionToken(ctx))
}

function hostKey(kind: string): string {
  return hostCacheKey(kind, completionHost())
}

/**
 * Client options for completion use: the token and the `vars.apiUrl` it belongs
 * to, plus the two completion-only guarantees a TAB needs so it can never hang
 * the shell — a short per-request `timeout`, and a `twoFactor` handler that
 * rejects rather than reading a 2FA code from stdin (the default handler prompts).
 */
function completionClientOptions(token: string): HerokuApiClientOptions {
  return {
    baseUrl: vars.apiUrl,
    timeout: COMPLETION_TIMEOUT_MS,
    token,
    twoFactor: {
      async onChallenge() {
        throw new Error('2FA is not available during shell completion');
      },
    },
  }
}

/**
 * A HerokuSDK platform client scoped for completion use, or `undefined` when the
 * user is not authenticated.
 */
async function platformClient(ctx: CompletionContext) {
  const token = await completionToken(ctx)
  if (!token) return

  return new HerokuSDK({clientOptions: completionClientOptions(token)}).platform
}

type PlatformClient = NonNullable<Awaited<ReturnType<typeof platformClient>>>

/**
 * Run one call against a request-deadline-scoped platform client, or return
 * `undefined` when the user is not authenticated.
 *
 * The single place the auth/abort/empty-when-logged-out behavior lives: resolve
 * a client (nothing if unauthenticated), apply the per-request completion
 * deadline, then hand the scoped client to `fetch`. Projection/sorting is left
 * to the caller so completions whose resource is not a `{name}` list (releases
 * are keyed by `version`, config vars are an object) can shape their own values.
 */
async function withPlatform<T>(
  ctx: CompletionContext,
  fetch: (platform: PlatformClient) => Promise<T>,
): Promise<T | undefined> {
  try {
    const platform = await platformClient(ctx)
    if (!platform) return undefined

    const scoped = platform.withOptions({signal: AbortSignal.timeout(COMPLETION_TIMEOUT_MS)})
    // `return await` (not `return`) so a rejected fetch is caught here, not by the caller.
    return await fetch(scoped)
  } catch {
    // Any failure — auth resolution, the per-request deadline, an API error —
    // means the completion offers nothing rather than surfacing an error.
    return undefined
  }
}

/**
 * Run one list call against the platform and return a sorted list of names.
 *
 * Thin wrapper over `withPlatform` for the common case: project each item to its
 * `name` string, then sort. `transform` lets a completion normalize names before
 * sorting (e.g. dyno sizes are lower-cased).
 */
async function listNames(
  ctx: CompletionContext,
  fetch: (platform: PlatformClient) => Promise<ReadonlyArray<{name?: string}>>,
  transform: (names: string[]) => string[] = names => names,
): Promise<string[]> {
  const items = await withPlatform(ctx, fetch)
  if (!items) return []

  const names = items.map(item => item.name).filter((name): name is string => typeof name === 'string')
  // eslint-disable-next-line unicorn/no-array-sort -- in-place sort is safe here; keeps the source es2022-compatible (declarations compile under es2022 — see test/credential-manager/fixtures/source-declaration-compatibility.ts)
  return transform(names).sort()
}

function tokenScope(token: string | undefined): string {
  return token ? createHash('sha256').update(token).digest('hex').slice(0, 12) : 'anon'
}

/**
 * Cache key for an account-specific resource (apps, teams, pipelines, spaces).
 * Scoped by both API host and a hash of the auth token so neither switching
 * hosts (prod / staging / HEROKU_HOST) nor switching accounts on the same host
 * can serve another identity's values. The token is hashed, never stored.
 */
export function accountCacheKey(kind: string, host: string, token: string | undefined): string {
  return `${kind}@${host}#${tokenScope(token)}`
}

/**
 * Cache key for a host-global resource (regions, stacks). These are identical
 * for every account on a host, so the key omits the token — all accounts share
 * one cached list — while still partitioning prod from staging. (Dyno sizes are
 * NOT host-global: the available set varies by account entitlement, so they use
 * accountCacheKey.)
 */
export function hostCacheKey(kind: string, host: string): string {
  return `${kind}@${host}`
}

export const AppCompletion: Completion = {
  cacheDuration: oneDay,
  cacheKey: async ctx => accountKey('app', ctx),
  options: async ctx => listNames(ctx, async platform => platform.app.listOwnedAndCollaborated('~')),
}

export const TeamCompletion: Completion = {
  cacheDuration: oneDay,
  cacheKey: async ctx => accountKey('team', ctx),
  options: async ctx => listNames(ctx, async platform => platform.team.list()),
}

export const PipelineCompletion: Completion = {
  cacheDuration: oneDay,
  cacheKey: async ctx => accountKey('pipeline', ctx),
  options: async ctx => listNames(ctx, async platform => platform.pipeline.list()),
}

export const SpaceCompletion: Completion = {
  cacheDuration: oneDay,
  cacheKey: async ctx => accountKey('space', ctx),
  options: async ctx => listNames(ctx, async platform => platform.space.list()),
}

export const RegionCompletion: Completion = {
  cacheDuration: oneDay * 7,
  cacheKey: () => hostKey('region'),
  options: async ctx => listNames(ctx, async platform => platform.region.list()),
}

export const StackCompletion: Completion = {
  cacheDuration: oneDay,
  cacheKey: () => hostKey('stack'),
  options: async ctx => listNames(ctx, async platform => platform.stack.list()),
}

export const DynoSizeCompletion: Completion = {
  cacheDuration: oneDay * 90,
  cacheKey: async ctx => accountKey('dynosize', ctx),
  options: async ctx => listNames(ctx, async platform => platform.dynoSize.list(), names => names.map(name => name.toLowerCase())),
}

// App-scoped completions. Unlike the account-wide ones above, these list the
// resources of ONE app — the app the generated script extracted from the line's
// `--app` and threaded in as `ctx.app`. With no app on the line there is nothing
// to scope to, so they offer nothing rather than erroring.

/**
 * Dyno names for the app on the command line (e.g. `web.1`, `worker.2`), used by
 * the `--dyno` / `--dyno-name` flags of logs and the ps:* commands. Cached only
 * briefly and per app: dynos come and go with scaling, restarts, and crashes, so
 * a long TTL would routinely offer names that no longer exist.
 */
export const DynoCompletion: Completion = {
  cacheDuration: 60,
  cacheKey: async ctx => accountKey(`dyno:${ctx.app ?? ''}`, ctx),
  options: async ctx => (ctx.app ? listNames(ctx, async platform => platform.dyno.list(ctx.app!)) : Promise.resolve([])),
}

/**
 * Add-on and attachment names (e.g. `postgresql-cubic-12345`), used by the
 * add-on positional args of `addons:info`, `addons:destroy`, `addons:rename`,
 * the `data:maintenances:*` commands, etc. When the line carries an `--app` we
 * list just that app's add-ons; otherwise — add-on names are globally unique, so
 * commands like `addons:rename` take one with no `--app` — we list the account's
 * add-ons across all apps. Moderately cached (and partitioned by app): add-ons
 * change only on provision/attach/detach.
 */
export const AddonCompletion: Completion = {
  cacheDuration: 60 * 10,
  cacheKey: async ctx => accountKey(`addon:${ctx.app ?? ''}`, ctx),
  options: async ctx =>
    listNames(ctx, async platform => (ctx.app ? platform.addOn.listByApp(ctx.app) : platform.addOn.list())),
}

/**
 * The newest release versions for the app on the command line, as `vNNN`
 * (e.g. `v4123`), used by the release positional args of `releases:info`,
 * `releases:output`, and `releases:rollback`. A long-lived app can have thousands
 * of releases and only the most recent are useful to complete, so we request just
 * the newest page, descending, via a `Range` header rather than fetching and
 * sorting them all. Short TTL: a new release lands on every deploy and config change.
 */
const MAX_RELEASE_COMPLETIONS = 100
export const ReleaseCompletion: Completion = {
  cacheDuration: 60,
  cacheKey: async ctx => accountKey(`release:${ctx.app ?? ''}`, ctx),
  async options(ctx) {
    if (!ctx.app) return []
    // Ask for only the newest page, descending. A caller-supplied `Range` header
    // also makes the SDK skip auto-pagination (see @heroku/sdk dispatcher
    // `hasCallerRangeHeader`), so this is one bounded request, not a walk of
    // every release page on a long-lived app.
    const releases = await withPlatform(ctx, async platform =>
      platform
        .withHeaders({Range: `version ..; order=desc, max=${MAX_RELEASE_COMPLETIONS}`})
        .release.list(ctx.app!),
    )
    if (!releases) return []
    return releases
      .map(release => release.version)
      .filter((version): version is number => typeof version === 'number')
      // Server already returns newest-first via the Range header; sort defensively in case it is ignored.
      // eslint-disable-next-line unicorn/no-array-sort -- in-place sort is safe here; keeps the source es2022-compatible (see listNames)
      .sort((a, b) => b - a)
      .slice(0, MAX_RELEASE_COMPLETIONS)
      .map(version => `v${version}`)
  },
}

/**
 * Config var names for the app on the command line (e.g. `DATABASE_URL`), used
 * by the key positional of `config:get` and `config:edit`. The API returns the
 * vars as an object keyed by name, so we complete `Object.keys`. Short TTL:
 * config vars change under the user's hands.
 */
export const ConfigVarCompletion: Completion = {
  cacheDuration: 60,
  cacheKey: async ctx => accountKey(`configvar:${ctx.app ?? ''}`, ctx),
  async options(ctx) {
    if (!ctx.app) return []
    const config = await withPlatform(ctx, async platform => platform.configVar.infoForApp(ctx.app!))
    // eslint-disable-next-line unicorn/no-array-sort -- in-place sort is safe here; keeps the source es2022-compatible (see listNames)
    return config ? Object.keys(config).sort() : []
  },
}

// Static and local-context completions. These take no auth and make no API call —
// a fixed value set, or a read of local state (the cwd Procfile, git remotes) at
// completion time — so they carry no cache key (`skipCache`) and ignore the context.
// They live here, in the shared package, so this catalog is the single source of
// truth for completions reused across the Heroku CLI and its plugins.

export const BuildpackCompletion: Completion = {
  options: () => [
    'heroku/ruby',
    'heroku/nodejs',
    'heroku/clojure',
    'heroku/python',
    'heroku/java',
    'heroku/gradle',
    'heroku/scala',
    'heroku/php',
    'heroku/go',
  ],
  skipCache: true,
}

export const RoleCompletion: Completion = {
  options: () => ['admin', 'collaborator', 'member', 'owner'],
  skipCache: true,
}

export const ScopeCompletion: Completion = {
  options: () => ['global', 'identity', 'read', 'write', 'read-protected', 'write-protected'],
  skipCache: true,
}

export const StageCompletion: Completion = {
  options: () => ['test', 'review', 'development', 'staging', 'production'],
  skipCache: true,
}

/**
 * Process (dyno) types declared in the Procfile in the current directory. Reads
 * the local Procfile at completion time — no API, no auth — and returns the type
 * names (the leading word of each non-blank line). Empty when there is no Procfile
 * or it declares no types.
 */
export const ProcessTypeCompletion: Completion = {
  async options() {
    try {
      const procfile = await readFile(path.join(process.cwd(), 'Procfile'), 'utf8')
      return procfile
        .split('\n')
        .flatMap(line => (/^([\w-]+)/.exec(line))?.[1] ?? [])
    } catch {
      return []
    }
  },
  skipCache: true,
}

/**
 * Git remote names in the current repository. Shells out to `git remote` at
 * completion time — no API, no auth. Empty outside a git repo or when git is
 * absent. The command is a fixed string with no interpolated input.
 */
export const RemoteCompletion: Completion = {
  options() {
    try {
      return execSync('git remote', {encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: COMPLETION_TIMEOUT_MS})
        .split('\n')
        .map(line => line.trim())
        .filter(Boolean)
    } catch {
      return []
    }
  },
  skipCache: true,
}

// Static enum completions for `options: [...]` flags that declared no completion.
// Each mirrors the exact `options` array of a single visible flag, so wiring it
// globally by the flag's long name is safe (no other command reuses the name with
// a different value set). Kept in sync with the source flag noted on each.

/** `--network` on `data:pg:create` (options: ['private', 'shield']). */
export const PgNetworkCompletion: Completion = {
  options: () => ['private', 'shield'],
  skipCache: true,
}

/** `--generation` on `spaces:create` (options: ['cedar', 'fir']). */
export const GenerationCompletion: Completion = {
  options: () => ['cedar', 'fir'],
  skipCache: true,
}

/** `--enforcement-action` on `data:pg:quotas:update` (options: ['notify', 'restrict', 'none']). */
export const EnforcementActionCompletion: Completion = {
  options: () => ['notify', 'restrict', 'none'],
  skipCache: true,
}

/**
 * Implemented completions, keyed by a stable completion id. The generated shell
 * scripts pass this id back verbatim via `autocomplete:__suggest --flag <id>`,
 * and the id is also what the host CLI's autocomplete injection binds a command's
 * flag to. The id is deliberately decoupled from a flag's long name — e.g. the
 * `--size` flag binds to the `dynosize` id.
 */
export const completionCatalog: Record<string, Completion> = {
  addon: AddonCompletion,
  app: AppCompletion,
  buildpack: BuildpackCompletion,
  configvar: ConfigVarCompletion,
  dyno: DynoCompletion,
  dynosize: DynoSizeCompletion,
  enforcementaction: EnforcementActionCompletion,
  generation: GenerationCompletion,
  pgnetwork: PgNetworkCompletion,
  pipeline: PipelineCompletion,
  processtype: ProcessTypeCompletion,
  region: RegionCompletion,
  release: ReleaseCompletion,
  remote: RemoteCompletion,
  role: RoleCompletion,
  scope: ScopeCompletion,
  space: SpaceCompletion,
  stack: StackCompletion,
  stage: StageCompletion,
  team: TeamCompletion,
}
