import type {NodeOptions} from '@sentry/node'

import {expect, use} from 'chai'
import chaiAsPromised from 'chai-as-promised'
import {restore, stub} from 'sinon'

import {
  credentialSentrySdk,
  reportCredentialStoreError,
  shouldReportCredentialErrorsToSentry,
} from '../../../src/credential-manager-core/lib/cli-command-telemetry.js'
import {CredentialStore} from '../../../src/credential-manager-core/lib/credential-storage-selector.js'

use(chaiAsPromised)

/** Reports one error and returns the `beforeSend` passed to Sentry. */
async function beforeSend(): Promise<NonNullable<NodeOptions['beforeSend']>> {
  delete process.env.CI
  process.env.NODE_ENV = 'development'
  delete process.env.IS_HEROKU_TEST_ENV
  delete process.env.DISABLE_TELEMETRY
  delete process.env.DO_NOT_TRACK

  stub(credentialSentrySdk, 'getClient').returns()
  const initStub = stub(credentialSentrySdk, 'init')
  stub(credentialSentrySdk, 'captureException')
  stub(credentialSentrySdk, 'flush').resolves(true)

  await reportCredentialStoreError(new Error('x'), {
    credentialStore: CredentialStore.MacOSKeychain,
    operation: 'getAuth',
  })

  const send = initStub.firstCall.args[0]?.beforeSend
  expect(send).to.be.a('function')
  return send!
}

describe('cli-command-telemetry', function () {
  afterEach(function () {
    restore()
    delete process.env.CI
    process.env.NODE_ENV = 'test'
    delete process.env.IS_HEROKU_TEST_ENV
    delete process.env.DISABLE_TELEMETRY
    delete process.env.DO_NOT_TRACK
  })

  describe('shouldReportCredentialErrorsToSentry', function () {
    it('returns false when CI is true', function () {
      process.env.CI = 'true'
      process.env.NODE_ENV = 'development'
      expect(shouldReportCredentialErrorsToSentry()).to.equal(false)
    })

    it('returns false when NODE_ENV is test', function () {
      process.env.NODE_ENV = 'test'
      expect(shouldReportCredentialErrorsToSentry()).to.equal(false)
    })

    it('returns false when IS_HEROKU_TEST_ENV is true', function () {
      process.env.IS_HEROKU_TEST_ENV = 'true'
      process.env.NODE_ENV = 'development'
      expect(shouldReportCredentialErrorsToSentry()).to.equal(false)
    })

    it('returns false when DISABLE_TELEMETRY is true', function () {
      process.env.DISABLE_TELEMETRY = 'true'
      process.env.NODE_ENV = 'development'
      expect(shouldReportCredentialErrorsToSentry()).to.equal(false)
    })

    for (const name of ['DISABLE_TELEMETRY', 'DO_NOT_TRACK']) {
      for (const value of ['1', 'true', 'TRUE', 'yes', ' Yes ']) {
        it(`returns false when ${name} is ${JSON.stringify(value)}`, function () {
          process.env[name] = value
          process.env.NODE_ENV = 'development'
          expect(shouldReportCredentialErrorsToSentry()).to.equal(false)
        })
      }

      for (const value of ['', '0', 'false', 'no']) {
        it(`returns true when ${name} is ${JSON.stringify(value)}`, function () {
          delete process.env.CI
          delete process.env.IS_HEROKU_TEST_ENV
          delete process.env.DISABLE_TELEMETRY
          delete process.env.DO_NOT_TRACK
          process.env[name] = value
          process.env.NODE_ENV = 'development'
          expect(shouldReportCredentialErrorsToSentry()).to.equal(true)
        })
      }
    }

    it('returns true when reporting is allowed', function () {
      delete process.env.CI
      process.env.NODE_ENV = 'development'
      delete process.env.IS_HEROKU_TEST_ENV
      delete process.env.DISABLE_TELEMETRY
      expect(shouldReportCredentialErrorsToSentry()).to.equal(true)
    })
  })

  describe('reportCredentialStoreError', function () {
    it('does not capture when CI is set', async function () {
      process.env.CI = 'true'
      process.env.NODE_ENV = 'development'
      const captureStub = stub(credentialSentrySdk, 'captureException')
      const err = new Error('keychain failed')
      await reportCredentialStoreError(err, {
        credentialStore: CredentialStore.MacOSKeychain,
        operation: 'saveAuth',
      })
      expect(captureStub.called).to.equal(false)
    })

    it('does not capture when NODE_ENV is test', async function () {
      process.env.NODE_ENV = 'test'
      const captureStub = stub(credentialSentrySdk, 'captureException')
      await reportCredentialStoreError(new Error('x'), {
        credentialStore: CredentialStore.MacOSKeychain,
        operation: 'getAuth',
      })
      expect(captureStub.called).to.equal(false)
    })

    it('captures with expected tags when reporting is enabled', async function () {
      delete process.env.CI
      process.env.NODE_ENV = 'development'
      delete process.env.IS_HEROKU_TEST_ENV
      delete process.env.DISABLE_TELEMETRY

      const closeStub = stub().resolves()
      stub(credentialSentrySdk, 'getClient').returns({close: closeStub} as unknown as NonNullable<ReturnType<typeof credentialSentrySdk.getClient>>)
      stub(credentialSentrySdk, 'init')
      const captureStub = stub(credentialSentrySdk, 'captureException')
      stub(credentialSentrySdk, 'flush').resolves(true)

      const err = new Error('Failed to retrieve token from macOS Keychain: scrubbed')
      await reportCredentialStoreError(err, {
        credentialStore: CredentialStore.MacOSKeychain,
        operation: 'getAuth',
      })

      expect(captureStub.calledOnce).to.equal(true)
      expect(captureStub.firstCall.args[0]).to.equal(err)
      expect(captureStub.firstCall.args[1]).to.deep.include({
        tags: {
          component: 'heroku-cli-command',
          credential_operation: 'getAuth',
          credential_store: CredentialStore.MacOSKeychain,
        },
      })
    })

    it('does not send the hostname', async function () {
      delete process.env.CI
      process.env.NODE_ENV = 'development'
      delete process.env.IS_HEROKU_TEST_ENV
      delete process.env.DISABLE_TELEMETRY
      delete process.env.DO_NOT_TRACK

      stub(credentialSentrySdk, 'getClient').returns()
      const initStub = stub(credentialSentrySdk, 'init')
      stub(credentialSentrySdk, 'captureException')
      stub(credentialSentrySdk, 'flush').resolves(true)

      await reportCredentialStoreError(new Error('x'), {
        credentialStore: CredentialStore.WindowsCredentialManager,
        operation: 'getAuth',
      })

      expect(initStub.calledOnce).to.equal(true)
      expect(initStub.firstCall.args[0]).to.include({includeServerName: false})
    })

    it('does not install the Sentry default integrations in the host process', async function () {
      delete process.env.CI
      process.env.NODE_ENV = 'development'
      delete process.env.IS_HEROKU_TEST_ENV
      delete process.env.DISABLE_TELEMETRY
      delete process.env.DO_NOT_TRACK

      stub(credentialSentrySdk, 'getClient').returns()
      const initStub = stub(credentialSentrySdk, 'init')
      stub(credentialSentrySdk, 'captureException')
      stub(credentialSentrySdk, 'flush').resolves(true)

      await reportCredentialStoreError(new Error('x'), {
        credentialStore: CredentialStore.WindowsCredentialManager,
        operation: 'getAuth',
      })

      expect(initStub.firstCall.args[0]).to.include({defaultIntegrations: false})
    })

    describe('scrubbing', function () {
      it('removes credentials and personal data from error text', async function () {
        const token = ['HRKU', 'AAbbCC11-dd22_EE33ffGG44hh55II66jj77KK88'].join('-')
        const scrub = await beforeSend()

        const event = await scrub({
          exception: {
            values: [{
              type: 'Error',
              value: `Failed: postgres://u:p4ss@db.example.com/d (Authorization: Bearer ${token}), contact x@y.com`,
            }],
          },
          type: undefined,
        }, {}) as {exception: {values: Array<{value: string}>}}

        expect(event.exception.values[0].value).to.equal('Failed: postgres://[SCRUBBED]@db.example.com/d (Authorization: Bearer [SCRUBBED]), contact [SCRUBBED]')
      })

      it('removes the user name from home directory paths in error text and stack frames', async function () {
        const scrub = await beforeSend()

        const event = await scrub({
          exception: {
            values: [{
              stacktrace: {
                frames: [
                  {abs_path: '/Users/jdoe/proj/node_modules/x/index.js', filename: '/Users/jdoe/proj/node_modules/x/index.js'},
                  {abs_path: '/home/jdoe/proj/index.js'},
                  {abs_path: String.raw`C:\Users\Jane Doe\AppData\Roaming\npm\node_modules\x\index.js`},
                ],
              },
              type: 'Error',
              value: "ENOENT: no such file or directory, open '/Users/jdoe/.netrc'",
            }],
          },
          type: undefined,
        }, {}) as {exception: {values: Array<{stacktrace: {frames: Array<Record<string, string>>}; value: string}>}}

        const [value] = event.exception.values
        expect(value.value).to.equal("ENOENT: no such file or directory, open '/Users/[SCRUBBED]/.netrc'")
        expect(value.stacktrace.frames).to.deep.equal([
          {abs_path: '/Users/[SCRUBBED]/proj/node_modules/x/index.js', filename: '/Users/[SCRUBBED]/proj/node_modules/x/index.js'},
          {abs_path: '/home/[SCRUBBED]/proj/index.js'},
          {abs_path: String.raw`C:\Users\[SCRUBBED]\AppData\Roaming\npm\node_modules\x\index.js`},
        ])
      })

      it('leaves ordinary error text, the error type and tags alone', async function () {
        const scrub = await beforeSend()
        const message = 'Failed to retrieve token from macOS Keychain: security exited with code 44'

        const event = await scrub({
          exception: {values: [{type: 'Error', value: message}]},
          message,
          tags: {credential_operation: 'getAuth', credential_store: 'macos'},
          type: undefined,
        }, {}) as {exception: {values: Array<{type: string; value: string}>}; message: string; tags: Record<string, string>}

        expect(event.message).to.equal(message)
        expect(event.exception.values[0]).to.deep.equal({type: 'Error', value: message})
        expect(event.tags).to.deep.equal({credential_operation: 'getAuth', credential_store: 'macos'})
      })
    })

    it('calls close on Sentry client after flush', async function () {
      delete process.env.CI
      process.env.NODE_ENV = 'development'
      delete process.env.IS_HEROKU_TEST_ENV
      delete process.env.DISABLE_TELEMETRY

      const closeStub = stub().resolves()
      stub(credentialSentrySdk, 'getClient').returns({close: closeStub} as unknown as NonNullable<ReturnType<typeof credentialSentrySdk.getClient>>)
      stub(credentialSentrySdk, 'init')
      stub(credentialSentrySdk, 'captureException')
      stub(credentialSentrySdk, 'flush').resolves(true)

      const err = new Error('Test error')
      await reportCredentialStoreError(err, {
        credentialStore: CredentialStore.MacOSKeychain,
        operation: 'saveAuth',
      })

      expect(closeStub.calledOnce).to.equal(true)
    })

    it('can report multiple errors in sequence', async function () {
      delete process.env.CI
      process.env.NODE_ENV = 'development'
      delete process.env.IS_HEROKU_TEST_ENV
      delete process.env.DISABLE_TELEMETRY

      const closeStub = stub().resolves()
      stub(credentialSentrySdk, 'getClient').returns({close: closeStub} as unknown as NonNullable<ReturnType<typeof credentialSentrySdk.getClient>>)
      stub(credentialSentrySdk, 'init')
      const captureStub = stub(credentialSentrySdk, 'captureException')
      stub(credentialSentrySdk, 'flush').resolves(true)

      const err1 = new Error('First error')
      await reportCredentialStoreError(err1, {
        credentialStore: CredentialStore.MacOSKeychain,
        operation: 'getAuth',
      })

      const err2 = new Error('Second error')
      await reportCredentialStoreError(err2, {
        credentialStore: CredentialStore.MacOSKeychain,
        operation: 'saveAuth',
      })

      // Both errors should be captured
      expect(captureStub.calledTwice).to.equal(true)
      expect(captureStub.firstCall.args[0]).to.equal(err1)
      expect(captureStub.secondCall.args[0]).to.equal(err2)

      // Close should be called for each error
      expect(closeStub.calledTwice).to.equal(true)
    })
  })
})
