import {Config} from '@oclif/core/config'
import {expect, fancy} from 'fancy-test'
import nock from 'nock'
import {hostname} from 'node:os'
import {dirname, resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import * as sinon from 'sinon'

import {Command as CommandBase} from '../src/command.js'
import {setCredentialManagerProvider} from '../src/credential-manager.js'
import {LOGIN_TEMPLATES, templateScopes} from '../src/login-templates.js'
import {Login} from '../src/login.js'
import {restoreCredentialManagerStub} from './helpers/credential-manager-stub.js'

class Command extends CommandBase {
  async run() {}
}

const __dirname = dirname(fileURLToPath(import.meta.url))
const test = fancy.add('config', () => new Config({root: resolve(__dirname, '../package.json')}))

const TOKEN = 'HRKU-device-secret-token'
const CLIENT = '9f3e1c13-5c0b-4e13-9c13-c11000000013'
const USER_ID = '5ea5e1d0-0000-4000-8000-000000000001'
const GRANT = {
  device_code: 'dev-code-123',
  expires_in: 600,
  interval: 5,
  user_code: 'WDJB-MJHT',
  verification_uri: 'https://id.heroku.com/device',
  verification_uri_complete: 'https://id.heroku.com/device?user_code=WDJB-MJHT',
}

const parse = (body: string) => Object.fromEntries(new URLSearchParams(body))

describe('scoped login (device grant)', () => {
  let identity: nock.Scope
  let sleep: sinon.SinonStub
  let saved: Array<{account: string, token: string}>
  let savedKey: string | undefined

  beforeEach(() => {
    savedKey = process.env.HEROKU_API_KEY
    delete process.env.HEROKU_API_KEY
    identity = nock('https://id.heroku.com')
    sleep = sinon.stub(Login.prototype as any, 'sleep').resolves()
    saved = []
    setCredentialManagerProvider({
      async getAuth() {
        throw new Error('No auth found')
      },
      async removeAuth() {},
      async saveAuth(account: string, token: string) {
        saved.push({account, token})
      },
    })
  })

  afterEach(() => {
    sinon.restore()
    restoreCredentialManagerStub()
    nock.cleanAll()
    if (savedKey === undefined) delete process.env.HEROKU_API_KEY
    else process.env.HEROKU_API_KEY = savedKey
  })

  const tokenRequest = () => identity.post('/oauth/token', body => {
    const f = parse(body as any)
    return f.grant_type === 'urn:ietf:params:oauth:grant-type:device_code' && f.device_code === GRANT.device_code && f.client_id === CLIENT
  })

  test
    .stderr()
    .it('asks for the device grant, prints the URL and code, then saves the token under the user id', async ctx => {
      let sent: Record<string, string> = {}
      identity.post('/oauth/device_authorization', body => {
        sent = parse(body as any)
        return true
      }).reply(200, GRANT)
      tokenRequest().reply(200, {access_token: TOKEN, token_type: 'Bearer', user_id: USER_ID})

      const cmd = new Command([], ctx.config)
      await cmd.heroku.login({
        apps: ['app-one', 'app-two'], device: true, expiresIn: 3600, scope: ['app:selected.dynos.write', 'app:selected.logs.read'],
      })

      expect(sent).to.include({
        apps: 'app-one,app-two',
        client_id: CLIENT,
        expires_in: '3600',
        scope: 'app:selected.dynos.write app:selected.logs.read',
      })
      expect(sent.description).to.equal(hostname())
      expect(ctx.stderr).to.contain('https://id.heroku.com/device')
      expect(ctx.stderr).to.contain('WDJB-MJHT')
      expect(ctx.stderr).to.contain('expires in 10 minutes')
      expect(ctx.stderr).not.to.contain(TOKEN)
      expect(saved).to.deep.equal([{account: USER_ID, token: TOKEN}])
      // no /account and no /oauth/authorizations/current: the email needs `identity`
      expect(nock.pendingMocks()).to.deep.equal([])
    })

  test
    .stderr()
    .it('keeps polling on authorization_pending, at the interval', async ctx => {
      identity.post('/oauth/device_authorization').reply(200, GRANT)
      tokenRequest().times(2).reply(400, {error: 'authorization_pending'})
      tokenRequest().reply(200, {access_token: TOKEN})

      await new Command([], ctx.config).heroku.login({device: true, template: 'scale'})

      expect(sleep.args.map(a => a[0])).to.deep.equal([5000, 5000, 5000])
      expect(saved).to.have.length(1)
    })

  test
    .stderr()
    .it('slow_down lengthens the interval by 5 seconds, for the rest of the login', async ctx => {
      identity.post('/oauth/device_authorization').reply(200, GRANT)
      tokenRequest().reply(400, {error: 'slow_down'})
      tokenRequest().reply(400, {error: 'authorization_pending'})
      tokenRequest().reply(200, {access_token: TOKEN})

      await new Command([], ctx.config).heroku.login({device: true, template: 'scale'})

      expect(sleep.args.map(a => a[0])).to.deep.equal([5000, 10_000, 10_000])
    })

  test
    .stderr()
    .it('stops with a clear message on access_denied and saves nothing', async ctx => {
      identity.post('/oauth/device_authorization').reply(200, GRANT)
      tokenRequest().reply(400, {error: 'access_denied'})

      let message = ''
      await new Command([], ctx.config).heroku.login({device: true, template: 'scale'}).catch(error => {
        message = error.message
      })

      expect(message).to.contain('Login was denied')
      expect(saved).to.deep.equal([])
    })

  test
    .stderr()
    .it('stops with a clear message on expired_token', async ctx => {
      identity.post('/oauth/device_authorization').reply(200, GRANT)
      tokenRequest().reply(400, {error: 'expired_token'})

      let message = ''
      await new Command([], ctx.config).heroku.login({device: true, template: 'scale'}).catch(error => {
        message = error.message
      })

      expect(message).to.contain('The code expired')
      expect(saved).to.deep.equal([])
    })

  test
    .stderr()
    .it("doesn't arm the 10-minute login timer: the code's expiry ends the wait", async ctx => {
      const timers = sinon.spy(globalThis, 'setTimeout')
      identity.post('/oauth/device_authorization').reply(200, GRANT)
      tokenRequest().reply(200, {access_token: TOKEN})

      await new Command([], ctx.config).heroku.login({device: true, template: 'scale'})

      expect(timers.args.map(a => a[1])).not.to.include(1000 * 60 * 10)
      expect(saved).to.have.length(1)
    })

  test
    .stderr()
    .it('reports the identity host\'s refusal of the request (a static scope, say)', async ctx => {
      identity.post('/oauth/device_authorization').reply(400, {error: 'invalid_scope', error_description: 'static scopes are not allowed'})

      let message = ''
      await new Command([], ctx.config).heroku.login({device: true, scope: ['global']}).catch(error => {
        message = error.message
      })

      expect(message).to.contain('static scopes are not allowed')
      expect(message).to.contain('invalid_scope')
    })

  test
    .stderr()
    .it('refuses when HEROKU_API_KEY is set, with the hint, before any request', async ctx => {
      process.env.HEROKU_API_KEY = 'x'
      let message = ''
      await new Command([], ctx.config).heroku.login({device: true, template: 'scale'}).catch(error => {
        message = error.message
      })

      expect(message).to.contain('Cannot log in with HEROKU_API_KEY set')
      expect(message).to.contain('unset HEROKU_API_KEY first')
      expect(nock.pendingMocks()).to.deep.equal([])
    })

  test
    .stderr()
    .it('rejects an unknown template, listing the known ones', async ctx => {
      let message = ''
      await new Command([], ctx.config).heroku.login({device: true, template: 'nope'}).catch(error => {
        message = error.message
      })

      expect(message).to.contain('Unknown template "nope"')
      for (const name of LOGIN_TEMPLATES) expect(message).to.contain(name)
    })

  test
    .stderr()
    .it('refuses --scope with --template, and --device without either', async ctx => {
      const cmd = new Command([], ctx.config)
      const messages: string[] = []
      await cmd.heroku.login({scope: ['app:selected.write'], template: 'scale'}).catch(error => messages.push(error.message))
      await cmd.heroku.login({device: true}).catch(error => messages.push(error.message))

      expect(messages[0]).to.contain('cannot be used together')
      expect(messages[1]).to.contain('--device needs --scope, --template or --authorization')
    })

  test
    .stderr()
    .it('--authorization sends authorization_name and no scope or apps, and the prompt says who it logs in as', async ctx => {
      let sent: Record<string, string> = {}
      identity.post('/oauth/device_authorization', body => {
        sent = parse(body as any)
        return true
      }).reply(200, GRANT)
      tokenRequest().reply(200, {access_token: TOKEN, token_type: 'Bearer', user_id: USER_ID})

      await new Command([], ctx.config).heroku.login({
        authorization: 'deploy-bot', device: true, expiresIn: 3600, method: 'device',
      })

      expect(sent).to.include({authorization_name: 'deploy-bot', client_id: CLIENT, expires_in: '3600'})
      expect(sent).not.to.have.property('scope')
      expect(sent).not.to.have.property('apps')
      expect(ctx.stderr).to.contain('Log in as `deploy-bot`')
      expect(ctx.stderr).not.to.contain('Scopes:')
      expect(ctx.stderr).not.to.contain(TOKEN)
      expect(saved).to.deep.equal([{account: USER_ID, token: TOKEN}])
    })

  test
    .stderr()
    .it('--authorization refuses scope, template, apps and an interactive method, before any request', async ctx => {
      const cmd = new Command([], ctx.config)
      const messages: string[] = []
      for (const extra of [{scope: ['app:selected.write']}, {template: 'scale'}, {apps: ['a']}, {method: 'interactive' as const}]) {
        // eslint-disable-next-line no-await-in-loop
        await cmd.heroku.login({authorization: 'deploy-bot', ...extra}).catch(error => messages.push(error.message))
      }

      expect(messages).to.have.length(4)
      expect(messages[0]).to.contain('--authorization cannot be used with')
      expect(messages[1]).to.contain('--authorization cannot be used with')
      expect(messages[2]).to.contain('--authorization cannot be used with')
      expect(messages[3]).to.contain('need the device login')
      expect(nock.pendingMocks()).to.deep.equal([])
    })

  test
    .stderr()
    .it('saves a placeholder login when the token response has no user id', async ctx => {
      identity.post('/oauth/device_authorization').reply(200, GRANT)
      tokenRequest().reply(200, {access_token: TOKEN})

      await new Command([], ctx.config).heroku.login({device: true, template: 'scale'})

      expect(saved).to.deep.equal([{account: 'scoped-login', token: TOKEN}])
    })

  test
    .stderr()
    .it('uses HEROKU_IDENTITY_HOST and HEROKU_OAUTH_CLIENT_ID when set', async ctx => {
      process.env.HEROKU_IDENTITY_HOST = 'https://id.example.test'
      process.env.HEROKU_OAUTH_CLIENT_ID = 'other-client'
      try {
        let sent: Record<string, string> = {}
        nock('https://id.example.test').post('/oauth/device_authorization', body => {
          sent = parse(body as any)
          return true
        }).reply(200, GRANT)
        nock('https://id.example.test').post('/oauth/token').reply(200, {access_token: TOKEN})

        await new Command([], ctx.config).heroku.login({device: true, template: 'scale'})
        expect(sent.client_id).to.equal('other-client')
      } finally {
        delete process.env.HEROKU_IDENTITY_HOST
        delete process.env.HEROKU_OAUTH_CLIENT_ID
      }
    })

  test
    .stderr()
    .it('prints no token in --debug output (http debug is off during the poll)', async ctx => {
      const debug = (await import('debug')).default
      const lines: string[] = []
      const write = process.stderr.write.bind(process.stderr)
      debug.enable('http')
      debug.log = (...args: any[]) => {
        lines.push(args.join(' '))
      }

      try {
        identity.post('/oauth/device_authorization').reply(200, GRANT)
        tokenRequest().reply(200, {access_token: TOKEN})

        await new Command([], ctx.config).heroku.login({device: true, template: 'scale'})
      } finally {
        debug.disable()
        debug.log = write as any
      }

      expect(lines.join('\n')).not.to.contain(TOKEN)
      expect(lines.join('\n')).not.to.contain(GRANT.device_code)
    })
})

describe('templates', () => {
  it('expands the Dashboard table', () => {
    expect(templateScopes('scale')).to.deep.equal(['app:selected.info.read', 'app:selected.dynos.write'])
    expect(templateScopes('deploy')).to.deep.equal([
      'app:selected.info.read',
      'app:selected.code.write',
      'app:selected.dynos.write',
      'app:selected.config-vars.write',
      'app:selected.logs.read',
      'app:selected.addons.read',
    ])
    expect(templateScopes('everything')).to.deep.equal(['app:selected.write'])
  })

  it('read-no-secrets leaves out config vars, logs and groups with no read side', () => {
    const scopes = templateScopes('read-no-secrets')!
    expect(scopes).to.include('app:selected.info.read')
    expect(scopes.join(' ')).not.to.match(/config-vars|logs|run|webhooks|lifecycle/)
    expect(scopes.every(s => s.endsWith('.read'))).to.equal(true)
  })

  it('returns undefined for an unknown name', () => {
    expect(templateScopes('nope')).to.equal(undefined)
  })
})

describe('logout of a scoped login', () => {
  let api: nock.Scope

  beforeEach(() => {
    api = nock('https://api.heroku.com')
    setCredentialManagerProvider({
      async getAuth() {
        return {account: 'a@example.com', token: 'scoped-token'}
      },
      async removeAuth() {},
      async saveAuth() {},
    })
  })

  afterEach(() => {
    sinon.restore()
    restoreCredentialManagerStub()
    nock.cleanAll()
  })

  test
    .it('deletes the token with DELETE /oauth/tokens/~ and makes none of today\'s calls', async ctx => {
      api.get('/oauth/authorizations/current').reply(200, {scope: ['app:selected.dynos.write']})
      api.delete('/oauth/tokens/~').matchHeader('authorization', 'Bearer scoped-token').reply(200, {})
      api.delete('/oauth/sessions/~').reply(200, {})
      api.get('/oauth/authorizations').reply(200, [])

      await new Command([], ctx.config).heroku.logout()

      // only today's two calls are left unused
      expect(nock.pendingMocks().sort()).to.deep.equal([
        'DELETE https://api.heroku.com:443/oauth/sessions/~',
        'GET https://api.heroku.com:443/oauth/authorizations',
      ])
    })

  test
    .it('tolerates a token that is already gone', async ctx => {
      api.get('/oauth/authorizations/current').reply(200, {scope: ['app:selected.dynos.write']})
      api.delete('/oauth/tokens/~').reply(401, {id: 'unauthorized'})

      await new Command([], ctx.config).heroku.logout()
    })

  test
    .it('a global login still takes today\'s calls, and not DELETE /oauth/tokens/~', async ctx => {
      api.get('/oauth/authorizations/current').reply(200, {scope: ['global']})
      api.delete('/oauth/tokens/~').reply(200, {})
      api.delete('/oauth/sessions/~').reply(200, {})
      api.get('/oauth/authorizations').reply(200, [])
      api.get('/oauth/authorizations/~').reply(200, {})

      await new Command([], ctx.config).heroku.logout()

      expect(nock.pendingMocks()).to.deep.equal(['DELETE https://api.heroku.com:443/oauth/tokens/~'])
    })

  test
    .it('tolerates a 403 from today\'s calls', async ctx => {
      api.get('/oauth/authorizations/current').reply(200, {scope: ['read']})
      api.delete('/oauth/sessions/~').reply(403, {id: 'forbidden'})
      api.get('/oauth/authorizations').reply(403, {id: 'forbidden'})

      await new Command([], ctx.config).heroku.logout()
    })
})
