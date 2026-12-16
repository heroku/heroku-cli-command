import {expect} from 'chai'
import childProcess from 'node:child_process'
import sinon from 'sinon'

import {MacOSHandler} from '../../../src/credential-manager-core/credential-handlers/macos-handler.js'

function hex(value: string): string {
  return `0x${Buffer.from(value).toString('hex').toUpperCase()}`
}

function execError(status: number): Error {
  const error = new Error('Command failed: security find-generic-password -a test@example.com -s heroku-cli') as Error & {status: number}
  error.status = status
  return error
}

describe('MacOSHandler', function () {
  let execSyncStub: sinon.SinonStub
  let handler: MacOSHandler

  beforeEach(function () {
    execSyncStub = sinon.stub(childProcess, 'execFileSync')
    handler = new MacOSHandler()
  })

  afterEach(function () {
    execSyncStub.restore()
  })

  describe('getAuth', function () {
    it('should call execSync with the correct arguments to retrieve the token', function () {
      execSyncStub.returns('my-secret-token')
      const token = handler.getAuth('test@example.com', 'heroku-cli')
      expect(execSyncStub.args[0][0]).to.equal('security')
      expect(execSyncStub.args[0][1]).to.deep.equal(['find-generic-password', '-a', 'test@example.com', '-s', 'heroku-cli', '-w'])
      expect(token).to.equal('my-secret-token')
    })

    it('should throw an error when token is empty', function () {
      execSyncStub.returns(' \n ')
      expect(() => handler.getAuth('test@example.com', 'heroku-cli')).to.throw('Failed to retrieve token from macOS Keychain: Token not found')
    })

    it('should throw when the credential does not exist (exit 44)', function () {
      const err = new Error('Command failed') as Error & {status?: number}
      err.status = 44
      execSyncStub.throws(err)

      expect(() => handler.getAuth('missing@example.com', 'heroku-cli')).to.throw('No credentials found')
    })

    it('should throw an error when retrieval fails', function () {
      execSyncStub.throws(new Error('Permission denied'))
      expect(() => handler.getAuth('test@example.com', 'heroku-cli')).to.throw('Failed to retrieve token from macOS Keychain: Permission denied')
    })

    it('reports the exit code, not the command line, which includes the account', function () {
      execSyncStub.throws(execError(51))

      expect(() => handler.getAuth('test@example.com', 'heroku-cli'))
        .to.throw(/^Failed to retrieve token from macOS Keychain: security exited with code 51$/)
    })
  })

  describe('getAuthIfAvailable', function () {
    it('should return the token when the credential exists', function () {
      execSyncStub.returns('my-secret-token')

      expect(handler.getAuthIfAvailable('test@example.com', 'heroku-cli')).to.equal('my-secret-token')
    })

    it('should return undefined when the token does not exist (exit 44)', function () {
      const err = new Error('Command failed') as Error & {status?: number}
      err.status = 44
      execSyncStub.throws(err)

      expect(handler.getAuthIfAvailable('missing@example.com', 'heroku-cli')).to.be.undefined
    })
  })

  describe('listAccounts', function () {
    it('should call execSync with the correct arguments to list accounts', function () {
      execSyncStub.returns('')
      handler.listAccounts('heroku-cli')

      expect(execSyncStub.args[0][0]).to.equal('security')
      expect(execSyncStub.args[0][1]).to.deep.equal(['dump-keychain'])
    })

    it('should return an array of accounts when multiple credentials are found', function () {
      const mockOutput = `
keychain: "/Users/test/Library/Keychains/login.keychain-db"
version: 512
class: "genp"
attributes:
    0x00000007 <blob>="heroku-cli"
    "acct"<blob>="user1@example.com"
    "svce"<blob>="heroku-cli"
keychain: "/Users/test/Library/Keychains/login.keychain-db"
version: 512
class: "genp"
attributes:
    0x00000007 <blob>="heroku-cli"
    "acct"<blob>="user2@example.com"
    "svce"<blob>="heroku-cli"
`
      execSyncStub.returns(mockOutput)
      const accounts = handler.listAccounts('heroku-cli')

      expect(accounts).to.deep.equal(['user1@example.com', 'user2@example.com'])
    })

    it('should filter by service name when multiple services exist', function () {
      const mockOutput = `
keychain: "/Users/test/Library/Keychains/login.keychain-db"
version: 512
class: "genp"
attributes:
    "acct"<blob>="test@example.com"
    "svce"<blob>="heroku-cli"
keychain: "/Users/test/Library/Keychains/login.keychain-db"
version: 512
class: "genp"
attributes:
    "acct"<blob>="wrong@example.com"
    "svce"<blob>="other-service"
`
      execSyncStub.returns(mockOutput)
      const accounts = handler.listAccounts('heroku-cli')

      expect(accounts).to.deep.equal(['test@example.com'])
    })

    it('should only process generic password entries', function () {
      const mockOutput = `
keychain: "/Users/test/Library/Keychains/login.keychain-db"
version: 512
class: "cer"
attributes:
    "acct"<blob>="test1@example.com"
    "svce"<blob>=""
keychain: "/Users/test/Library/Keychains/login.keychain-db"
version: 512
class: "genp"
attributes:
    "acct"<blob>="test2@example.com"
    "svce"<blob>="heroku-cli"
`
      execSyncStub.returns(mockOutput)
      const accounts = handler.listAccounts('heroku-cli')

      expect(accounts).to.deep.equal(['test2@example.com'])
    })

    it('should return a single account when only one credential is found', function () {
      const mockOutput = `
keychain: "/Users/test/Library/Keychains/login.keychain-db"
version: 512
class: "genp"
attributes:
    0x00000007 <blob>="heroku-cli"
    "acct"<blob>="test@example.com"
    "svce"<blob>="heroku-cli"
`
      execSyncStub.returns(mockOutput)
      const accounts = handler.listAccounts('heroku-cli')

      expect(accounts).to.deep.equal(['test@example.com'])
    })

    it('reads account and service names that the keychain prints as hex', function () {
      // As dump-keychain prints them: a quote alone stays plain, a backslash or non-ASCII
      // byte switches to hex and an escaped string, and only non-ASCII bytes is hex alone.
      const account = String.raw`jos\"é@example.com`
      const service = 'heroku "cli"'
      execSyncStub.returns(`
keychain: "/Users/test/Library/Keychains/login.keychain-db"
version: 512
class: "genp"
attributes:
    "acct"<blob>=${hex(account)}  "jos\\134"\\303\\251@example.com"
    "svce"<blob>="heroku "cli""
keychain: "/Users/test/Library/Keychains/login.keychain-db"
version: 512
class: "genp"
attributes:
    "acct"<blob>=${hex('é')}${' '}
    "svce"<blob>="heroku "cli""
keychain: "/Users/test/Library/Keychains/login.keychain-db"
version: 512
class: "genp"
attributes:
    "acct"<blob>="other@example.com"
    "svce"<blob>="heroku"
keychain: "/Users/test/Library/Keychains/login.keychain-db"
version: 512
class: "genp"
attributes:
    "acct"<blob>="plain@example.com"
    "svce"<blob>=${hex('ü')}${' '}
    "type"<uint32>=<NULL>
`)

      expect(handler.listAccounts(service)).to.deep.equal([account, 'é'])
      expect(handler.listAccounts('heroku')).to.deep.equal(['other@example.com'])
      expect(handler.listAccounts('ü')).to.deep.equal(['plain@example.com'])
    })

    it('should return an empty array when no credentials are found', function () {
      execSyncStub.returns('')
      const accounts = handler.listAccounts('heroku-cli')

      expect(accounts).to.deep.equal([])
    })

    it('should throw an error when the search command fails', function () {
      execSyncStub.throws(new Error('Permission denied'))
      expect(() => handler.listAccounts('heroku-cli')).to.throw('Failed to list accounts in macOS Keychain: Permission denied')
    })
  })

  describe('removeAuth', function () {
    it('should call execSync with the correct arguments to remove the token', function () {
      execSyncStub.returns('')
      handler.removeAuth('test@example.com', 'heroku-cli')
      expect(execSyncStub.args[0][0]).to.equal('security')
      expect(execSyncStub.args[0][1]).to.deep.equal(['delete-generic-password', '-a', 'test@example.com', '-s', 'heroku-cli'])
    })

    it('should throw an error when removal fails', function () {
      execSyncStub.throws(new Error('Permission denied'))
      expect(() => handler.removeAuth('test@example.com', 'heroku-cli')).to.throw('Failed to remove token from macOS Keychain: Permission denied')
    })

    it('should return when the generic password does not exist (exit 44)', function () {
      const err = new Error('Command failed') as Error & {status?: number}
      err.status = 44
      execSyncStub.throws(err)
      expect(() => handler.removeAuth('missing@example.com', 'heroku-cli')).to.not.throw()
    })

    it('reports the exit code, not the command line, which includes the account', function () {
      execSyncStub.throws(execError(51))

      expect(() => handler.removeAuth('user@example.com', 'heroku-cli'))
        .to.throw(/^Failed to remove token from macOS Keychain: security exited with code 51$/)
    })
  })

  describe('saveAuth', function () {
    it('sends the add command to security -i on stdin, with the token as hex', function () {
      execSyncStub.returns('')
      const authMock = {
        account: 'test@example.com',
        service: 'heroku-cli',
        token: 'mytoken',
      }
      handler.saveAuth(authMock)

      const [file, args, options] = execSyncStub.args[0]
      expect(file).to.equal('security')
      expect(args).to.deep.equal(['-i'])
      expect(options.input).to.equal(`add-generic-password -U -a "test@example.com" -s "heroku-cli" -X ${Buffer.from('mytoken').toString('hex')}\n`)
      expect(options).to.not.have.property('shell')
    })

    it('keeps the token out of the command line', function () {
      execSyncStub.returns('')
      handler.saveAuth({account: 'test@example.com', service: 'heroku-cli', token: 'mytoken'})

      expect(JSON.stringify(execSyncStub.args[0][1])).to.not.include('mytoken')
      expect(execSyncStub.args[0][2].input).to.not.include('mytoken')
    })

    it('quotes the account and service for security -i', function () {
      execSyncStub.returns('')
      handler.saveAuth({account: String.raw`a "b" \c $(id)@example.com`, service: 'svc "x"', token: 'mytoken'})

      expect(execSyncStub.args[0][2].input).to.contain(String.raw`-a "a \"b\" \\c $(id)@example.com" -s "svc \"x\"" -X`)
    })

    for (const account of ['a\nb@example.com', 'a\rb@example.com', 'a\0b@example.com']) {
      it(`refuses an account containing ${JSON.stringify(account.replaceAll(/[^\n\r\0]/g, ''))}, which would end the security -i command`, function () {
        expect(() => handler.saveAuth({account, service: 'heroku-cli', token: 'mytoken'}))
          .to.throw('Failed to store token in macOS Keychain: Credential values must not contain line breaks or NUL characters')
        expect(execSyncStub.called).to.equal(false)
      })
    }

    it('refuses an empty token', function () {
      expect(() => handler.saveAuth({account: 'test@example.com', service: 'heroku-cli', token: ''}))
        .to.throw('Failed to store token in macOS Keychain: Token must not be empty')
      expect(execSyncStub.called).to.equal(false)
    })

    it('refuses values too long for one security -i line', function () {
      for (const auth of [
        {account: 'test@example.com', service: 'heroku-cli', token: 'x'.repeat(1970)},
        {account: 'é'.repeat(2000), service: 'heroku-cli', token: 'mytoken'},
      ]) {
        expect(() => handler.saveAuth(auth))
          .to.throw('Failed to store token in macOS Keychain: Account, service and token are too long to store')
      }

      expect(execSyncStub.called).to.equal(false)

      execSyncStub.returns('')
      handler.saveAuth({account: 'test@example.com', service: 'heroku-cli', token: 'x'.repeat(1900)})
      expect(execSyncStub.calledOnce).to.equal(true)
    })

    it('should throw an error when add command fails', function () {
      execSyncStub.throws(new Error('Permission denied'))

      const authMock = {
        account: 'test@example.com',
        service: 'heroku-cli',
        token: 'mytoken',
      }

      expect(() => handler.saveAuth(authMock)).to.throw('Failed to store token in macOS Keychain: Permission denied')
    })

    it('reports the exit code', function () {
      execSyncStub.throws(execError(45))

      expect(() => handler.saveAuth({account: 'test@example.com', service: 'heroku-cli', token: 'mytoken'}))
        .to.throw(/^Failed to store token in macOS Keychain: security exited with code 45$/)
    })
  })
})
