const namedBy = async read => {
  try {
    return new Map(await read())
  } catch {
    return new Map()
  }
}

export async function readAccounts({ organizationId, organizationName, invoke }) {
  return {
    organizationName,
    members: await namedBy(async () => {
      const { members } = await invoke(['organization', 'read-overview'], { organization_id: organizationId })
      return members.map(({ user_id, name }) => [user_id, name])
    }),
    projectsByMainBranch: await namedBy(async () => {
      const { projects } = await invoke(['project', 'list'], {})
      return projects
        .filter(({ main_system_branch_id }) => main_system_branch_id)
        .map(({ main_system_branch_id, name }) => [main_system_branch_id, name])
    }),
  }
}
