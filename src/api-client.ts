import type {Config} from '@oclif/core/interfaces'

import {HTTP, HTTPError, HTTPRequestOptions} from '@heroku/http-call'
import {CLIError, warn} from '@oclif/core/errors'
import {ux} from '@oclif/core/ux'
import debug from 'debug'
import * as url from 'node:url'

import {apiKeyFromEnv, apiKeySet} from './api-key.js'
import {getStorageConfig} from './credential-manager-core/lib/credential-storage-selector.js'
import {deleteLoginState, readLoginState} from './credential-manager-core/lib/login-state.js'
import {type AuthEntry, getAuth as getStoredAuth, removeAuth} from './credential-manager.js'
import {Login} from './login.js'
import {Mutex} from './mutex.js'
import {IDelinquencyConfig, IDelinquencyInfo, ParticleboardClient} from './particleboard-client.js'
import {prompter} from './prompter.js'
import {RequestId, requestIdHeader} from './request-id.js'
import {vars} from './vars.js'
import {yubikey} from './yubikey.js'

export const ALLOWED_HEROKU_DOMAINS = Object.freeze(['heroku.com', 'herokai.com', 'herokuspace.com', 'herokudev.com'])
export const LOCALHOST_DOMAINS = Object.freeze(['localhost', '127.0.0.1'])

// eslint-disable-next-line @typescript-eslint/no-namespace
export namespace APIClient {
  export interface Options extends HTTPRequestOptions {
    retryAuth?: boolean
  }
}

export interface IOptions {
  debug?: boolean
  debugHeaders?: boolean
  preauth?: boolean
  required?: boolean
}

export interface IHerokuAPIErrorOptions {
  app?: {id: string; name: string}
  id?: string
  message?: string
  resource?: string
  url?: string
}

export class HerokuAPIError extends CLIError {
  body: IHerokuAPIErrorOptions
  /** Resolves an extra line for the message. Called only when the error is about to be shown (see Command.catch). */
  hint?: () => Promise<string | undefined>
  http: HTTPError

  constructor(httpError: HTTPError) {
    if (!httpError) throw new Error('invalid error')
    const options: IHerokuAPIErrorOptions = httpError.body
    if (!options || !options.message) throw httpError
    const info = []
    if (options.id) info.push(`Error ID: ${options.id}`)
    if (options.app && options.app.name) info.push(`App: ${options.app.name}`)
    if (options.url) info.push(`See ${options.url} for more information.`)
    if (options.id === 'insufficient_scope') info.push('Run `heroku whoami` to see this token\'s access.')
    if (info.length > 0) super([options.message, '', ...info].join('\n'))
    else super(options.message)
    this.http = httpError
    this.body = options
  }

  /** Appends the hint, if any, to the message. Never throws. */
  async addHint(): Promise<void> {
    const {hint} = this
    delete this.hint
    if (!hint) return
    try {
      const line = await hint()
      if (line) this.message = `${this.message}\n${line}`
    } catch {}
  }
}

export class APIClient {
  authPromise?: Promise<HTTP<any>>
  http: typeof HTTP
  preauthPromises: {[k: string]: Promise<HTTP<any>>}
  private _account?: string
  private _auth?: string
  /** The hint's lookup runs at most once per process. */
  private _hintChecked = false
  private readonly _login: Login
  private _particleboard!: ParticleboardClient
  /** In-flight dedupe for concurrent getAuthEntry() calls before resolution completes. */
  private _storedAuthPromise?: Promise<AuthEntry | undefined>
  /** After a failed read from storage, skip re-querying until state is reset (login/logout/auth setter). */
  private _storedAuthResolvedAbsent = false
  private _twoFactorMutex: Mutex<string> | undefined

  constructor(protected config: Config, public options: IOptions = {}) {
    this.config = config
    this._login = new Login(this.config, this)
    if (options.required === undefined) options.required = true
    options.preauth = options.preauth !== false
    if (options.debug) debug.enable('http')
    if (options.debug && options.debugHeaders) debug.enable('http,http:headers')
    this.options = options
    const apiUrl = new url.URL(vars.apiUrl)
    const envHeaders = JSON.parse(process.env.HEROKU_HEADERS || '{}')
    this.preauthPromises = {}
    const self = this as any
    const opts = {
      headers: {
        accept: 'application/vnd.heroku+json; version=3',
        'user-agent': `heroku-cli/${self.config.version} ${self.config.platform}`,
        ...envHeaders,
      },
      host: apiUrl.hostname,
      port: apiUrl.port,
      protocol: apiUrl.protocol,
    }
    const delinquencyConfig: IDelinquencyConfig = {fetch_delinquency: false, warning_shown: false}
    const shownHeaderWarnings = new Set<string>()
    this.http = class APIHTTPClient<T> extends HTTP.create(opts)<T> {
      static configDelinquency(url: string, opts: APIClient.Options): void {
        if (opts.method?.toUpperCase() !== 'GET' || (opts.hostname && opts.hostname !== apiUrl.hostname)) {
          delinquencyConfig.fetch_delinquency = false
          return
        }

        if (/^\/account$/i.test(url)) {
          delinquencyConfig.fetch_url = '/account'
          delinquencyConfig.fetch_delinquency = true
          delinquencyConfig.resource_type = 'account'
          return
        }

        const match = url.match(/^\/teams\/([^#/?]+)/i)
        if (match) {
          delinquencyConfig.fetch_url = `/teams/${match[1]}`
          delinquencyConfig.fetch_delinquency = true
          delinquencyConfig.resource_type = 'team'
          return
        }

        delinquencyConfig.fetch_delinquency = false
      }

      static notifyDelinquency(delinquencyInfo: IDelinquencyInfo): void {
        const suspension = delinquencyInfo.scheduled_suspension_time ? Date.parse(delinquencyInfo.scheduled_suspension_time).valueOf() : undefined
        const deletion = delinquencyInfo.scheduled_deletion_time ? Date.parse(delinquencyInfo.scheduled_deletion_time).valueOf() : undefined

        if (!suspension && !deletion) return

        const resource = delinquencyConfig.resource_type

        if (suspension) {
          const now = Date.now()

          if (suspension > now) {
            warn(`This ${resource} is delinquent with payment and we'll suspend it on ${new Date(suspension)}.`)
            delinquencyConfig.warning_shown = true
            return
          }

          if (deletion)
            warn(`This ${resource} is delinquent with payment and we suspended it on ${new Date(suspension)}. If the ${resource} is still delinquent, we'll delete it on ${new Date(deletion)}.`)
        } else if (deletion)
          warn(`This ${resource} is delinquent with payment and we'll delete it on ${new Date(deletion)}.`)

        delinquencyConfig.warning_shown = true
      }

      // eslint-disable-next-line complexity
      static async request<T>(url: string, opts: APIClient.Options = {}, retries = 3): Promise<APIHTTPClient<T>> {
        opts.headers = opts.headers || {}
        const currentRequestId = RequestId.create() && RequestId.headerValue

        // Accumulation of requestIds in the header
        // causes a header overflow error. Headers have been
        // observed to be larger than 8k (Node default max)
        // in long running poll operations such as pg:wait
        // We limit the Request-Id header to 7k to allow some
        // room fo other headers.
        if (Buffer.from(currentRequestId).byteLength > 1024 * 7) {
          RequestId.empty()
          opts.headers[requestIdHeader] = RequestId.create()
        } else {
          opts.headers[requestIdHeader] = currentRequestId
        }

        let auth: string | undefined
        if (!Object.keys(opts.headers).some(h => h.toLowerCase() === 'authorization')) {
          // Handle both relative and absolute URLs for validation
          let targetUrl: URL
          try {
            // Try absolute URL first
            targetUrl = new URL(url)
          } catch {
            // If that fails, assume it's relative and prepend the API base URL
            targetUrl = new URL(url, vars.apiUrl)
          }

          const isHerokuApi = ALLOWED_HEROKU_DOMAINS.some(domain => targetUrl.hostname.endsWith(`.${domain}`) || targetUrl.hostname === domain)
          const isLocalhost = LOCALHOST_DOMAINS.includes(targetUrl.hostname as (typeof LOCALHOST_DOMAINS)[number])

          if (isHerokuApi || isLocalhost) {
            auth = await self.getAuth()
            opts.headers.authorization = `Bearer ${auth}`
          }
        }

        this.configDelinquency(url, opts)

        retries--
        try {
          let response: HTTP<T>
          let particleboardResponse: HTTP<IDelinquencyInfo> | undefined

          if (delinquencyConfig.fetch_delinquency && !delinquencyConfig.warning_shown) {
            const particleboardClient: ParticleboardClient = self.particleboard
            particleboardClient.auth = auth ?? await self.getAuth()
            const settledResponses = await Promise.allSettled([
              super.request<T>(url, opts),
              particleboardClient.get<IDelinquencyInfo>(delinquencyConfig.fetch_url as string),
            ])

            // Platform API request
            if (settledResponses[0].status === 'fulfilled')
              response = settledResponses[0].value
            else
              throw settledResponses[0].reason

            // Particleboard request (ignore errors)
            if (settledResponses[1].status === 'fulfilled') {
              particleboardResponse = settledResponses[1].value
            }
          } else {
            response = await super.request<T>(url, opts)
          }

          const delinquencyInfo: IDelinquencyInfo = particleboardResponse?.body || {}
          this.notifyDelinquency(delinquencyInfo)

          this.trackRequestIds<T>(response)
          this.showWarnings<T>(response)
          return response
        } catch (error) {
          if (!(error instanceof HTTPError)) throw error
          if (retries > 0) {
            if (opts.retryAuth !== false && error.http.statusCode === 401) {
              if (apiKeySet()) {
                throw new Error('The token provided to HEROKU_API_KEY is invalid. Please double-check that you have the correct token, or run `heroku login` without HEROKU_API_KEY set.')
              }

              if (!self.authPromise) self.authPromise = self.login()
              await self.authPromise
              const retryAuth = await self.getAuth()
              opts.headers.authorization = `Bearer ${retryAuth}`
              return this.request<T>(url, opts, retries)
            }

            if (error.http.statusCode === 403 && error.body.id === 'two_factor') {
              return this.twoFactorRetry(error, url, opts, retries)
            }
          }

          const apiError = new HerokuAPIError(error)
          if (error.http.statusCode === 404 && error.body?.resource === 'app' && opts.retryAuth !== false) {
            apiError.hint = () => self.scopedAppHint(url)
          }

          throw apiError
        }
      }

      static showWarnings<T>(response: HTTP<T>) {
        const warnings = response.headers['x-heroku-warning'] || response.headers['warning-message']
        const emitIfNew = (raw: string) => {
          const normalized = raw.replace(/^\s*warning:?\s*/i, '').trim()
          if (!normalized || shownHeaderWarnings.has(normalized)) return
          shownHeaderWarnings.add(normalized)
          warn(normalized)
        }

        if (Array.isArray(warnings))
          for (const warning of warnings) emitIfNew(warning)
        else if (typeof warnings === 'string')
          emitIfNew(warnings)
      }

      static trackRequestIds<T>(response: HTTP<T>) {
        const responseRequestIdHeader = response.headers[requestIdHeader] || response.headers[requestIdHeader.toLocaleLowerCase()]
        if (responseRequestIdHeader) {
          const requestIds = Array.isArray(responseRequestIdHeader) ? responseRequestIdHeader : responseRequestIdHeader.split(',')
          RequestId.track(...requestIds)
        }
      }

      static async twoFactorRetry(
        err: HTTPError,
        url: string,
        opts: APIClient.Options = {},
        retries = 3,
      ): Promise<APIHTTPClient<any>> {
        const app = err.body.app ? err.body.app.name : null
        if (!app || !options.preauth) {
          opts.headers = opts.headers || {}
          opts.headers['Heroku-Two-Factor-Code'] = await self.twoFactorPrompt()
          return this.request(url, opts, retries)
        }

        // if multiple requests are run in parallel for the same app, we should
        // only preauth for the first so save the fact we already preauthed
        if (!self.preauthPromises[app]) {
          self.preauthPromises[app] = self.twoFactorPrompt().then((factor: any) => self.preauth(app, factor))
        }

        await self.preauthPromises[app]
        return this.request(url, opts, retries)
      }
    }
  }

  get auth(): string | undefined {
    return this._auth
  }

  set auth(token: string | undefined) {
    delete this.authPromise
    this._auth = token
  }

  get defaults(): typeof HTTP.defaults {
    return this.http.defaults
  }

  get particleboard(): ParticleboardClient {
    if (this._particleboard) return this._particleboard
    this._particleboard = new ParticleboardClient(this.config)
    return this._particleboard
  }

  get twoFactorMutex(): Mutex<string> {
    if (!this._twoFactorMutex) {
      this._twoFactorMutex = new Mutex()
    }

    return this._twoFactorMutex
  }

  delete<T>(url: string, options: APIClient.Options = {}) {
    return this.http.delete<T>(url, options)
  }

  get<T>(url: string, options: APIClient.Options = {}) {
    return this.http.get<T>(url, options)
  }

  async getAuth(): Promise<string | undefined> {
    const authEntry = await this.getAuthEntry()
    return authEntry?.token
  }

  async getAuthEntry(): Promise<AuthEntry | undefined> {
    if (this._auth) return {account: this._account, token: this._auth}
    if (process.env.HEROKU_API_TOKEN && !apiKeySet()) warn('HEROKU_API_TOKEN is set but you probably meant HEROKU_API_KEY')
    const envKey = apiKeyFromEnv()
    if (envKey) {
      this._account = undefined
      this._auth = envKey
      return {account: this._account, token: this._auth}
    }

    if (this._storedAuthResolvedAbsent) return undefined

    if (!this._storedAuthPromise) {
      this._storedAuthPromise = (async (): Promise<AuthEntry | undefined> => {
        const {credentialStore} = getStorageConfig()
        const useLoginState = Boolean(credentialStore && this.config.dataDir)
        try {
          const cachedAccount = useLoginState
            ? (await readLoginState(this.config.dataDir))?.account
            : undefined
          const {account, token} = await getStoredAuth(cachedAccount, vars.apiHost)
          this._auth = token
          this._account = account
          this._storedAuthResolvedAbsent = false
          return {account: this._account, token: this._auth}
        } catch {
          if (useLoginState) {
            await deleteLoginState(this.config.dataDir)
          }

          this._storedAuthResolvedAbsent = true
          return undefined
        } finally {
          this._storedAuthPromise = undefined
        }
      })()
    }

    return this._storedAuthPromise
  }

  login(opts: Login.Options = {}) {
    return this._login.login(opts)
  }

  async logout() {
    const entry = await this.getAuthEntry()
    try {
      await this._login.logout(entry?.token)
    } catch (error) {
      if (error instanceof CLIError) warn(error)
    }

    this.setAuthEntry(undefined)
    await removeAuth(entry?.account, [vars.apiHost, vars.httpGitHost])
    await this.clearLoginState()
  }

  patch<T>(url: string, options: APIClient.Options = {}) {
    return this.http.patch<T>(url, options)
  }

  post<T>(url: string, options: APIClient.Options = {}) {
    return this.http.post<T>(url, options)
  }

  preauth(app: string, factor: string) {
    return this.put(`/apps/${app}/pre-authorizations`, {
      headers: {'Heroku-Two-Factor-Code': factor},
    })
  }

  put<T>(url: string, options: APIClient.Options = {}) {
    return this.http.put<T>(url, options)
  }

  request<T>(url: string, options: APIClient.Options = {}) {
    return this.http.request<T>(url, options)
  }

  /**
   * For a 404 on /apps/<app>: if the token is scoped and its apps don't include <app>, say so.
   * One GET /oauth/authorizations/current, never retried or prompted; any failure adds nothing.
   */
  async scopedAppHint(requestUrl: string): Promise<string | undefined> {
    if (this._hintChecked) return
    this._hintChecked = true
    const match = new URL(requestUrl, vars.apiUrl).pathname.match(/^\/apps\/([^/]+)/)
    if (!match) return
    const app = decodeURIComponent(match[1])
    try {
      const {body} = await this.get<{apps?: Array<{id: string; name: string}> | null; grants?: unknown[]}>('/oauth/authorizations/current', {retryAuth: false})
      if (!Array.isArray(body.grants) || body.grants.length === 0 || !Array.isArray(body.apps)) return
      if (body.apps.some(a => a.name === app || a.id === app)) return
      return `${app} isn't one of this token's apps, or doesn't exist`
    } catch {}
  }

  setAuthEntry(entry: AuthEntry | undefined) {
    delete this.authPromise
    this._auth = entry?.token
    this._account = entry?.account
    this.resetStoredAuthResolution()
  }

  stream(url: string, options: APIClient.Options = {}) {
    return this.http.stream(url, options)
  }

  twoFactorPrompt() {
    if (!process.stdin.isTTY) {
      return Promise.reject(new Error('Two-factor authentication requires an interactive terminal.'))
    }

    yubikey.enable()
    return this.twoFactorMutex.synchronize(async () => {
      try {
        const result = await ux.action.pauseAsync(async () => {
          try {
            const {factor} = await prompter.prompt<{factor: string}>([{
              mask: '*',
              message: 'Two-factor code',
              name: 'factor',
              type: 'password',
            }])
            return {factor}
          } catch (error) {
            return {error}
          }
        })
        if ('error' in result) throw result.error
        return result.factor
      } finally {
        yubikey.disable()
      }
    })
  }

  private async clearLoginState(): Promise<void> {
    if (this.config.dataDir) {
      await deleteLoginState(this.config.dataDir)
    }
  }

  private resetStoredAuthResolution(): void {
    this._storedAuthPromise = undefined
    this._storedAuthResolvedAbsent = false
  }
}
