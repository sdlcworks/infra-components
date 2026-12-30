export const serving = {
  projectName: 'example-place',
  branchName: 'production',
  branchId: 'branch-serving',
  identity: 'identity-1',
}

export const accounts = {
  organizationName: 'Example Organization',
  members: new Map([['identity-1', 'Dana Okafor'], ['identity-2', 'Sam Example']]),
  projectsByMainBranch: new Map([['branch-main', 'example-site']]),
}

let born = 0

export const occurrence = (kind, overrides = {}) => {
  const [Namespace, ...name] = kind.split('.')
  born += 1
  return {
    EventID: `occurrence-${born}`,
    EventTypeRef: { Namespace, Name: name.join('.') },
    Payload: {},
    AttributionClass: 'member',
    AuthoritySourceID: 'identity-1',
    IntentAuthorID: 'identity-1',
    InvocationScope: { organization_id: 'organization-1' },
    Terminal: 'settled',
    DispatchedAt: '2026-12-18T09:00:00Z',
    TerminalAt: '2026-12-18T09:00:01Z',
    ...overrides,
  }
}

export const window = (...pairs) => pairs.map(([cursor, event]) => ({ cursor, event }))
