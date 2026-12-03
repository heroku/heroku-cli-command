import {readLoginState, writeLoginState} from '@heroku/heroku-credential-manager'
import {expect} from 'chai'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import * as sinon from 'sinon'

import {
  deleteLoginStateCoordinated,
  deleteLoginStateIf,
  getLoginStateRevision,
  withLoginStateCoordination,
  writeLoginStateCoordinated,
} from '../src/login-state-coordinator.js'
import {defaultAt} from './helpers/login-state.js'

function deferred<T = void>() {
  return Promise.withResolvers<T>()
}

describe('login-state coordinator', () => {
  let otherDir: string
  let tmpDir: string

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'heroku-login-state-coordinator-'))
    otherDir = fs.mkdtempSync(path.join(os.tmpdir(), 'heroku-login-state-coordinator-other-'))
  })

  afterEach(() => {
    fs.rmSync(tmpDir, {force: true, recursive: true})
    fs.rmSync(otherDir, {force: true, recursive: true})
  })

  it('serializes one normalized location in invocation order while another dataDir proceeds', async () => {
    const lockHeld = deferred()
    const releaseLock = deferred()
    const first = withLoginStateCoordination(defaultAt(path.join(tmpDir, '.')), async () => {
      lockHeld.resolve()
      await releaseLock.promise
    })
    await lockHeld.promise

    const write = writeLoginStateCoordinated(defaultAt(tmpDir), 'queued@example.com')
    const remove = deleteLoginStateCoordinated(defaultAt(path.resolve(tmpDir)))
    await writeLoginStateCoordinated(defaultAt(otherDir), 'parallel@example.com')

    expect(await readLoginState(defaultAt(tmpDir))).to.be.undefined
    expect(await readLoginState(defaultAt(otherDir))).to.deep.equal({account: 'parallel@example.com'})

    releaseLock.resolve()
    await Promise.all([first, write, remove])
    expect(await readLoginState(defaultAt(tmpDir))).to.be.undefined
  })

  it('queues each credential service on one dataDir separately', async () => {
    const staging = {dataDir: tmpDir, service: 'heroku-cli@api.staging.heroku.com'}
    const lockHeld = deferred()
    const releaseLock = deferred()
    const first = withLoginStateCoordination(defaultAt(tmpDir), async () => {
      lockHeld.resolve()
      await releaseLock.promise
    })
    await lockHeld.promise

    const queued = writeLoginStateCoordinated(defaultAt(tmpDir), 'production@example.com')
    await writeLoginStateCoordinated(staging, 'staging@example.com')

    expect(await readLoginState(staging)).to.deep.equal({account: 'staging@example.com'})
    expect(await readLoginState(defaultAt(tmpDir))).to.be.undefined

    releaseLock.resolve()
    await Promise.all([first, queued])
    expect(await readLoginState(defaultAt(tmpDir))).to.deep.equal({account: 'production@example.com'})
  })

  it('tracks revisions per credential service and deletes only the requested state', async () => {
    const staging = {dataDir: tmpDir, service: 'heroku-cli@api.staging.heroku.com'}
    await writeLoginStateCoordinated(defaultAt(tmpDir), 'production@example.com')
    const productionRevision = await getLoginStateRevision(defaultAt(tmpDir))
    const stagingRevision = await getLoginStateRevision(staging)
    expect(stagingRevision.path).to.not.equal(productionRevision.path)

    await writeLoginStateCoordinated(staging, 'staging@example.com')
    // A staging write leaves production's revision alone, so production cleanup can still proceed.
    expect(await getLoginStateRevision(defaultAt(tmpDir))).to.deep.equal(productionRevision)
    // A revision for one service never matches another service's state.
    expect(await deleteLoginStateIf(staging, productionRevision, () => true)).to.equal(false)

    expect(await deleteLoginStateIf(staging, await getLoginStateRevision(staging), () => true)).to.equal(true)
    expect(await readLoginState(staging)).to.be.undefined
    expect(await readLoginState(defaultAt(tmpDir))).to.deep.equal({account: 'production@example.com'})
  })

  it('skips conditional deletion for an account mismatch, changed revision, or newer APIClient generation', async () => {
    await writeLoginStateCoordinated(defaultAt(tmpDir), 'current@example.com')
    let generation = 1
    const accountMismatchRevision = await getLoginStateRevision(defaultAt(tmpDir))

    const accountMismatch = await deleteLoginStateIf(
      defaultAt(tmpDir),
      accountMismatchRevision,
      state => state?.account === 'stale@example.com' && generation === 1,
    )
    expect(accountMismatch).to.equal(false)

    const changedRevision = await getLoginStateRevision(defaultAt(tmpDir))
    await writeLoginStateCoordinated(defaultAt(tmpDir), 'newer@example.com')
    expect(await deleteLoginStateIf(defaultAt(tmpDir), changedRevision, () => true)).to.equal(false)

    const expectedGeneration = generation
    generation++
    const newerGenerationRevision = await getLoginStateRevision(defaultAt(tmpDir))
    const newerGeneration = await deleteLoginStateIf(
      defaultAt(tmpDir),
      newerGenerationRevision,
      state => state?.account === 'newer@example.com' && generation === expectedGeneration,
    )
    expect(newerGeneration).to.equal(false)
    expect(await readLoginState(defaultAt(tmpDir))).to.deep.equal({account: 'newer@example.com'})
  })

  it('awaits an async predicate before deciding to delete', async () => {
    const location = defaultAt(tmpDir)
    await writeLoginStateCoordinated(location, 'current@example.com')

    expect(await deleteLoginStateIf(location, await getLoginStateRevision(location), async () => false)).to.equal(false)
    expect(await readLoginState(location)).to.deep.equal({account: 'current@example.com'})

    expect(await deleteLoginStateIf(location, await getLoginStateRevision(location), async () => true)).to.equal(true)
    expect(await readLoginState(location)).to.be.undefined
  })

  it('keeps login state that another process changes while the predicate runs', async () => {
    await writeLoginStateCoordinated(defaultAt(tmpDir), 'stale@example.com')

    const deleted = await deleteLoginStateIf(defaultAt(tmpDir), await getLoginStateRevision(defaultAt(tmpDir)), async () => {
      // An uncoordinated write stands in for another process.
      await writeLoginState(defaultAt(tmpDir), 'other@example.com')
      return true
    })

    expect(deleted).to.equal(false)
    expect(await readLoginState(defaultAt(tmpDir))).to.deep.equal({account: 'other@example.com'})
  })

  it('continues the FIFO after an operation rejects', async () => {
    const failure = new Error('coordinated operation failed')
    const rejected = withLoginStateCoordination(defaultAt(tmpDir), async () => {
      throw failure
    })
    const write = writeLoginStateCoordinated(defaultAt(tmpDir), 'recovered@example.com')

    expect(await rejected.catch((error: unknown) => error)).to.equal(failure)
    await write
    expect(await readLoginState(defaultAt(tmpDir))).to.deep.equal({account: 'recovered@example.com'})
  })

  it('increments the shared normalized-key revision only after successful package mutations', async () => {
    const initialRevision = (await getLoginStateRevision(defaultAt(path.join(tmpDir, '.')))).revision
    await writeLoginStateCoordinated(defaultAt(tmpDir), 'revision@example.com')
    const writtenRevision = (await getLoginStateRevision(defaultAt(path.resolve(tmpDir)))).revision
    expect(writtenRevision).to.equal(initialRevision + 1)

    const writeFailure = new Error('write failed')
    const write = sinon.stub(fs.promises, 'mkdir').rejects(writeFailure)
    try {
      expect(await writeLoginStateCoordinated(defaultAt(tmpDir), 'failed@example.com').catch((error: unknown) => error)).to.equal(writeFailure)
      expect((await getLoginStateRevision(defaultAt(tmpDir))).revision).to.equal(writtenRevision)
    } finally {
      write.restore()
    }

    const deleteFailure = new Error('delete failed')
    const unlink = sinon.stub(fs.promises, 'unlink').rejects(deleteFailure)
    try {
      await deleteLoginStateCoordinated(defaultAt(tmpDir))
      expect((await getLoginStateRevision(defaultAt(tmpDir))).revision).to.equal(writtenRevision)
      expect(await readLoginState(defaultAt(tmpDir))).to.deep.equal({account: 'revision@example.com'})
    } finally {
      unlink.restore()
    }

    await deleteLoginStateCoordinated(defaultAt(tmpDir))
    expect((await getLoginStateRevision(defaultAt(tmpDir))).revision).to.equal(writtenRevision + 1)
  })

  it('retains revisions after idle queue cleanup for the process-lifetime normalized key', async () => {
    await writeLoginStateCoordinated(defaultAt(tmpDir), 'before@example.com')
    const beforeRemoval = await getLoginStateRevision(defaultAt(tmpDir))
    fs.rmSync(tmpDir, {force: true, recursive: true})

    const unnormalized = defaultAt(path.join(tmpDir, '.'))
    expect(await getLoginStateRevision(unnormalized)).to.deep.equal(beforeRemoval)

    await writeLoginStateCoordinated(defaultAt(tmpDir), 'after@example.com')
    expect((await getLoginStateRevision(defaultAt(tmpDir))).revision).to.equal(beforeRemoval.revision + 1)
  })

  it('does not increment revision when package deletion finds no login state to mutate', async () => {
    const beforeDelete = await getLoginStateRevision(defaultAt(tmpDir))

    await deleteLoginStateCoordinated(defaultAt(tmpDir))

    expect(await getLoginStateRevision(defaultAt(tmpDir))).to.deep.equal(beforeDelete)
  })

  it('uses the original normalized configured dataDir for package I/O', async () => {
    const configuredDataDir = path.join(tmpDir, 'nested', '..')
    await writeLoginStateCoordinated(defaultAt(configuredDataDir), 'normalized@example.com')

    const normalized = defaultAt(path.resolve(configuredDataDir))
    expect(await readLoginState(normalized)).to.deep.equal({account: 'normalized@example.com'})
  })

  it('retains the package direct-symlink write protection', async function () {
    if (process.platform === 'win32') this.skip()
    const alias = `${tmpDir}-alias`
    fs.symlinkSync(tmpDir, alias, 'dir')
    const revision = await getLoginStateRevision(defaultAt(alias))

    try {
      const error = await writeLoginStateCoordinated(defaultAt(alias), 'blocked@example.com').catch((error: unknown) => error) as NodeJS.ErrnoException
      expect(error.code).to.equal('ENOTDIR')
      expect(await getLoginStateRevision(defaultAt(alias))).to.deep.equal(revision)
      expect(await readLoginState(defaultAt(tmpDir))).to.be.undefined
    } finally {
      fs.rmSync(alias, {force: true})
    }
  })
})
