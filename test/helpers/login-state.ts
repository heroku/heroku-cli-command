import {DEFAULT_CREDENTIAL_SERVICE, type LoginStateLocation} from '@heroku/heroku-credential-manager'

/** The login-state location for the default `heroku-cli` service, which uses `<dataDir>/login.json`. */
export function defaultAt(dataDir: string): LoginStateLocation {
  return {dataDir, service: DEFAULT_CREDENTIAL_SERVICE}
}
