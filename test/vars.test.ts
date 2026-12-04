import {expect} from 'chai'
import sinon from 'sinon'

import {Vars, vars} from '../src/vars.js'

describe('vars', () => {
  const {env} = process

  beforeEach(() => {
    process.env = {}
  })

  afterEach(() => {
    process.env = env
  })

  it('sets vars by default', () => {
    expect(vars.host).to.equal('heroku.com')
    expect(vars.apiHost).to.equal('api.heroku.com')
    expect(vars.gitHost).to.equal('heroku.com')
    expect(vars.apiUrl).to.equal('https://api.heroku.com')
    expect(vars.gitHost).to.equal('heroku.com')
    expect(vars.httpGitHost).to.equal('git.heroku.com')
    expect(vars.gitPrefixes).to.deep.equal(['git@heroku.com:', 'ssh://git@heroku.com/', 'https://git.heroku.com/'])
    expect(vars.particleboardUrl).to.equal('https://particleboard.heroku.com')
  })

  it('respects valid HEROKU_HOST values', () => {
    // Test with a valid heroku.com subdomain
    process.env.HEROKU_HOST = 'staging.heroku.com'
    expect(vars.apiHost).to.equal('api.staging.heroku.com')
    expect(vars.apiUrl).to.equal('https://api.staging.heroku.com')
    expect(vars.gitHost).to.equal('staging.heroku.com')
    expect(vars.host).to.equal('staging.heroku.com')
    expect(vars.httpGitHost).to.equal('git.staging.heroku.com')
    expect(vars.gitPrefixes).to.deep.equal(['git@staging.heroku.com:', 'ssh://git@staging.heroku.com/', 'https://git.staging.heroku.com/'])
    expect(vars.particleboardUrl).to.equal('https://particleboard.heroku.com')
  })

  it('rejects invalid HEROKU_HOST values for security', () => {
    // The API host throws rather than falling back, so a token is never sent to a host the user didn't mean. The
    // Git host still falls back to the default.
    process.env.HEROKU_HOST = 'bogus-server.com'
    expect(vars.host).to.equal('heroku.com')
    expect(() => vars.apiHost).to.throw('HEROKU_HOST must use a heroku.com, herokai.com, herokuspace.com, or herokudev.com host')
    expect(() => vars.apiUrl).to.throw('HEROKU_HOST must use a heroku.com, herokai.com, herokuspace.com, or herokudev.com host')
  })

  it('rejects a look-alike loopback host that only contains "localhost"', () => {
    // Regression: a substring match accepted `localhost.attacker.example`, which
    // resolves to https://api.localhost.attacker.example — an attacker-controlled
    // host that would then be handed the CLI auth token. It must be rejected and
    // fall back to the default so no token is sent off-host.
    process.env.HEROKU_HOST = 'localhost.attacker.example'
    expect(vars.host).to.equal('heroku.com')
    expect(() => vars.apiHost).to.throw('HEROKU_HOST must use a heroku.com')
    expect(() => vars.apiUrl).to.throw('HEROKU_HOST must use a heroku.com')
  })

  it('rejects a host that embeds a heroku domain in userinfo', () => {
    // `api.heroku.com@evil.com` parses to the host `evil.com`; a scheme-stripped
    // substring test would have let it through.
    process.env.HEROKU_HOST = 'https://api.heroku.com@evil.com'
    expect(vars.host).to.equal('heroku.com')
    expect(() => vars.apiUrl).to.throw('HEROKU_HOST must not include user information')
  })

  it('accepts genuine loopback hosts', () => {
    process.env.HEROKU_HOST = 'http://localhost:5000'
    expect(vars.host).to.equal('http://localhost:5000')
    expect(vars.apiUrl).to.equal('http://localhost:5000')
    expect(vars.apiHost).to.equal('localhost:5000')
  })

  it('uses a bare loopback HEROKU_HOST as the API host, without an api. prefix', () => {
    process.env.HEROKU_HOST = 'localhost:5000'
    expect(vars.apiUrl).to.equal('https://localhost:5000')
    expect(vars.apiHost).to.equal('localhost:5000')
  })

  it('rejects a bare HEROKU_HOST that is already an API host', () => {
    process.env.HEROKU_HOST = 'api.staging.heroku.com'
    expect(() => vars.apiUrl).to.throw('HEROKU_HOST must be an environment domain')
  })

  it('prefers HEROKU_PLATFORM_HOST, then HEROKU_API_URL, over HEROKU_HOST for the API', () => {
    process.env.HEROKU_HOST = 'staging.heroku.com'
    process.env.HEROKU_API_URL = 'https://api.other.herokudev.com'
    expect(vars.apiUrl).to.equal('https://api.other.herokudev.com')
    expect(vars.apiHost).to.equal('api.other.herokudev.com')
    expect(vars.httpGitHost).to.equal('git.staging.heroku.com')

    process.env.HEROKU_PLATFORM_HOST = 'api.platform.herokudev.com:8443'
    expect(vars.apiUrl).to.equal('https://api.platform.herokudev.com:8443')
    expect(vars.apiHost).to.equal('api.platform.herokudev.com:8443')
  })

  it('names a credential Git host only when it is in the same environment as the API host', () => {
    expect(vars.credentialGitHost).to.equal('git.heroku.com')
    process.env.HEROKU_HOST = 'staging.heroku.com'
    expect(vars.credentialGitHost).to.equal('git.staging.heroku.com')
    process.env.HEROKU_API_URL = ' '
    expect(vars.credentialGitHost).to.equal('git.staging.heroku.com')

    for (const name of ['HEROKU_API_URL', 'HEROKU_PLATFORM_HOST']) {
      process.env = {[name]: 'https://api.staging.herokudev.com'}
      expect(vars.credentialGitHost, name).to.be.undefined
      expect(vars.httpGitHost, name).to.equal('git.heroku.com')
      process.env.HEROKU_GIT_HOST = 'git.staging.herokudev.com'
      expect(vars.credentialGitHost, name).to.equal('git.staging.herokudev.com')
    }
  })

  it('keeps the credential Git host when an API override names the same environment', () => {
    for (const name of ['HEROKU_API_URL', 'HEROKU_PLATFORM_HOST']) {
      process.env = {[name]: 'https://api.heroku.com'}
      expect(vars.credentialGitHost, name).to.equal('git.heroku.com')
      process.env = {HEROKU_HOST: 'staging.herokudev.com', [name]: 'https://API.staging.herokudev.com'}
      expect(vars.credentialGitHost, name).to.equal('git.staging.herokudev.com')
    }
  })

  it('pairs loopback Git and API hosts', () => {
    process.env.HEROKU_HOST = 'http://localhost:5000'
    expect(vars.credentialGitHost).to.equal('localhost:5000')
    process.env.HEROKU_HOST = 'localhost:5000'
    expect(vars.credentialGitHost).to.equal('git.localhost:5000')
    process.env.HEROKU_HOST = 'http://[::1]:5000'
    expect(vars.apiHost).to.equal('[::1]:5000')
    expect(vars.credentialGitHost).to.equal('[::1]:5000')
  })

  it('respects legitimate HEROKU_HOST as url', () => {
    // Test with a valid heroku.com subdomain URL
    process.env.HEROKU_HOST = 'https://staging.heroku.com'
    expect(vars.host).to.equal('https://staging.heroku.com')
    expect(vars.apiHost).to.equal('staging.heroku.com')
    expect(vars.apiUrl).to.equal('https://staging.heroku.com')
    expect(vars.gitHost).to.equal('staging.heroku.com')
    expect(vars.httpGitHost).to.equal('staging.heroku.com')
    expect(vars.gitPrefixes).to.deep.equal(['git@staging.heroku.com:', 'ssh://git@staging.heroku.com/', 'https://staging.heroku.com/'])
    expect(vars.particleboardUrl).to.equal('https://particleboard.heroku.com')
  })

  it('rejects invalid HEROKU_HOST URLs', () => {
    // Test that invalid URL hosts are rejected and fallback to default
    process.env.HEROKU_HOST = 'https://bogus-server.com'
    expect(vars.host).to.equal('heroku.com')
    expect(() => vars.apiHost).to.throw('HEROKU_HOST must use a heroku.com')
    expect(() => vars.apiUrl).to.throw('HEROKU_HOST must use a heroku.com')
  })

  it('rejects a HEROKU_HOST that uses plain http:// for a remote host', () => {
    const fresh = new Vars()
    const stderr = sinon.stub(process.stderr, 'write').returns(true)
    try {
      process.env.HEROKU_HOST = 'http://staging.heroku.com'
      expect(fresh.host).to.equal('heroku.com')
      expect(fresh.gitHost).to.equal('heroku.com')
      expect(() => fresh.apiUrl).to.throw('HEROKU_HOST must use https:// unless it points at localhost')
    } finally {
      stderr.restore()
    }

    expect(stderr.args.map(([chunk]) => String(chunk)).join('')).to.include("Invalid HEROKU_HOST 'http://staging.heroku.com'")
  })

  it('warns about an invalid HEROKU_HOST once per value, however often it is read', () => {
    const fresh = new Vars()
    const stderr = sinon.stub(process.stderr, 'write').returns(true)
    try {
      process.env.HEROKU_HOST = 'bogus.example.com'
      for (let i = 0; i < 5; i++) expect(fresh.gitPrefixes).to.include('https://git.heroku.com/')
      process.env.HEROKU_HOST = 'other.example.com'
      expect(fresh.host).to.equal('heroku.com')
    } finally {
      stderr.restore()
    }

    const warnings = stderr.args.map(([chunk]) => String(chunk)).filter(line => line.includes('Invalid HEROKU_HOST'))
    expect(warnings).to.have.length(2)
    expect(warnings[0]).to.include("'bogus.example.com'")
    expect(warnings[1]).to.include("'other.example.com'")
  })

  for (const [value, expected] of [
    ['https://particleboard.staging.herokudev.com', 'https://particleboard.staging.herokudev.com'],
    ['particleboard-staging-cloud.herokuapp.com', 'https://particleboard-staging-cloud.herokuapp.com'],
    ['http://localhost:5001', 'http://localhost:5001'],
    ['https://particleboard.heroku.com/', 'https://particleboard.heroku.com'],
    ['https://PARTICLEBOARD.heroku.com:8443', 'https://particleboard.heroku.com:8443'],
  ]) {
    it(`accepts HEROKU_PARTICLEBOARD_URL=${value} as ${expected}`, () => {
      process.env.HEROKU_PARTICLEBOARD_URL = value
      expect(vars.particleboardUrl).to.equal(expected)
    })
  }

  const untrustedHost = 'HEROKU_PARTICLEBOARD_URL must use a heroku.com, herokai.com, herokuspace.com, or herokudev.com host'
  const notHttps = 'HEROKU_PARTICLEBOARD_URL must use https:// unless it points at localhost'
  const notOrigin = 'HEROKU_PARTICLEBOARD_URL must not include a path, query, or fragment'
  for (const [value, message] of [
    ['https://customhost', untrustedHost],
    ['https://evil.herokuapp.com', untrustedHost],
    ['https://x.particleboard-staging-cloud.herokuapp.com', untrustedHost],
    ['https://particleboard-staging-cloud.herokuapp.com.evil.com', untrustedHost],
    ['http://particleboard.heroku.com', notHttps],
    ['http://particleboard-staging-cloud.herokuapp.com', notHttps],
    ['https://particleboard.heroku.com/v1', notOrigin],
    ['https://particleboard.heroku.com?q=1', notOrigin],
    ['https://u:p@particleboard.heroku.com', 'HEROKU_PARTICLEBOARD_URL must not include user information'],
  ]) {
    it(`rejects HEROKU_PARTICLEBOARD_URL=${value}`, () => {
      process.env.HEROKU_PARTICLEBOARD_URL = value
      expect(() => vars.particleboardUrl).to.throw(message)
    })
  }

  it('respects HEROKU_CLOUD', () => {
    process.env.HEROKU_CLOUD = 'staging'
    expect(vars.particleboardUrl).to.equal('https://particleboard-staging-cloud.herokuapp.com')
  })

  for (const value of ['', '  ']) {
    it(`uses HEROKU_CLOUD when HEROKU_PARTICLEBOARD_URL is ${JSON.stringify(value)}`, () => {
      process.env.HEROKU_CLOUD = 'staging'
      process.env.HEROKU_PARTICLEBOARD_URL = value
      expect(vars.particleboardUrl).to.equal('https://particleboard-staging-cloud.herokuapp.com')
    })
  }

  it('rejects an untrusted HEROKU_PARTICLEBOARD_URL even with HEROKU_CLOUD set', () => {
    process.env.HEROKU_CLOUD = 'staging'
    process.env.HEROKU_PARTICLEBOARD_URL = 'https://customhost'
    expect(() => vars.particleboardUrl).to.throw(untrustedHost)
  })

  it('prefers HEROKU_PARTICLEBOARD_URL over HEROKU_CLOUD', () => {
    process.env.HEROKU_CLOUD = 'staging'
    process.env.HEROKU_PARTICLEBOARD_URL = 'https://particleboard.heroku.com'
    expect(vars.particleboardUrl).to.equal('https://particleboard.heroku.com')
  })
})
