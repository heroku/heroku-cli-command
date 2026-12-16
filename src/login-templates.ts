// A copy of Dashboard's template table (app/utils/granular-scopes.js: TEMPLATES, APP_GROUPS, templateGrid and
// scopesForGrid), so `heroku login --template` expands without a token (GET /oauth/scope-groups needs one). One
// source in api would replace this copy.

// The app scope groups and whether each has a read side. Order is the table's order.
const APP_GROUPS: Array<{name: string, read: boolean}> = [
  {name: 'info', read: true},
  {name: 'features', read: true},
  {name: 'code', read: true},
  {name: 'dynos', read: true},
  {name: 'run', read: false},
  {name: 'config-vars', read: true},
  {name: 'logs', read: true},
  {name: 'addons', read: true},
  {name: 'domains', read: true},
  {name: 'access', read: true},
  {name: 'webhooks', read: false},
  {name: 'lifecycle', read: false},
  {name: 'salesforce', read: true},
]

// Dangerous even at read: "read-no-secrets" leaves them out.
const SECRET_GROUPS = new Set(['config-vars', 'logs'])

const SELECTED = 'selected'

type Access = 'read' | 'write'

const GROUP_TEMPLATES: Record<string, Record<string, Access>> = {
  deploy: {
    addons: 'read',
    code: 'write',
    'config-vars': 'write',
    dynos: 'write',
    info: 'read',
    logs: 'read',
  },
  scale: {dynos: 'write', info: 'read'},
}

export const LOGIN_TEMPLATES = ['deploy', 'read-no-secrets', 'scale', 'everything']

const scopeFor = (access: Access, group?: string) => group
  ? `app:${SELECTED}.${group}.${access}`
  : `app:${SELECTED}.${access}`

// The scopes a template stands for, over the apps the person picks at approval (app:selected.*). Undefined for an
// unknown name.
export function templateScopes(name: string): string[] | undefined {
  if (name === 'everything') return [scopeFor('write')]
  if (name === 'read-no-secrets') {
    return APP_GROUPS
      .filter(g => g.read && !SECRET_GROUPS.has(g.name))
      .map(g => scopeFor('read', g.name))
  }

  const grid = GROUP_TEMPLATES[name]
  if (!grid) return undefined
  return APP_GROUPS.filter(g => grid[g.name]).map(g => scopeFor(grid[g.name], g.name))
}
