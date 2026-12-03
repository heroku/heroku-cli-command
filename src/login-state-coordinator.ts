import {
  DEFAULT_CREDENTIAL_SERVICE,
  deleteLoginState,
  type LoginState,
  type LoginStateLocation,
  loginStatePath,
  readLoginState,
  writeLoginState,
} from '@heroku/heroku-credential-manager'
import {access} from 'node:fs/promises'
import path from 'node:path'

type Queue = {
  pending: number;
  tail: Promise<void>;
}

export type LoginStateRevision = {
  path: string;
  revision: number;
}

const queues = new Map<string, Queue>()
// A CLI process uses few data directories and credential services. Keeping their monotonic
// revisions for the process lifetime prevents an idle queue from recycling a stale revision while
// keeping the map naturally bounded in normal CLI use.
const revisions = new Map<string, number>()

function normalizedLocation({dataDir, service}: LoginStateLocation): LoginStateLocation {
  return {dataDir: path.resolve(dataDir), service}
}

/** Whether the login state file exists, or `undefined` when that can't be determined (an error other than ENOENT). */
export async function loginStateExists(location: LoginStateLocation): Promise<boolean | undefined> {
  try {
    await access(loginStatePath(location))
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
  }
}

/**
 * The account to look up for `location`: its own login state, or, while a non-default credential service has no login
 * state file yet, the default service's (`login.json`). Every host used to read `login.json`, so this keeps a user whose
 * emails match across environments logged in until their next `heroku login` on that host writes its own file. Only the
 * account is borrowed: the credential is still looked up under `location.service`, and cleanup and logout only ever
 * touch `location`'s own file. An invalid file of its own doesn't fall back, so stale-state cleanup can still remove it.
 */
export async function readLoginStateOrDefault(location: LoginStateLocation): Promise<LoginState | undefined> {
  const state = await readLoginState(location)
  if (state || location.service === DEFAULT_CREDENTIAL_SERVICE) return state
  if ((await loginStateExists(location)) !== false) return undefined
  return readLoginState({...location, service: DEFAULT_CREDENTIAL_SERVICE})
}

async function deleteWithRevision(location: LoginStateLocation, key: string, revision: number): Promise<boolean> {
  const existed = await loginStateExists(location)
  await deleteLoginState(location)
  const stillExists = await loginStateExists(location)
  if (existed !== true || stillExists !== false) return false

  revisions.set(key, revision + 1)
  return true
}

async function coordinate<T>(
  location: LoginStateLocation,
  operation: (normalized: LoginStateLocation, key: string) => Promise<T>,
): Promise<T> {
  const normalized = normalizedLocation(location)
  // Each credential service has its own file, so the queue and revision follow the file.
  const key = loginStatePath(normalized)
  const queue = queues.get(key) ?? {pending: 0, tail: Promise.resolve()}
  queues.set(key, queue)
  queue.pending++

  const result = queue.tail.then(async () => operation(normalized, key), async () => operation(normalized, key))
  queue.tail = result.then(() => {}, () => {})
  return result.finally(() => {
    queue.pending--
    if (queue.pending === 0 && queues.get(key) === queue) queues.delete(key)
  })
}

// This coordinator guarantees FIFO ordering only among cooperating operations in this process that
// target the same login-state file, that is, the same normalized dataDir and credential service. It
// does not provide cross-process locking or defend against hostile filesystem mutation.
export async function withLoginStateCoordination<T>(
  location: LoginStateLocation,
  operation: () => Promise<T>,
): Promise<T> {
  return coordinate(location, operation)
}

export async function writeLoginStateCoordinated(location: LoginStateLocation, account: string): Promise<void> {
  return coordinate(location, async (normalized, key) => {
    await writeLoginState(normalized, account)
    revisions.set(key, (revisions.get(key) ?? 0) + 1)
  })
}

export async function deleteLoginStateCoordinated(location: LoginStateLocation): Promise<void> {
  return coordinate(location, async (normalized, key) => {
    await deleteWithRevision(normalized, key, revisions.get(key) ?? 0)
  })
}

export async function getLoginStateRevision(location: LoginStateLocation): Promise<LoginStateRevision> {
  return coordinate(location, async (_normalized, key) => ({
    path: key,
    revision: revisions.get(key) ?? 0,
  }))
}

/**
 * Deletes the login state if the revision still matches and `predicate` approves the current state.
 *
 * The predicate runs while the coordinator holds the queue for this login-state file, so it must not
 * call any function in this module for the same location: that call would wait on the predicate forever.
 */
export async function deleteLoginStateIf(
  location: LoginStateLocation,
  expectedRevision: LoginStateRevision,
  predicate: (state: LoginState | undefined) => boolean | Promise<boolean>,
): Promise<boolean> {
  return coordinate(location, async (normalized, key) => {
    const revision = revisions.get(key) ?? 0
    if (key !== expectedRevision.path || revision !== expectedRevision.revision) return false

    const state = await readLoginState(normalized)
    if (!(await predicate(state))) return false

    // The predicate may be slow, and another process can write the state while it runs. Read it
    // again so that a different account written in the meantime is not deleted.
    const current = await readLoginState(normalized)
    if (current?.account !== state?.account) return false

    return deleteWithRevision(normalized, key, revision)
  })
}
