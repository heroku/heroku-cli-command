// E4 (token-scopes): an empty HEROKU_API_KEY is a mistake, not "use the login". `HEROKU_API_KEY= heroku …` used to
// fall back to the developer's own login, so a wrapper that blanked the key to take a token away handed over the
// login instead (found by E14's agent runs).

export const EMPTY_API_KEY = 'HEROKU_API_KEY is set but empty. Set it to a token, or unset it (env -u HEROKU_API_KEY) to use your login.'

// Set at all, even to "" (the checks that say "HEROKU_API_KEY wins over the login")
export function apiKeySet(): boolean {
  return process.env.HEROKU_API_KEY !== undefined
}

// The token in HEROKU_API_KEY; undefined when it isn't set. Throws when it's set but blank.
export function apiKeyFromEnv(): string | undefined {
  const key = process.env.HEROKU_API_KEY
  if (key === undefined) return undefined
  if (key.trim() === '') throw new Error(EMPTY_API_KEY)
  return key
}
