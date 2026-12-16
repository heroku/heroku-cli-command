import {expect} from 'chai'
import childProcess from 'node:child_process'
import sinon from 'sinon'

import {WindowsHandler} from '../../../src/credential-manager-core/credential-handlers/windows-handler.js'

// The script, options and stdin of one PowerShell call.
function scriptOf(call: sinon.SinonSpyCall): string {
  return call.args[1][3]
}

function optionsOf(call: sinon.SinonSpyCall): childProcess.ExecFileSyncOptionsWithStringEncoding {
  return call.args[2]
}

function execError(status: number): Error {
  const error = new Error('Command failed: powershell.exe -NoProfile -NonInteractive -Command <script>') as Error & {status: number}
  error.status = status
  return error
}

// The number of PowerShell calls callEveryMethod makes: one per method, and
// two for saveAuth, which removes the old credential before adding the new one.
const CALLS_FOR_EVERY_METHOD = 6

function callEveryMethod(handler: WindowsHandler, account: string, token: string): void {
  handler.getAuth(account, 'heroku-cli')
  handler.getAuthIfAvailable(account, 'heroku-cli')
  handler.listAccounts('heroku-cli')
  handler.removeAuth(account, 'heroku-cli')
  handler.saveAuth({account, service: 'heroku-cli', token})
}

describe('WindowsHandler', function () {
  let execFileStub: sinon.SinonStub
  let handler: WindowsHandler

  beforeEach(function () {
    execFileStub = sinon.stub(childProcess, 'execFileSync')
    handler = new WindowsHandler()
  })

  afterEach(function () {
    execFileStub.restore()
  })

  describe('running PowerShell', function () {
    // The CLI also reads the token from detached telemetry workers, which have
    // no console, so PowerShell runs hidden.
    it('runs PowerShell without a shell, and hides its window, for every call', function () {
      execFileStub.returns('my-secret-token')
      callEveryMethod(handler, 'test@example.com', 'mytoken')

      expect(execFileStub.callCount).to.equal(CALLS_FOR_EVERY_METHOD)
      for (const call of execFileStub.getCalls()) {
        expect(call.args[0]).to.match(/\\System32\\WindowsPowerShell\\v1\.0\\powershell\.exe$/)
        expect(call.args[1].slice(0, 3)).to.deep.equal(['-NoProfile', '-NonInteractive', '-Command'])
        expect(optionsOf(call)).to.include({encoding: 'utf8', timeout: 30_000, windowsHide: true})
        expect(optionsOf(call)).to.not.have.property('shell')
        // The token is written to stdin, so it must be a pipe.
        expect(optionsOf(call).stdio?.[0]).to.equal('pipe')
        // PowerShell needs the inherited environment, such as SystemRoot and PATH.
        expect(optionsOf(call).env).to.include({...process.env})
      }
    })

    it('runs Windows PowerShell from SystemRoot, not from PATH or the current directory', function () {
      const original = process.env.SystemRoot
      process.env.SystemRoot = String.raw`D:\Win`
      try {
        execFileStub.returns('my-secret-token')
        handler.getAuth('test@example.com', 'heroku-cli')
      } finally {
        if (original === undefined) delete process.env.SystemRoot
        else process.env.SystemRoot = original
      }

      expect(execFileStub.getCall(0).args[0]).to.equal(String.raw`D:\Win\System32\WindowsPowerShell\v1.0\powershell.exe`)
    })

    for (const [label, systemRoot] of [['unset', undefined], ['empty', ''], ['relative', 'Windows']] as const) {
      it(`runs Windows PowerShell from C:\\Windows when SystemRoot is ${label}`, function () {
        const original = process.env.SystemRoot
        if (systemRoot === undefined) delete process.env.SystemRoot
        else process.env.SystemRoot = systemRoot
        try {
          execFileStub.returns('my-secret-token')
          handler.getAuth('test@example.com', 'heroku-cli')
        } finally {
          if (original === undefined) delete process.env.SystemRoot
          else process.env.SystemRoot = original
        }

        expect(execFileStub.getCall(0).args[0]).to.equal(String.raw`C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe`)
      })
    }

    it('reads stderr only where getAuth needs it for diagnostics', function () {
      execFileStub.returns('my-secret-token')
      callEveryMethod(handler, 'test@example.com', 'mytoken')

      expect(execFileStub.callCount).to.equal(CALLS_FOR_EVERY_METHOD)
      const stderrByScript = execFileStub.getCalls().map(call => [scriptOf(call).includes('RetrievePassword'), optionsOf(call).stdio?.[2]])
      // getAuth and getAuthIfAvailable pipe stderr; the other four calls ignore it.
      expect(stderrByScript.filter(([, stderr]) => stderr === 'pipe')).to.have.length(2)
      for (const [isGet, stderr] of stderrByScript) {
        expect(stderr).to.equal(isGet ? 'pipe' : 'ignore')
      }
    })

    it('refuses values containing NUL before starting PowerShell', function () {
      expect(() => handler.listAccounts('heroku\0cli'))
        .to.throw('Failed to list accounts in Windows Credential Manager: Credential values must not contain NUL characters')
      expect(() => handler.removeAuth('a\0b@example.com', 'heroku-cli'))
        .to.throw('Failed to remove token from Windows Credential Manager: Credential values must not contain NUL characters')
      expect(() => handler.saveAuth({account: 'test@example.com', service: 'heroku-cli', token: 'tok\0en'}))
        .to.throw('Failed to store token in Windows Credential Manager: Credential values must not contain NUL characters')
      expect(() => handler.getAuth('a\0b@example.com', 'heroku-cli')).to.throw(/^Failed to retrieve credential$/)
      expect(execFileStub.called).to.equal(false)
    })

    it('reports a timeout without the command line', function () {
      execFileStub.throws(Object.assign(new Error('spawnSync powershell.exe ETIMEDOUT'), {code: 'ETIMEDOUT', signal: 'SIGTERM', status: null}))

      expect(() => handler.listAccounts('heroku-cli'))
        .to.throw(/^Failed to list accounts in Windows Credential Manager: PowerShell did not finish within 30 seconds$/)
    })

    it('keeps the token out of PowerShell transcripts and module logs', function () {
      execFileStub.returns('my-secret-token')
      callEveryMethod(handler, 'test@example.com', 'mytoken')

      for (const call of execFileStub.getCalls()) {
        expect(scriptOf(call)).to.not.include('New-Object')
      }

      const get = execFileStub.getCalls().find(call => scriptOf(call).includes('RetrievePassword'))
      expect(scriptOf(get!)).to.contain('Write-Utf8 $credential.Password')
    })

    it('keeps the account and token out of the script and the command line', function () {
      const account = 'a"$(Remove-Item C:\\x)`@example.com'
      const token = 'tok"$(whoami)'
      execFileStub.returns('my-secret-token')
      callEveryMethod(handler, account, token)

      expect(execFileStub.callCount).to.equal(CALLS_FOR_EVERY_METHOD)
      for (const call of execFileStub.getCalls()) {
        const commandLine = call.args[1].join(' ')
        expect(commandLine).to.not.include(account)
        expect(commandLine).to.not.include(token)
        expect(commandLine).to.not.include('"')
      }
    })

    it('passes the service and account as environment variables, and the token on stdin', function () {
      execFileStub.returns('')
      handler.saveAuth({account: 'test@example.com', service: 'heroku-cli', token: 'mytoken'})

      const add = execFileStub.getCall(1)
      expect(scriptOf(add)).to.contain('[IO.StreamReader]::new([Console]::OpenStandardInput(), $utf8).ReadToEnd()')
      expect(optionsOf(add).input).to.equal('mytoken')
      expect(optionsOf(add).env).to.include({
        HEROKU_CREDENTIAL_ACCOUNT: 'test@example.com', HEROKU_CREDENTIAL_SERVICE: 'heroku-cli',
      })
      expect(JSON.stringify(optionsOf(add).env)).to.not.include('mytoken')
    })

    it('sends nothing on stdin when there is no token to save', function () {
      execFileStub.returns('my-secret-token')
      handler.getAuth('test@example.com', 'heroku-cli')

      expect(optionsOf(execFileStub.getCall(0)).input).to.equal('')
    })
  })

  describe('getAuth', function () {
    it('should retrieve the token for the specified service and account', function () {
      execFileStub.returns('my-secret-token')
      const token = handler.getAuth('test@example.com', 'heroku-cli')
      const call = execFileStub.getCall(0)
      expect(scriptOf(call)).to.contain('$vault.Retrieve($env:HEROKU_CREDENTIAL_SERVICE, $env:HEROKU_CREDENTIAL_ACCOUNT)')
      expect(optionsOf(call).env).to.include({
        HEROKU_CREDENTIAL_ACCOUNT: 'test@example.com', HEROKU_CREDENTIAL_SERVICE: 'heroku-cli',
      })
      expect(token).to.equal('my-secret-token')
    })

    it('should throw an error when token is empty', function () {
      execFileStub.returns(' \n ')
      expect(() => handler.getAuth('test@example.com', 'heroku-cli'))
        .to.throw('Failed to retrieve credential: Token not found')
    })

    it('should throw when the credential is missing with the dedicated exit code', function () {
      const err = Object.assign(new Error('Command failed: private runtime detail'), {
        status: 44,
        stderr: Buffer.from('private stderr detail'),
      })
      execFileStub.throws(err)

      expect(() => handler.getAuth('missing@example.com', 'heroku-cli')).to.throw('No credentials found')
      const script = scriptOf(execFileStub.getCall(0))
      expect(script).to.contain('if (Test-MissingCredential $_.Exception) {\n    exit 44')
      // PowerShell wraps method errors, so the check walks the inner exceptions.
      expect(script).to.contain('$Exception.HResult -eq -2147023728')
      expect(script).to.contain('$Exception = $Exception.InnerException')
    })
  })

  describe('getAuthIfAvailable', function () {
    it('should return the token when the credential exists', function () {
      execFileStub.returns('my-secret-token')

      expect(handler.getAuthIfAvailable('test@example.com', 'heroku-cli')).to.equal('my-secret-token')
    })

    it('should return undefined only for the dedicated missing-credential exit code', function () {
      const err = execError(44)
      execFileStub.throws(err)

      expect(handler.getAuthIfAvailable('missing@example.com', 'heroku-cli')).to.be.undefined
    })

    it('should retain the legacy prefix for sanitized internal failures', function () {
      execFileStub.throws(new Error('Access denied: private runtime detail account-1234 heroku-cli'))

      let thrown: unknown
      try {
        handler.getAuthIfAvailable('account-1234', 'heroku-cli')
      } catch (error) {
        thrown = error
      }

      expect(thrown).to.be.instanceOf(Error)
      const {message} = thrown as Error
      expect(message).to.equal('Failed to retrieve credential: Access denied')
      expect(message).to.not.include('private')
      expect(message).to.not.include('account-1234')
      expect(message).to.not.include('heroku-cli')
    })
  })

  describe('getAuth diagnostics', function () {
    it('should throw an error when retrieval fails', function () {
      execFileStub.throws(new Error('Access denied'))
      expect(() => handler.getAuth('test@example.com', 'heroku-cli'))
        .to.throw('Failed to retrieve credential: Access denied')
    })

    it('should omit untrusted details from unrelated errors containing missing-credential phrases', function () {
      const err = new Error('Unrelated PowerShell failure: element not found; diagnostic code 0x80070490')
      execFileStub.throws(err)

      let thrown: unknown
      try {
        handler.getAuth('test@example.com', 'heroku-cli')
      } catch (error) {
        thrown = error
      }

      expect(thrown).to.be.instanceOf(Error)
      expect((thrown as Error).message).to.equal('Failed to retrieve credential')
      expect((thrown as Error).message).to.not.match(/:$/)
    })

    it('should retain only safe diagnostics from retrieval failures reported on stderr', function () {
      const err = Object.assign(new Error('Command failed: Retrieve("heroku-cli", "test@example.com")'), {
        stderr: Buffer.from('Access denied retrieving Retrieve("heroku-cli", "test@example.com")'),
      })
      execFileStub.throws(err)

      let thrown: unknown
      try {
        handler.getAuth('test@example.com', 'heroku-cli')
      } catch (error) {
        thrown = error
      }

      expect(thrown).to.be.instanceOf(Error)
      const {message} = thrown as Error
      expect(message).to.equal('Failed to retrieve credential: Access denied')
      expect(message).to.include('Access denied')
      expect(message).to.not.include('[SCRUBBED]')
      expect(message).to.not.include('test@example.com')
      expect(message).to.not.include('heroku-cli')
    })

    it('should redact unquoted account and service values from the combined error message', function () {
      const account = 'opaque-account-7f3a'
      const service = 'opaque-service-9c2b'
      const err = Object.assign(new Error(`Command failed for ${account}`), {
        stderr: Buffer.from(`Credential lookup failed for ${account} on ${service}: token=untrusted-secret-5d11; Access denied`),
      })
      execFileStub.throws(err)

      let thrown: unknown
      try {
        handler.getAuth(account, service)
      } catch (error) {
        thrown = error
      }

      expect(thrown).to.be.instanceOf(Error)
      const {message} = thrown as Error
      expect(message).to.equal('Failed to retrieve credential: Access denied')
      expect(message).to.not.include('[SCRUBBED]')
      expect(message).to.not.include(account)
      expect(message).to.not.include(service)
      expect(message).to.not.include('untrusted-secret-5d11')
    })

    it('should preserve useful error text when account and service are empty', function () {
      execFileStub.throws(new Error('Access denied'))

      expect(() => handler.getAuth('', '')).to.throw('Failed to retrieve credential: Access denied')
    })

    it('should retain the safe prefix for ordinary failures', function () {
      execFileStub.throws(new Error('Access denied'))

      let thrown: unknown
      try {
        handler.getAuth('account-1234', 'Windows')
      } catch (error) {
        thrown = error
      }

      expect(thrown).to.be.instanceOf(Error)
      const {message} = thrown as Error
      expect(message).to.equal('Failed to retrieve credential: Access denied')
      expect(message).to.not.include('Windows')
    })

    it('should use a meaningful fallback for short identifiers without substring collisions', function () {
      execFileStub.throws(new Error('Access denied'))

      let thrown: unknown
      try {
        handler.getAuth('e', 'heroku-cli')
      } catch (error) {
        thrown = error
      }

      expect(thrown).to.be.instanceOf(Error)
      const {message} = thrown as Error
      expect(message).to.not.match(/:$/)
      expect(message).to.not.match(/(^|[^A-Za-z0-9_])e($|[^A-Za-z0-9_])/i)
      expect(message).to.match(/[a-z]/i)
    })

    it('should not empty the fallback when one-character identifiers occur inside ordinary words', function () {
      execFileStub.throws(new Error('Access denied'))

      let thrown: unknown
      try {
        handler.getAuth('o', 't')
      } catch (error) {
        thrown = error
      }

      expect(thrown).to.be.instanceOf(Error)
      const {message} = thrown as Error
      expect(message).to.not.match(/:$/)
      expect(message).to.match(/[a-z]/i)
      expect(message).to.not.match(/(^|[^A-Za-z0-9_])o($|[^A-Za-z0-9_])/i)
      expect(message).to.not.match(/(^|[^A-Za-z0-9_])t($|[^A-Za-z0-9_])/i)
    })

    it('should check the composed fixed prefix for exact runtime identifiers', function () {
      execFileStub.throws(new Error('Access denied'))

      let thrown: unknown
      try {
        handler.getAuth('account-1234', 'credential')
      } catch (error) {
        thrown = error
      }

      expect(thrown).to.be.instanceOf(Error)
      const {message} = thrown as Error
      expect(message).to.equal('Authentication lookup failed')
      expect(message).to.not.equal('')
      expect(message).to.not.include('credential')
    })

    it('should omit the marker when the account value collides with the redaction marker', function () {
      const account = '[SCRUBBED]'
      execFileStub.throws(new Error(`Credential lookup failed for ${account}: Access denied`))

      let thrown: unknown
      try {
        handler.getAuth(account, 'heroku-cli')
      } catch (error) {
        thrown = error
      }

      expect(thrown).to.be.instanceOf(Error)
      const {message} = thrown as Error
      expect(message).to.equal('Failed to retrieve credential: Access denied')
      expect(message).to.not.include(account)
    })

    it('should not treat an arbitrary scrub marker as evidence of redaction', function () {
      const secret = 'customer@example.com'
      const token = 'untrusted-secret-72fd'
      const err = Object.assign(new Error('PowerShell command failed'), {
        stderr: Buffer.from(`[SCRUBBED] ${secret} token=${token}`),
      })
      execFileStub.throws(err)

      let thrown: unknown
      try {
        handler.getAuth(secret, 'heroku-cli')
      } catch (error) {
        thrown = error
      }

      expect(thrown).to.be.instanceOf(Error)
      const {message} = thrown as Error
      expect(message).to.equal('Failed to retrieve credential')
      expect(message).to.not.match(/:$/)
      expect(message).to.not.include(secret)
      expect(message).to.not.include(token)
      expect(message).to.not.include('[SCRUBBED]')
    })

    it('should check identifiers case-insensitively when composing fallback diagnostics', function () {
      execFileStub.throws(new Error('Access denied'))

      let thrown: unknown
      try {
        handler.getAuth('account-1234', 'CREDENTIAL')
      } catch (error) {
        thrown = error
      }

      expect(thrown).to.be.instanceOf(Error)
      const {message} = thrown as Error
      expect(message).to.equal('Authentication lookup failed')
      expect(message.toLowerCase()).to.not.include('credential')
      expect(message).to.not.match(/:$/)
    })

    it('should redact account and service identifiers case-insensitively', function () {
      const account = 'opaque-account-7f3a'
      const service = 'opaque-service-9c2b'
      execFileStub.throws(new Error(`ACCESS DENIED for ${account.toUpperCase()} on ${service.toUpperCase()}`))

      let thrown: unknown
      try {
        handler.getAuth(account, service)
      } catch (error) {
        thrown = error
      }

      expect(thrown).to.be.instanceOf(Error)
      const {message} = thrown as Error
      expect(message).to.equal('Failed to retrieve credential: Access denied')
      expect(message.toLowerCase()).to.not.include(account.toLowerCase())
      expect(message.toLowerCase()).to.not.include(service.toLowerCase())
      expect(message).to.not.match(/:$/)
    })

    it('should scrub sensitive data from error messages', function () {
      const err = new Error('Command failed: $vault.Retrieve("heroku-cli", "test@example.com")')
      execFileStub.throws(err)

      try {
        handler.getAuth('test@example.com', 'heroku-cli')
        expect.fail('Should have thrown an error')
      } catch (error) {
        expect(error).to.be.instanceOf(Error)
        expect((error as Error).message).to.equal('Failed to retrieve credential')
        expect((error as Error).message).to.not.match(/:$/)
        expect((error as Error).message).to.not.include('[SCRUBBED]')
        expect((error as Error).message).to.not.include('test@example.com')
        expect((error as Error).message).to.not.include('heroku-cli')
      }
    })
  })

  describe('listAccounts', function () {
    it('should list the accounts for the specified service', function () {
      execFileStub.returns('')
      handler.listAccounts('heroku-cli')

      const call = execFileStub.getCall(0)
      expect(scriptOf(call)).to.contain('FindAllByResource($env:HEROKU_CREDENTIAL_SERVICE)')
      expect(scriptOf(call)).to.contain('Write-Utf8 (($creds | ForEach-Object { $_.UserName }) -join [char]10)')
      expect(optionsOf(call).env).to.include({HEROKU_CREDENTIAL_SERVICE: 'heroku-cli'})
    })

    it('should return an array of accounts when multiple credentials are found', function () {
      const mockOutput = `
user1@example.com
user2@example.com
`
      execFileStub.returns(mockOutput)
      const accounts = handler.listAccounts('heroku-cli')

      expect(accounts).to.deep.equal(['user1@example.com', 'user2@example.com'])
    })

    it('should return a single account when only one credential is found', function () {
      const mockOutput = 'test@example.com'
      execFileStub.returns(mockOutput)
      const accounts = handler.listAccounts('heroku-cli')

      expect(accounts).to.deep.equal(['test@example.com'])
    })

    it('should return an empty array when no credentials are found', function () {
      execFileStub.returns('')
      const accounts = handler.listAccounts('heroku-cli')

      expect(accounts).to.deep.equal([])
    })

    it('should throw an error when the search command fails', function () {
      execFileStub.throws(execError(1))
      expect(() => handler.listAccounts('heroku-cli'))
        .to.throw(/^Failed to list accounts in Windows Credential Manager: PowerShell exited with code 1$/)
    })

    it('treats only a missing credential as no accounts', function () {
      execFileStub.returns('')
      handler.listAccounts('heroku-cli')

      expect(scriptOf(execFileStub.getCall(0))).to.contain('if (Test-MissingCredential $_.Exception) {\n    exit 0\n  }\n\n  throw')
    })
  })

  describe('removeAuth', function () {
    it('should remove the token for the specified service and account', function () {
      execFileStub.returns('')
      handler.removeAuth('test@example.com', 'heroku-cli')
      const call = execFileStub.getCall(0)
      expect(scriptOf(call)).to.contain('$vault.Retrieve($env:HEROKU_CREDENTIAL_SERVICE, $env:HEROKU_CREDENTIAL_ACCOUNT)')
      expect(scriptOf(call)).to.contain('vault.Remove')
      expect(optionsOf(call).env).to.include({
        HEROKU_CREDENTIAL_ACCOUNT: 'test@example.com', HEROKU_CREDENTIAL_SERVICE: 'heroku-cli',
      })
    })

    it('should throw an error when removal fails, without the command line', function () {
      execFileStub.throws(execError(1))
      expect(() => handler.removeAuth('test@example.com', 'heroku-cli'))
        .to.throw(/^Failed to remove token from Windows Credential Manager: PowerShell exited with code 1$/)
    })

    it('should return when the credential does not exist', function () {
      execFileStub.throws(execError(44))
      expect(() => handler.removeAuth('missing@example.com', 'heroku-cli')).to.not.throw()
      expect(scriptOf(execFileStub.getCall(0))).to.contain('if (Test-MissingCredential $_.Exception) {\n    exit 44')
    })
  })

  describe('saveAuth', function () {
    it('should replace any saved token for the specified service and account', function () {
      execFileStub.returns('')
      const authMock = {
        account: 'test@example.com',
        service: 'heroku-cli',
        token: 'mytoken',
      }
      handler.saveAuth(authMock)
      expect(scriptOf(execFileStub.getCall(0))).to.contain('vault.Remove')
      const addCredential = '[Windows.Security.Credentials.PasswordCredential]::new($env:HEROKU_CREDENTIAL_SERVICE, $env:HEROKU_CREDENTIAL_ACCOUNT, $token)'
      expect(scriptOf(execFileStub.getCall(1))).to.contain(addCredential)
      expect(scriptOf(execFileStub.getCall(1))).to.contain('vault.Add')
    })

    it('should throw an error when add command fails', function () {
      execFileStub.onFirstCall().returns('')
      execFileStub.onSecondCall().throws(execError(1))

      const authMock = {
        account: 'test@example.com',
        service: 'heroku-cli',
        token: 'mytoken',
      }

      expect(() => handler.saveAuth(authMock))
        .to.throw(/^Failed to store token in Windows Credential Manager: PowerShell exited with code 1$/)
    })

    it('should stop when the old credential cannot be removed', function () {
      execFileStub.onFirstCall().throws(execError(1))

      expect(() => handler.saveAuth({account: 'test@example.com', service: 'heroku-cli', token: 'mytoken'}))
        .to.throw(/^Failed to store token in Windows Credential Manager: PowerShell exited with code 1$/)
      expect(execFileStub.calledOnce).to.be.true
    })

    it('should continue to add credential when remove fails because item does not exist', function () {
      execFileStub.onFirstCall().throws(execError(44))
      execFileStub.onSecondCall().returns('')
      const authMock = {
        account: 'test@example.com',
        service: 'heroku-cli',
        token: 'mytoken',
      }
      handler.saveAuth(authMock)
      expect(execFileStub.calledTwice).to.be.true
      expect(scriptOf(execFileStub.getCall(1))).to.contain('vault.Add')
    })
  })
})
