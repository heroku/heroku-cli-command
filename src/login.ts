import type {Config} from '@oclif/core/interfaces'

import * as Heroku from '@heroku-cli/schema'
import {HTTP} from '@heroku/http-call'
import {ux} from '@oclif/core/ux'
import ansis from 'ansis'
import debug from 'debug'
import os from 'node:os'
import * as readline from 'node:readline'

import {APIClient, HerokuAPIError} from './api-client.js'
import {apiKeySet} from './api-key.js'
import {getStorageConfig} from './credential-manager-core/lib/credential-storage-selector.js'
import {writeLoginState} from './credential-manager-core/lib/login-state.js'
import {saveAuth} from './credential-manager.js'
import {LOGIN_TEMPLATES, templateScopes} from './login-templates.js'
import {prompter} from './prompter.js'
import {vars} from './vars.js'

const cliDebug = debug('heroku-cli-command')
const hostname = os.hostname()
const thirtyDays = 60 * 60 * 24 * 30
const REDACTED_TOKEN_ASTERISKS = '*'.repeat(10)

// Stamped on the error thrown when an interactive login is required but stdin
// is not a TTY. Exported so consumers can recognize this condition by code
// rather than matching a string literal.
export const NONINTERACTIVE_LOGIN_ERROR_CODE = 'HEROKU_NONINTERACTIVE_LOGIN'

// eslint-disable-next-line @typescript-eslint/no-namespace
export namespace Login {
  export interface Options {
    /** Apps to pre-check in the approval page's picker (names). A hint: the person still confirms. */
    apps?: string[]
    /** A saved authorization's name (stage B): log in as a child of it. Exclusive with `scope`, `template`, `apps` and an interactive method. */
    authorization?: string
    browser?: string
    /** Print the URL and code without opening a browser (scoped logins). */
    device?: boolean
    expiresIn?: number
    method?: 'browser' | 'device' | 'interactive' | 'sso'
    /** Granular scopes for a scoped login (RFC 8628 device grant). Exclusive with `template`. */
    scope?: string[]
    /** A template name (see LOGIN_TEMPLATES) that expands to scopes. Exclusive with `scope`. */
    template?: string
  }
}

// The Heroku CLI's registered client (api's cimd_clients.yml), overridable with HEROKU_OAUTH_CLIENT_ID.
const CLI_CLIENT_ID = '9f3e1c13-5c0b-4e13-9c13-c11000000013'
const DEVICE_GRANT_TYPE = 'urn:ietf:params:oauth:grant-type:device_code'

interface DeviceAuthorization {
  device_code: string
  expires_in: number
  interval?: number
  user_code: string
  verification_uri: string
  verification_uri_complete?: string
}

// http-call's `http` debug output prints response bodies, which here hold device codes and tokens. Switch the debug
// namespaces off for the call, then restore them.
async function withoutHttpDebug<T>(fn: () => Promise<T>): Promise<T> {
  const previous = debug.disable()
  try {
    return await fn()
  } finally {
    if (previous) debug.enable(previous)
  }
}

const form = (fields: Record<string, string | undefined>) => new URLSearchParams(Object.entries(fields).filter((e): e is [string, string] => e[1] !== undefined && e[1] !== '')).toString()

interface NetrcEntry {
  login: string
  password: string
}

const headers = (token: string) => ({headers: {accept: 'application/vnd.heroku+json; version=3', authorization: `Bearer ${token}`}})

export class Login {
  loginHost = process.env.HEROKU_LOGIN_HOST || 'https://cli-auth.heroku.com'

  constructor(private readonly config: Config, private readonly heroku: APIClient) {}

  get identityHost(): string {
    return process.env.HEROKU_IDENTITY_HOST || 'https://id.heroku.com'
  }

  async login(opts: Login.Options = {}): Promise<void> {
    let loggedIn = false
    try {
      const scoped = Boolean(opts.scope?.length || opts.template || opts.authorization)
      // timeout after 10 minutes. Not for a scoped login: its poll ends when the code expires (the grant's
      // expires_in, also 10 minutes), and this timer's error, thrown from a timer, would crash the CLI first.
      if (!scoped) {
        setTimeout(() => {
          if (!loggedIn) ux.error('timed out')
        }, 1000 * 60 * 10).unref()
      }

      if (apiKeySet()) ux.error('Cannot log in with HEROKU_API_KEY set: unset HEROKU_API_KEY first; it wins over any login')
      if (scoped) {
        if (opts.authorization && (opts.scope?.length || opts.template || opts.apps?.length)) {
          ux.error('--authorization cannot be used with --scope, --template or --app')
        }

        if (opts.scope?.length && opts.template) ux.error('--scope and --template cannot be used together')
        if (opts.template && !templateScopes(opts.template)) {
          ux.error(`Unknown template "${opts.template}". Templates: ${LOGIN_TEMPLATES.join(', ')}`)
        }

        if (opts.method && opts.method !== 'device') ux.error('--scope, --template and --authorization need the device login (not -i or sso)')
        // api caps a scoped login's lifetime by its own setting, so the 30-day cap doesn't apply
        const auth = await this.device(opts)
        await this.saveToken(auth)
        return
      }

      if (opts.device) ux.error('--device needs --scope, --template or --authorization')
      if (opts.expiresIn && opts.expiresIn > thirtyDays) ux.error('Cannot set an expiration longer than thirty days')

      const previousToken = await this.heroku.getAuth()
      const previousAccount = previousToken
        ? (await this.heroku.getAuthEntry())?.account?.trim() || undefined
        : undefined
      let input: string | undefined = opts.method
      if (!input) {
        if (opts.expiresIn) {
          // can't use browser with --expires-in
          input = 'interactive'
        } else if (process.env.HEROKU_LEGACY_SSO === '1') {
          input = 'sso'
        } else if (process.stdin.isTTY) {
          ux.stderr(`heroku: Press any key to open up the browser to login or ${ansis.yellow('q')} to exit`)
          const rl = readline.createInterface({
            input: process.stdin,
            output: process.stdout,
          })
          // Set raw mode to get immediate keypresses
          process.stdin.setRawMode(true)
          process.stdin.resume()
          const key = await new Promise<string>(resolve => {
            process.stdin.once('data', data => {
              const key = data.toString()
              resolve(key)
            })
          })
          // Restore normal terminal settings
          process.stdin.setRawMode(false)
          rl.close()
          ux.stdout('')
          input = this.getLoginMethodFromPromptKey(key)
        } else {
          // Non-interactive terminal (piped stdin, CI, or a 401 re-auth): we
          // can't show the "press any key" prompt, and process.stdin.setRawMode
          // is undefined on a non-TTY stream (`setRawMode is not a function`).
          // Fail with a clear message instead. The `code` lets the CLI keep
          // this out of Sentry while still recording it in Honeycomb.
          ux.error('Cannot prompt for login in a non-interactive terminal. Run `heroku login` in an interactive shell, or set HEROKU_API_KEY.', {code: NONINTERACTIVE_LOGIN_ERROR_CODE, exit: 1})
        }
      }

      let auth
      switch (input) {
        case 'b':
        case 'browser': {
          auth = await this.browser(opts.browser)
          break
        }

        case 'i':
        case 'interactive': {
          auth = await this.interactive(previousAccount, opts.expiresIn)
          break
        }

        case 's':
        case 'sso': {
          auth = await this.sso()
          break
        }

        default: {
          return this.login(opts)
        }
      }

      await this.saveToken(auth)
    } catch (error: any) {
      throw new HerokuAPIError(error)
    } finally {
      loggedIn = true
    }
  }

  async logout(token?: string) {
    const resolvedToken = token ?? await this.heroku.getAuth()
    if (!resolvedToken) return cliDebug('no credentials to logout')
    // A scoped login (granular scopes only) can't use the two calls below, which need `global`. Its token is its own
    // authorization's only token, so deleting it revokes the login.
    if (await this.isGranularLogin(resolvedToken)) {
      await HTTP.delete(`${vars.apiUrl}/oauth/tokens/~`, headers(resolvedToken))
        .catch(error => {
          if (!error.http) throw error
          // already gone
          if (error.http.statusCode === 401 || error.http.statusCode === 404) return
          throw error
        })
      return
    }

    const requests: Promise<any>[] = []
    // for SSO logins we delete the session since those do not show up in
    // authorizations because they are created a trusted client
    requests.push(HTTP.delete(`${vars.apiUrl}/oauth/sessions/~`, headers(resolvedToken))
      .catch(error => {
        if (!error.http) throw error
        if (error.http.statusCode === 404 && error.http.body && error.http.body.id === 'not_found' && error.http.body.resource === 'session') {
          return
        }

        if (error.http.statusCode === 401 || error.http.statusCode === 403) {
          return
        }

        throw error
      }))

    // grab all the authorizations so that we can delete the token they are
    // using in the CLI.  we have to do this rather than delete ~ because
    // the ~ is the API Key, not the authorization that is currently requesting
    requests.push(HTTP.get<Heroku.OAuthAuthorization[]>(`${vars.apiUrl}/oauth/authorizations`, headers(resolvedToken))
      .then(async ({body: authorizations}) => {
      // grab the default authorization because that is the token shown in the
      // dashboard as API Key and they may be using it for something else and we
      // would unwittingly break an integration that they are depending on
        const defaultApiToken = await this.defaultToken()
        if (defaultApiToken && this.isCurrentOAuthToken(resolvedToken, defaultApiToken)) return
        return Promise.all(authorizations
          .filter(a => a.access_token?.token && this.isCurrentOAuthToken(resolvedToken, a.access_token.token))
          .map(a => HTTP.delete(`${vars.apiUrl}/oauth/authorizations/${a.id}`, headers(resolvedToken))))
      })
      .catch(error => {
        if (!error.http) throw error
        if (error.http.statusCode === 401 || error.http.statusCode === 403) {
          return []
        }

        throw error
      }))

    await Promise.all(requests)
  }

  protected sleep(ms: number): Promise<void> {
    return new Promise(resolve => {
      setTimeout(resolve, ms)
    })
  }

  private async browser(browser?: string): Promise<NetrcEntry> {
    const {body: urls} = await HTTP.post<{browser_url: string, cli_url: string, token: string}>(`${this.loginHost}/auth`, {
      body: {description: `Heroku CLI login from ${hostname}`},
    })
    const url = `${this.loginHost}${urls.browser_url}`
    ux.stderr(`Opening browser to ${url}\n`)
    let urlDisplayed = false
    const showUrl = () => {
      if (!urlDisplayed) ux.warn('Cannot open browser.')
      urlDisplayed = true
    }

    this.showManualBrowserLoginUrl(url)
    const open = (await import('open')).default
    const cp = await open(url, {wait: false, ...(browser ? {app: {name: browser}} : {})})
    cp.on('error', err => {
      ux.warn(err)
      showUrl()
    })
    if (process.env.HEROKU_TESTING_HEADLESS_LOGIN === '1') showUrl()
    cp.on('close', code => {
      if (code !== 0) showUrl()
    })
    ux.action.start('heroku: Waiting for login')
    const fetchAuth = async (retries = 3): Promise<{access_token: string, error?: string}> => {
      try {
        const {body: auth} = await HTTP.get<{access_token: string, error?: string}>(`${this.loginHost}${urls.cli_url}`, {
          headers: {authorization: `Bearer ${urls.token}`},
        })
        return auth
      } catch (error: any) {
        if (retries > 0 && error.http && error.http.statusCode > 500) return fetchAuth(retries - 1)
        throw error
      }
    }

    const auth = await fetchAuth()
    if (auth.error) ux.error(auth.error)
    ux.action.start('Logging in')
    const {body: account} = await HTTP.get<Heroku.Account>(`${vars.apiUrl}/account`, headers(auth.access_token))
    ux.action.stop()
    this.heroku.setAuthEntry({account: account.email, token: auth.access_token})
    return {
      login: account.email!,
      password: auth.access_token,
    }
  }

  private async createOAuthToken(username: string, password: string, opts: {expiresIn?: number, secondFactor?: string} = {}): Promise<NetrcEntry> {
    function basicAuth(username: string, password: string) {
      let auth = [username, password].join(':')
      auth = Buffer.from(auth).toString('base64')
      return `Basic ${auth}`
    }

    const headers: {[k: string]: string} = {
      accept: 'application/vnd.heroku+json; version=3',
      authorization: basicAuth(username, password),
    }

    if (opts.secondFactor) headers['Heroku-Two-Factor-Code'] = opts.secondFactor

    const {body: auth} = await HTTP.post<Heroku.OAuthAuthorization>(`${vars.apiUrl}/oauth/authorizations`, {
      body: {
        description: `Heroku CLI login from ${hostname}`,
        expires_in: opts.expiresIn || thirtyDays,
        scope: ['global'],
      },
      headers,
    })
    return {login: auth.user!.email!, password: auth.access_token!.token!}
  }

  private async defaultToken(): Promise<string | undefined> {
    const token = await this.heroku.getAuth()
    if (!token) return
    try {
      const {body: authorization} = await HTTP.get<Heroku.OAuthAuthorization>(`${vars.apiUrl}/oauth/authorizations/~`, headers(token))
      return authorization.access_token && authorization.access_token.token
    } catch (error: any) {
      if (!error.http) throw error
      if (error.http.statusCode === 404 && error.http.body && error.http.body.id === 'not_found' && error.http.body.resource === 'authorization') return
      if (error.http.statusCode === 401) return
      throw error
    }
  }

  // A scoped login: an RFC 8628 device grant at the identity host. The person approves in a browser, signed in at
  // id.heroku.com; the CLI polls. A scoped token can't read /account, and GET /oauth/authorizations/current has no
  // user profile (E5: the email needs `identity`), so the netrc entry's login is the user id from the token response.
  // The token is never printed.
  private async device(opts: Login.Options): Promise<NetrcEntry> {
    const name = opts.authorization
    const scope = name ? [] : (opts.scope?.length ? opts.scope : templateScopes(opts.template!)!)
    const clientId = process.env.HEROKU_OAUTH_CLIENT_ID || CLI_CLIENT_ID
    const formHeaders = {accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded'}

    let grant: DeviceAuthorization
    try {
      const {body} = await withoutHttpDebug(() => HTTP.post<DeviceAuthorization>(`${this.identityHost}/oauth/device_authorization`, {
        body: form({
          apps: name ? undefined : opts.apps?.join(','),
          authorization_name: name,
          client_id: clientId,
          description: hostname, // api shows it as "Heroku CLI: <hostname>"
          expires_in: opts.expiresIn ? String(opts.expiresIn) : undefined,
          scope: name ? undefined : scope.join(' '),
        }),
        headers: formHeaders,
      }))
      grant = body
    } catch (error: any) {
      this.throwDeviceError(error)
    }

    const url = grant.verification_uri_complete ?? grant.verification_uri
    ux.stderr(`heroku: To log in, open ${ansis.greenBright(grant.verification_uri)} and enter the code ${ansis.bold(grant.user_code)}`)
    if (grant.verification_uri_complete) ux.stderr(`heroku: Or open ${ansis.greenBright(grant.verification_uri_complete)}`)
    ux.stderr(`heroku: The code expires in ${Math.round(grant.expires_in / 60)} minutes. ${name ? `Log in as \`${name}\`` : `Scopes: ${scope.join(' ')}`}`)
    if (!opts.device) {
      try {
        const open = (await import('open')).default
        const cp = await open(url, {wait: false, ...(opts.browser ? {app: {name: opts.browser}} : {})})
        cp.on('error', () => {})
      } catch {
        // the URL is printed above
      }
    }

    ux.action.start('heroku: Waiting for approval')
    const {token, userId} = await this.pollDeviceToken(grant, clientId, formHeaders)
    ux.action.stop()

    const login = userId || 'scoped-login'
    this.heroku.setAuthEntry({account: login, token})
    return {login, password: token}
  }

  private getLoginMethodFromPromptKey(key: string): 'browser' {
    if (key === '\u0003') {
      ux.error('Login cancelled by user', {exit: 130})
    }

    if (key.toLowerCase() === 'q') {
      ux.error('Login cancelled by user')
    }

    return 'browser'
  }

  private async interactive(login?: string, expiresIn?: number): Promise<NetrcEntry> {
    ux.stderr('heroku: Enter your login credentials\n')
    const {email} = await prompter.prompt<{email: string}>([{
      default: login,
      message: 'Email',
      name: 'email',
      type: 'input',
    }])
    login = email

    const {password} = await prompter.prompt<{password: string}>([{
      message: 'Password',
      name: 'password',
      type: 'password',
    }])

    let auth
    try {
      auth = await this.createOAuthToken(login!, password, {expiresIn})
    } catch (error: any) {
      if (error.body && error.body.id === 'device_trust_required') {
        error.body.message = 'The interactive flag requires Two-Factor Authentication to be enabled on your account. Please use heroku login.'
        throw error
      }

      if (!error.body || error.body.id !== 'two_factor') {
        throw error
      }

      const {secondFactor} = await prompter.prompt<{secondFactor: string}>([{
        message: 'Two-factor code',
        name: 'secondFactor',
        type: 'password',
      }])
      auth = await this.createOAuthToken(login!, password, {expiresIn, secondFactor})
    }

    this.heroku.setAuthEntry({account: auth.login, token: auth.password})
    return auth
  }

  private isCurrentOAuthToken(localToken: string, apiToken: string): boolean {
    const asteriskIndex = apiToken.indexOf(REDACTED_TOKEN_ASTERISKS)

    if (asteriskIndex === -1) {
      // raw value stored, direct match works
      return localToken === apiToken
    }

    const prefix = apiToken.slice(0, asteriskIndex)
    const suffix = apiToken.slice(asteriskIndex + REDACTED_TOKEN_ASTERISKS.length)
    return localToken.startsWith(prefix) && (suffix === '' || localToken.endsWith(suffix))
  }

  // Whether the token holds granular scopes only (app:..., team:...), per GET /oauth/authorizations/current. Any
  // failure (an older api, a network error) means "no": today's logout then runs unchanged.
  private async isGranularLogin(token: string): Promise<boolean> {
    try {
      const {body} = await HTTP.get<{scope?: string[]}>(`${vars.apiUrl}/oauth/authorizations/current`, headers(token))
      const scopes = body.scope ?? []
      return scopes.length > 0 && scopes.every(s => /^(app|team):/.test(s))
    } catch {
      return false
    }
  }

  private async pollDeviceToken(grant: DeviceAuthorization, clientId: string, formHeaders: Record<string, string>): Promise<{token: string, userId?: string}> {
    let interval = grant.interval ?? 5
    const deadline = Date.now() + (grant.expires_in * 1000)
    while (Date.now() < deadline) {
      // eslint-disable-next-line no-await-in-loop
      await this.sleep(interval * 1000)
      try {
        // eslint-disable-next-line no-await-in-loop
        const {body} = await withoutHttpDebug(() => HTTP.post<{access_token?: string, user_id?: string}>(`${this.identityHost}/oauth/token`, {
          body: form({client_id: clientId, device_code: grant.device_code, grant_type: DEVICE_GRANT_TYPE}),
          headers: formHeaders,
        }))
        if (body.access_token) return {token: body.access_token, userId: body.user_id}
        cliDebug('device grant: token response without an access_token')
      } catch (error: any) {
        const code = error.http?.body?.error
        if (code === 'authorization_pending') continue
        if (code === 'slow_down') {
          interval += 5
          continue
        }

        if (code === 'access_denied') ux.error('Login was denied in the browser')
        if (code === 'expired_token') ux.error('The code expired before it was approved. Run `heroku login` again.')
        this.throwDeviceError(error)
      }
    }

    return ux.error('The code expired before it was approved. Run `heroku login` again.')
  }

  private async saveToken(entry: NetrcEntry) {
    await saveAuth(entry.login, entry.password, [vars.apiHost, vars.httpGitHost])
    const config = getStorageConfig()
    if (config.credentialStore && this.config.dataDir) {
      await writeLoginState(this.config.dataDir, entry.login)
    }
  }

  private showManualBrowserLoginUrl(url: string) {
    ux.warn('If browser does not open, visit:')
    ux.stderr(ansis.greenBright(url))
  }

  private async sso(): Promise<NetrcEntry> {
    const open = (await import('open')).default
    let url = process.env.SSO_URL
    let org = process.env.HEROKU_ORGANIZATION
    if (!url) {
      const {orgName} = await prompter.prompt<{orgName: string}>([{
        default: org,
        message: 'Organization name',
        name: 'orgName',
        type: 'input',
      }])
      org = orgName
      url = `https://sso.heroku.com/saml/${encodeURIComponent(org!)}/init?cli=true`
    }

    // TODO: handle browser
    cliDebug(`opening browser to ${url}`)
    ux.stderr(`Opening browser to:\n${url}\n`)
    ux.stderr(ansis.gray(`If the browser fails to open or you're authenticating on a remote
machine, please manually open the URL above in your browser.\n`))
    await open(url, {wait: false})

    const {password} = await prompter.prompt<{password: string}>([{
      message: 'Access token',
      name: 'password',
      type: 'password',
    }])
    ux.action.start('Validating token')
    const {body: account} = await HTTP.get<Heroku.Account>(`${vars.apiUrl}/account`, headers(password))
    ux.action.stop()
    this.heroku.setAuthEntry({account: account.email, token: password})
    return {
      login: account.email!,
      password,
    }
  }

  private throwDeviceError(error: any): never {
    const body = error.http?.body
    if (body?.error_description || body?.error) {
      ux.error(`Login failed: ${body.error_description ?? body.error}${body.error_description && body.error ? ` (${body.error})` : ''}`)
    }

    throw error
  }
}
