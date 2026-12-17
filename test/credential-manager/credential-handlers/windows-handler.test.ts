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
      expect(() => handler.getAuth('a\0b@example.com', 'heroku-cli'))
        .to.throw('Failed to retrieve credential: Credential values must not contain NUL characters')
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
    // An exec error for a failed lookup whose message and stderr echo the account,
    // the service and another secret.
    function lookupError(status: number, stderr: string): Error {
      return Object.assign(new Error(`Command failed: Retrieve("${SERVICE}", "${ACCOUNT}")`), {
        status,
        stderr: Buffer.from(stderr),
      })
    }

    const ACCOUNT = 'opaque-account-7f3a@example.com'
    const SERVICE = 'opaque-service-9c2b'
    const SECRET = ['untrusted', 'secret', '5d11'].join('-')

    function getAuthMessage(account = ACCOUNT, service = SERVICE): string {
      try {
        handler.getAuth(account, service)
      } catch (error) {
        expect(error).to.be.instanceOf(Error)
        return (error as Error).message
      }

      return expect.fail('getAuth should have thrown')
    }

    function expectNoCommandText(message: string): void {
      for (const value of [ACCOUNT, SERVICE, SECRET, 'Retrieve(', 'Command failed']) {
        expect(message.toLowerCase()).to.not.include(value.toLowerCase())
      }
    }

    for (const [phrase, stderr] of [
      ['Access denied', `Credential lookup failed for ${ACCOUNT} on ${SERVICE}: token=${SECRET}; Access denied`],
      ['Access denied', `ACCESS DENIED for ${ACCOUNT.toUpperCase()} on ${SERVICE.toUpperCase()}`],
      ['Permission denied', `Permission denied reading ${SERVICE} for ${ACCOUNT}`],
    ]) {
      it(`keeps only "${phrase}" from ${JSON.stringify(stderr)}`, function () {
        execFileStub.throws(lookupError(1, stderr))

        const message = getAuthMessage()
        expect(message).to.equal(`Failed to retrieve credential: ${phrase}`)
        expectNoCommandText(message)
      })
    }

    it('reports a denial in the error message itself', function () {
      execFileStub.throws(new Error('Access denied'))

      expect(getAuthMessage()).to.equal('Failed to retrieve credential: Access denied')
    })

    it('reports an access denial when the output also has a permission denial', function () {
      execFileStub.throws(lookupError(1, 'Permission denied reading the vault; Access denied'))

      expect(getAuthMessage()).to.equal('Failed to retrieve credential: Access denied')
    })

    it('does not take a denial phrase from inside a longer word', function () {
      execFileStub.throws(lookupError(1, `NoAccess denied for ${ACCOUNT}; SubPermission deniedX`))

      const message = getAuthMessage()
      expect(message).to.equal('Failed to retrieve credential: PowerShell exited with code 1')
      expectNoCommandText(message)
    })

    it('reports any other failure by its exit code, without the command output', function () {
      execFileStub.throws(lookupError(1, `Unrelated failure for ${ACCOUNT}: element not found; token=${SECRET}`))

      const message = getAuthMessage()
      expect(message).to.equal('Failed to retrieve credential: PowerShell exited with code 1')
      expectNoCommandText(message)
    })

    it('reports a timeout without the command output', function () {
      execFileStub.throws(Object.assign(lookupError(1, `still waiting on ${ACCOUNT}`), {code: 'ETIMEDOUT', status: null}))

      const message = getAuthMessage()
      expect(message).to.equal('Failed to retrieve credential: PowerShell did not finish within 30 seconds')
      expectNoCommandText(message)
    })

    it('reports the same text whatever the account and service are', function () {
      execFileStub.throws(lookupError(1, 'Access denied'))

      for (const [account, service] of [['e', 'heroku-cli'], ['o', 't'], ['', ''], ['[SCRUBBED]', 'credential']]) {
        expect(getAuthMessage(account, service)).to.equal('Failed to retrieve credential: Access denied')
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
