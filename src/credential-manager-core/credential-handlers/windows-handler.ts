import childProcess from 'node:child_process'
import path from 'node:path'

import {KeychainAuthEntry} from '../lib/types.js'

const MISSING_CREDENTIAL_EXIT_CODE = 44
const GET_AUTH_ERROR_PREFIX = 'Failed to retrieve credential'
const POWERSHELL_TIMEOUT_MS = 30_000
const NUL_VALUE_MESSAGE = 'Credential values must not contain NUL characters'

const SERVICE_VARIABLE = 'HEROKU_CREDENTIAL_SERVICE'
const ACCOUNT_VARIABLE = 'HEROKU_CREDENTIAL_ACCOUNT'

// Values pass through stdin and stdout as UTF-8 bytes, which Write-Utf8 and
// the token reader below handle directly; [Console]::In and [Console]::Out
// would use the console's code page instead.
//
// Test-MissingCredential looks for PasswordVault's missing-credential HRESULT,
// 0x80070490 (element not found), on the error and each inner exception,
// since PowerShell wraps errors from method calls.
const LOAD_VAULT = `
$ErrorActionPreference = 'Stop'
$utf8 = [Text.UTF8Encoding]::new($false)
function Write-Utf8([string] $Text) {
  $bytes = $utf8.GetBytes($Text)
  $stdout = [Console]::OpenStandardOutput()
  $stdout.Write($bytes, 0, $bytes.Length)
  $stdout.Flush()
}
[void][Windows.Security.Credentials.PasswordVault,Windows.Security.Credentials,ContentType=WindowsRuntime]
$vault = [Windows.Security.Credentials.PasswordVault]::new()
function Test-MissingCredential([Exception] $Exception) {
  while ($null -ne $Exception) {
    if ($Exception.HResult -eq -2147023728) { return $true }
    $Exception = $Exception.InnerException
  }
  return $false
}
`

const RETRIEVE_OR_EXIT = `
try {
  $credential = $vault.Retrieve($env:${SERVICE_VARIABLE}, $env:${ACCOUNT_VARIABLE})
} catch {
  if (Test-MissingCredential $_.Exception) {
    exit ${MISSING_CREDENTIAL_EXIT_CODE}
  }

  throw
}
`

// Writes the password straight to stdout, outside the PowerShell pipeline and
// so outside any PowerShell transcript.
const GET_AUTH_SCRIPT = `${LOAD_VAULT}${RETRIEVE_OR_EXIT}
$credential.RetrievePassword()
Write-Utf8 $credential.Password
`

const LIST_ACCOUNTS_SCRIPT = `${LOAD_VAULT}
try {
  $creds = $vault.FindAllByResource($env:${SERVICE_VARIABLE})
} catch {
  if (Test-MissingCredential $_.Exception) {
    exit 0
  }

  throw
}
Write-Utf8 (($creds | ForEach-Object { $_.UserName }) -join [char]10)
`

const REMOVE_AUTH_SCRIPT = `${LOAD_VAULT}${RETRIEVE_OR_EXIT}
$vault.Remove($credential)
`

// Builds the credential with ::new, a method call, so the token isn't a cmdlet
// argument for PowerShell module logging to record.
const ADD_AUTH_SCRIPT = `${LOAD_VAULT}
$token = [IO.StreamReader]::new([Console]::OpenStandardInput(), $utf8).ReadToEnd()
$credential = [Windows.Security.Credentials.PasswordCredential]::new($env:${SERVICE_VARIABLE}, $env:${ACCOUNT_VARIABLE}, $token)
$vault.Add($credential)
`

interface PowerShellValues {
  account?: string
  service: string
  token?: string
}

class InvalidCredentialValueError extends Error {}

/**
 * Windows PowerShell's path under SystemRoot. A SystemRoot that isn't an
 * absolute path would resolve against the current directory, so it's ignored.
 */
function powerShellPath(): string {
  const {SystemRoot: systemRoot} = process.env
  const root = systemRoot && path.win32.isAbsolute(systemRoot) ? systemRoot : String.raw`C:\Windows`
  return path.win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
}

/**
 * Rejects a NUL in any value with a fixed message that leaves the value out.
 */
function rejectNulValues(values: PowerShellValues): void {
  if ([values.account, values.service, values.token].some(value => value?.includes('\0'))) {
    throw new InvalidCredentialValueError(NUL_VALUE_MESSAGE)
  }
}

/**
 * Runs one of the fixed PowerShell scripts above, without a shell. The service
 * and account reach the script as environment variables and the token on
 * stdin, so PowerShell never parses them as code and none of them appears in
 * the command line. PowerShell runs hidden, since the Heroku CLI also reads the
 * token from detached telemetry workers, which have no console, and is stopped
 * after 30 seconds.
 */
function runPowerShell(script: string, values: PowerShellValues, stderr: 'ignore' | 'pipe'): string {
  rejectNulValues(values)

  return childProcess.execFileSync(powerShellPath(), ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8',
    env: {
      ...process.env,
      [SERVICE_VARIABLE]: values.service,
      ...(values.account !== undefined && {[ACCOUNT_VARIABLE]: values.account}),
    },
    input: values.token ?? '',
    stdio: ['pipe', 'pipe', stderr],
    timeout: POWERSHELL_TIMEOUT_MS,
    windowsHide: true,
  })
}

/**
 * Describes a failed PowerShell call by its exit code, signal or error code,
 * leaving out the command line.
 */
function describeFailure(error: unknown): string {
  if (error instanceof InvalidCredentialValueError) {
    return error.message
  }

  const {code, signal, status} = error as NodeJS.ErrnoException & {signal?: null | string; status?: null | number}
  if (code === 'ETIMEDOUT') {
    return `PowerShell did not finish within ${POWERSHELL_TIMEOUT_MS / 1000} seconds`
  }

  if (typeof status === 'number') {
    return `PowerShell exited with code ${status}`
  }

  if (signal) {
    return `PowerShell was stopped by ${signal}`
  }

  return code ? `PowerShell could not be started (${code})` : 'PowerShell could not be run'
}

/**
 * Describes a failed token lookup. PowerShell's error text can contain the
 * account, service and other command output, so only an access or permission
 * denial is taken from it; anything else is described by describeFailure.
 */
function describeGetAuthFailure(error: unknown): string {
  const {message, stderr} = error as Error & {stderr?: Buffer | string}
  const output = [message, stderr?.toString()].filter(Boolean).join('\n')
  if (/\baccess denied\b/i.test(output)) return 'Access denied'
  if (/\bpermission denied\b/i.test(output)) return 'Permission denied'
  return describeFailure(error)
}

function isMissingCredential(error: unknown): boolean {
  return (error as {status?: number}).status === MISSING_CREDENTIAL_EXIT_CODE
}

/**
 * Handles credential storage and retrieval using the Windows Credential Manager.
 * Uses PowerShell commands to interact with the Windows.Security.Credentials.PasswordVault API.
 */
export class WindowsHandler {
  /**
   * Retrieves the authentication token from Windows Credential Manager.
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
   * Retrieves the authentication token from Windows Credential Manager when one exists.
   * @param account - The account login to use (e.g. 'test@example.com')
   * @param service - The service name to use
   * @returns The stored authentication token, or undefined if it is not found.
   * @throws Error if retrieval fails.
   */
  public getAuthIfAvailable(account: string, service: string): string | undefined {
    let output: string
    try {
      output = runPowerShell(GET_AUTH_SCRIPT, {account, service}, 'pipe')
    } catch (error) {
      if (isMissingCredential(error)) {
        return undefined
      }

      throw new Error(`${GET_AUTH_ERROR_PREFIX}: ${describeGetAuthFailure(error)}`)
    }

    const token = output.trim()
    if (!token) {
      throw new Error(`${GET_AUTH_ERROR_PREFIX}: Token not found`)
    }

    return token
  }

  /**
   * Lists all accounts stored in Windows Credential Manager for a given service.
   * @param service - The service name to search for
   * @returns Array of account names found for the service
   * @throws Error if the search operation fails
   */
  public listAccounts(service: string): string[] {
    try {
      const output = runPowerShell(LIST_ACCOUNTS_SCRIPT, {service}, 'ignore')

      // Expected output format:
      // user1@example.com
      // user2@example.com
      // ...

      const accounts = output
        .split('\n')
        .map(line => line.trim())
        .filter(line => line.length > 0)

      return accounts
    } catch (error) {
      throw new Error(`Failed to list accounts in Windows Credential Manager: ${describeFailure(error)}`)
    }
  }

  /**
   * Removes the authentication token from Windows Credential Manager.
   * @param account - The account login to use (e.g. 'test@example.com')
   * @param service - The service name to use
   * @returns void
   * @throws Error if the removal operation fails.
   */
  public removeAuth(account: string, service: string): void {
    try {
      runPowerShell(REMOVE_AUTH_SCRIPT, {account, service}, 'ignore')
    } catch (error) {
      // The script exits with this code when there's nothing to remove (e.g. netrc-only login)
      if (isMissingCredential(error)) {
        return
      }

      throw new Error(`Failed to remove token from Windows Credential Manager: ${describeFailure(error)}`)
    }
  }

  /**
   * Saves an authentication entry to Windows Credential Manager.
   * If a credential with the same name already exists, it is removed before saving the new one.
   * @param auth - The authentication entry containing account and token information to store.
   * @returns void
   * @throws Error if the save operation fails.
   */
  public saveAuth(auth: KeychainAuthEntry): void {
    try {
      // Checked before the old credential is removed.
      rejectNulValues(auth)
      try {
        runPowerShell(REMOVE_AUTH_SCRIPT, {account: auth.account, service: auth.service}, 'ignore')
      } catch (error) {
        // Nothing to replace; any other failure stops the save.
        if (!isMissingCredential(error)) throw error
      }

      runPowerShell(ADD_AUTH_SCRIPT, {account: auth.account, service: auth.service, token: auth.token}, 'ignore')
    } catch (error) {
      throw new Error(`Failed to store token in Windows Credential Manager: ${describeFailure(error)}`)
    }
  }
}
