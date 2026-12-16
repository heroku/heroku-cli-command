import childProcess from 'node:child_process'

import {KeychainAuthEntry} from '../lib/types.js'

const MISSING_ITEM_EXIT_CODE = 44

// `security -i` reads at most 4095 bytes per line and runs the rest as another command.
const MAX_SECURITY_INTERACTIVE_LINE_BYTES = 4000

/**
 * Runs `security` without a shell. The account and service are separate
 * arguments, so nothing in them is parsed as shell syntax.
 */
function runSecurity(args: string[], input?: string): string {
  return childProcess.execFileSync('security', args, {encoding: 'utf8', input, stdio: ['pipe', 'pipe', 'ignore']})
}

/**
 * Quotes a value for a command read by `security -i`, which accepts double
 * quotes with backslash escapes. A line break would end the command, so values
 * containing one are rejected.
 */
function quoteForSecurityInteractive(value: string): string {
  if (/[\0\n\r]/.test(value)) {
    throw new Error('Credential values must not contain line breaks or NUL characters')
  }

  return `"${value.replaceAll('\\', '\\\\').replaceAll('"', String.raw`\"`)}"`
}

type KeychainAttribute = 'acct' | 'svce'

function keychainAttributePattern(name: KeychainAttribute): RegExp {
  return new RegExp(String.raw`^[ \t]*"${name}"<blob>=(?:0x([\dA-Fa-f]+)(?:[ \t]+".*")?[ \t]*|"(.*)")$`, 'm')
}

const KEYCHAIN_ATTRIBUTE_PATTERNS: Record<KeychainAttribute, RegExp> = {
  acct: keychainAttributePattern('acct'),
  svce: keychainAttributePattern('svce'),
}

/**
 * Reads an attribute from one `security dump-keychain` entry. Printable ASCII
 * values are printed quoted (`"acct"<blob>="user@example.com"`). Values with a
 * backslash or a non-ASCII character are printed as hex, followed by an escaped
 * rendition unless every byte is non-ASCII
 * (`"acct"<blob>=0x6A6F73C3A9...  "jos\303\251..."`, `"acct"<blob>=0xC3A9 `).
 */
function readKeychainAttribute(entry: string, name: KeychainAttribute): string | undefined {
  const match = entry.match(KEYCHAIN_ATTRIBUTE_PATTERNS[name])
  if (!match) return undefined
  return match[1] === undefined ? match[2] : Buffer.from(match[1], 'hex').toString('utf8')
}

/**
 * Describes a failed `security` call by its exit code, signal or error code,
 * leaving out the command line, which includes the account.
 */
function describeFailure(error: unknown): string {
  const {code, message, signal, status} = error as NodeJS.ErrnoException & {signal?: null | string; status?: null | number}
  if (typeof status === 'number') {
    return `security exited with code ${status}`
  }

  if (signal) {
    return `security was stopped by ${signal}`
  }

  return code ? `security could not be started (${code})` : message
}

/**
 * Handles credential storage, removal, and retrieval using the macOS Keychain.
 * Uses the macOS security command-line tool to interact with the Keychain.
 */
export class MacOSHandler {
  /**
   * Retrieves the authentication token from macOS Keychain.
   * @param account - The account login to use (e.g. 'test@example.com')
   * @param service - The service name to use
   * @returns The stored authentication token.
   * @throws Error if retrieval fails or the credential is not found.
   */
  public getAuth(account: string, service: string): string {
    const token = this.getAuthIfAvailable(account, service)
    if (token === undefined) {
      throw new Error('No credentials found')
    }

    return token
  }

  /**
   * Retrieves the authentication token from macOS Keychain when one exists.
   * @param account - The account login to use (e.g. 'test@example.com')
   * @param service - The service name to use
   * @returns The stored authentication token, or undefined if it is not found.
   * @throws Error if retrieval fails.
   */
  public getAuthIfAvailable(account: string, service: string): string | undefined {
    try {
      const output = runSecurity(['find-generic-password', '-a', account, '-s', service, '-w'])
      const token = output.trim()

      if (!token) {
        throw new Error('Token not found')
      }

      return token
    } catch (error) {
      if ((error as {status?: number}).status === MISSING_ITEM_EXIT_CODE) {
        return undefined
      }

      throw new Error(`Failed to retrieve token from macOS Keychain: ${describeFailure(error)}`)
    }
  }

  /**
   * Lists all accounts stored in macOS Keychain for a given service.
   * @param service - The service name to search for
   * @returns Array of account names found for the service
   * @throws Error if the search operation fails
   */
  public listAccounts(service: string): string[] {
    try {
      const output = runSecurity(['dump-keychain'])

      // Expected output format:
      // keychain: "/path/to/keychain"
      // version: 512
      // class: "genp"
      // attributes:
      //     0x00000007 <blob>="service-name"
      //     "acct"<blob>="account-name"
      //     "svce"<blob>="service-name"
      //     ...

      const accounts: string[] = []

      // Split by keychain entry boundaries
      const entries = output.split(/^keychain:/m)

      for (const entry of entries) {
        // Only process generic password entries
        if (!entry.includes('class: "genp"')) continue

        if (readKeychainAttribute(entry, 'svce') !== service) continue

        const account = readKeychainAttribute(entry, 'acct')
        if (account) {
          accounts.push(account)
        }
      }

      return accounts
    } catch (error) {
      throw new Error(`Failed to list accounts in macOS Keychain: ${describeFailure(error)}`)
    }
  }

  /**
   * Removes the authentication token from macOS Keychain.
   * @param account - The account login to use (e.g. 'test@example.com')
   * @param service - The service name to use
   * @returns void
   * @throws Error if the removal operation fails.
   */
  public removeAuth(account: string, service: string): void {
    try {
      runSecurity(['delete-generic-password', '-a', account, '-s', service])
    } catch (error) {
      // security exits 44 when the generic password does not exist (e.g. netrc-only login)
      if ((error as {status?: number}).status === MISSING_ITEM_EXIT_CODE) {
        return
      }

      throw new Error(`Failed to remove token from macOS Keychain: ${describeFailure(error)}`)
    }
  }

  /**
   * Saves an authentication entry to macOS Keychain.
   * If a credential with the same name already exists, it is updated with the new token.
   * The add command goes to `security -i` on stdin, with the token as hex, so
   * the token isn't in the command line and needs no quoting.
   * @param auth - The authentication entry containing account and token information to store.
   * @returns void
   * @throws Error if the save operation fails.
   */
  public saveAuth(auth: KeychainAuthEntry): void {
    try {
      if (!auth.token) {
        throw new Error('Token must not be empty')
      }

      const command = [
        'add-generic-password',
        '-U',
        '-a',
        quoteForSecurityInteractive(auth.account),
        '-s',
        quoteForSecurityInteractive(auth.service),
        '-X',
        Buffer.from(auth.token, 'utf8').toString('hex'),
      ].join(' ') + '\n'
      if (Buffer.byteLength(command, 'utf8') > MAX_SECURITY_INTERACTIVE_LINE_BYTES) {
        throw new Error('Account, service and token are too long to store')
      }

      runSecurity(['-i'], command)
    } catch (error) {
      throw new Error(`Failed to store token in macOS Keychain: ${describeFailure(error)}`)
    }
  }
}
