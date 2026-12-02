import {resolveServiceBaseUrl} from '@heroku/heroku-fetch'
import {ux} from '@oclif/core/ux'
import * as url from 'node:url'

import {ALLOWED_HEROKU_DOMAINS, LOCALHOST_DOMAINS} from './api-client.js'

export class Vars {
  /** The host of {@link apiUrl}, which credentials are saved and looked up under. */
  get apiHost(): string {
    return new URL(this.apiUrl).host
  }

  /**
   * The Platform API URL. heroku-fetch owns the rule (`HEROKU_PLATFORM_HOST`, then `HEROKU_API_URL`, then
   * `HEROKU_HOST`), so the CLI, its credentials, and SDK clients created without a `baseUrl` all use the same host.
   * Throws, naming the variable, if it holds a host that isn't a Heroku or loopback host.
   */
  get apiUrl(): string {
    return resolveServiceBaseUrl('platform')
  }

  /**
   * The Git host to save and remove the API credential under, or `undefined` for none. {@link httpGitHost} comes from
   * `HEROKU_HOST`, but `HEROKU_PLATFORM_HOST` and `HEROKU_API_URL` move the API without moving Git. So when either is
   * set, only an explicit `HEROKU_GIT_HOST` names a Git host; otherwise a staging token would be saved under, and
   * sent to, `git.heroku.com`. W-25110397 moves this rule to heroku-fetch.
   */
  get credentialGitHost(): string | undefined {
    if (this.envGitHost) return this.envGitHost
    const apiOverride = ['HEROKU_PLATFORM_HOST', 'HEROKU_API_URL'].some(name => process.env[name]?.trim())
    return apiOverride ? undefined : this.httpGitHost
  }

  get envGitHost(): string | undefined {
    return process.env.HEROKU_GIT_HOST
  }

  get envHost(): string | undefined {
    return process.env.HEROKU_HOST
  }

  get envParticleboardUrl(): string | undefined {
    return process.env.HEROKU_PARTICLEBOARD_URL
  }

  get gitHost(): string {
    if (this.envGitHost) return this.envGitHost
    if (this.host.startsWith('http')) {
      const u = url.parse(this.host)
      if (u.host) return u.host
    }

    return this.host
  }

  get gitPrefixes(): string[] {
    return [`git@${this.gitHost}:`, `ssh://git@${this.gitHost}/`, `https://${this.httpGitHost}/`]
  }

  /**
   * The `HEROKU_HOST` environment domain, used for the Git and container registry hosts. The API host comes from
   * heroku-fetch instead (see {@link apiUrl}). Moving the Git host rule to heroku-fetch is W-25110397.
   */
  get host(): string {
    const {envHost} = this

    if (envHost && !this.isValidHerokuHost(envHost)) {
      ux.warn(`Invalid HEROKU_HOST '${envHost}' - using default`)
      return 'heroku.com'
    }

    return envHost || 'heroku.com'
  }

  get httpGitHost(): string {
    if (this.envGitHost) return this.envGitHost
    if (this.host.startsWith('http')) {
      const u = url.parse(this.host)
      if (u.host) return u.host
    }

    return `git.${this.host}`
  }

  // This should be fixed after we make our staging hostnames consistent throughout all services
  // changing the staging cloud URL to `particleboard.staging.herokudev.com`.
  get particleboardUrl(): string {
    if (this.envParticleboardUrl) return this.envParticleboardUrl
    return process.env.HEROKU_CLOUD === 'staging'
      ? 'https://particleboard-staging-cloud.herokuapp.com'
      : 'https://particleboard.heroku.com'
  }

  private isValidHerokuHost(host: string): boolean {
    // Match against the parsed hostname (no scheme, port, path, or userinfo) so
    // comparisons are exact. A substring test accepts hostile values such as
    // `localhost.attacker.example` or the `evil.com` in `api.heroku.com@evil.com`,
    // which would then be handed the CLI auth token.
    const hostname = this.parseHostname(host)
    if (!hostname) return false

    return ALLOWED_HEROKU_DOMAINS.some(domain => hostname === domain || hostname.endsWith(`.${domain}`)) || LOCALHOST_DOMAINS.includes(hostname)
  }

  private parseHostname(host: string): string | undefined {
    try {
      const withScheme = /^https?:\/\//i.test(host) ? host : `https://${host}`
      return new URL(withScheme).hostname
    } catch {
      return undefined
    }
  }
}

export const vars = new Vars()
