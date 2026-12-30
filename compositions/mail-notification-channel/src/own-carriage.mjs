import { kindOf } from './hearing.mjs'

const CHANNEL_READS = new Set([
  'notification.deliver',
  'user.read',
  'organization.read_overview',
  'project.list',
  'branch.list',
])

const namesPlace = (value, serving) => {
  if (value === null || typeof value !== 'object') return false
  if (value.project_name === serving.projectName && value.branch_name === serving.branchName) return true
  return Object.values(value).some(inner => namesPlace(inner, serving))
}

export const isOwnCarriage = (occurrence, serving) =>
  occurrence.InvocationScope?.branch_id === serving.branchId
  || namesPlace(occurrence.Payload, serving)
  || (occurrence.AuthoritySourceID === serving.identity && CHANNEL_READS.has(kindOf(occurrence)))
