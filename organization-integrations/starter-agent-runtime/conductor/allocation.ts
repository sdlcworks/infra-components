import { z } from "zod";
import { EFFORT_LEVELS, type CapacityCeiling, type EffortLevel, type StarterCapacity } from "../catalogue.ts";

export const ALLOCATED = "allocated";
export const PLACE_UNPROVISIONED = "place-unprovisioned";
export const ALLOCATOR_INERT = "allocator-inert";

const Place = z.object({ project_id: z.string(), system_branch_id: z.string().optional() }).passthrough();

export const ScopeProvisionAnswer = z.object({
  integration: z.string(),
  revision_witness: z.string(),
  admitted_meaning_witness: z.string().optional(),
  inert: z.boolean(),
  elected_at: Place.optional(),
  organization: z.unknown().optional(),
  branches: z.record(z.string(), Place.extend({ declaration: z.unknown(), inert: z.boolean().optional() })).nullable().optional(),
  members: z.record(z.string(), z.unknown()).nullable().optional(),
}).passthrough();
export type ScopeProvisionAnswer = z.infer<typeof ScopeProvisionAnswer>;

export type AllocationVerdict = {
  verdict: typeof ALLOCATED | typeof PLACE_UNPROVISIONED | typeof ALLOCATOR_INERT;
  revisionWitness: string;
  place: { projectId: string; systemBranchId?: string } | null;
  ceiling: CapacityCeiling;
};

const rank = (effort: string) => (EFFORT_LEVELS as readonly string[]).indexOf(effort);

function ceilingOf(declaration: unknown): CapacityCeiling {
  if (declaration === null || typeof declaration !== "object" || Array.isArray(declaration)) return {};
  const { effort_ceiling, max_output_tokens_ceiling } = declaration as Record<string, unknown>;
  const ceiling: CapacityCeiling = {};
  if (typeof effort_ceiling === "string" && rank(effort_ceiling) >= 0) ceiling.effort_ceiling = effort_ceiling as EffortLevel;
  if (typeof max_output_tokens_ceiling === "number" && Number.isInteger(max_output_tokens_ceiling) && max_output_tokens_ceiling > 0) {
    ceiling.max_output_tokens_ceiling = max_output_tokens_ceiling;
  }
  return ceiling;
}

function compose(...ceilings: CapacityCeiling[]): CapacityCeiling {
  const composed: CapacityCeiling = {};
  for (const ceiling of ceilings) {
    if (ceiling.effort_ceiling !== undefined &&
        (composed.effort_ceiling === undefined || rank(ceiling.effort_ceiling) < rank(composed.effort_ceiling))) {
      composed.effort_ceiling = ceiling.effort_ceiling;
    }
    if (ceiling.max_output_tokens_ceiling !== undefined &&
        (composed.max_output_tokens_ceiling === undefined || ceiling.max_output_tokens_ceiling < composed.max_output_tokens_ceiling)) {
      composed.max_output_tokens_ceiling = ceiling.max_output_tokens_ceiling;
    }
  }
  return composed;
}

export function judgeAllocation(
  answer: ScopeProvisionAnswer,
  agent: { projectId: string; systemBranchId?: string; principalId?: string },
): AllocationVerdict {
  const revisionWitness = answer.revision_witness;
  if (answer.inert) return { verdict: ALLOCATOR_INERT, revisionWitness, place: null, ceiling: {} };
  const member = agent.principalId === undefined ? undefined : answer.members?.[agent.principalId];
  const memberCeiling = member === undefined ? {} : ceilingOf(member);
  const branches = Object.values(answer.branches ?? {});
  const live = branches.filter((entry) => entry.inert !== true && entry.project_id === agent.projectId);
  const specific = agent.systemBranchId === undefined
    ? undefined
    : live.find((entry) => entry.system_branch_id === agent.systemBranchId);
  const positional = live.find((entry) => entry.system_branch_id === undefined || entry.system_branch_id === "");
  const resolved = specific ?? positional;
  if (resolved !== undefined) {
    const place = resolved === specific
      ? { projectId: agent.projectId, systemBranchId: agent.systemBranchId! }
      : { projectId: agent.projectId };
    return { verdict: ALLOCATED, revisionWitness, place, ceiling: compose(ceilingOf(resolved.declaration), memberCeiling) };
  }
  const hasOrganization = answer.organization !== undefined && answer.organization !== null;
  if (hasOrganization) {
    return { verdict: ALLOCATED, revisionWitness, place: null, ceiling: compose(ceilingOf(answer.organization), memberCeiling) };
  }
  if (branches.length > 0) return { verdict: PLACE_UNPROVISIONED, revisionWitness, place: null, ceiling: {} };
  return { verdict: ALLOCATED, revisionWitness, place: null, ceiling: memberCeiling };
}

export function clampCapacity(capacity: StarterCapacity, ceiling: CapacityCeiling): StarterCapacity {
  const clamped = { ...capacity };
  if (ceiling.max_output_tokens_ceiling !== undefined) {
    clamped.max_output_tokens = Math.min(capacity.max_output_tokens, ceiling.max_output_tokens_ceiling);
  }
  if (ceiling.effort_ceiling !== undefined && rank(ceiling.effort_ceiling) < rank(capacity.effort)) {
    clamped.effort = ceiling.effort_ceiling;
  }
  return clamped;
}

export function allocationAttestation(verdict: AllocationVerdict): Record<string, unknown> {
  return {
    verdict: verdict.verdict,
    revision_witness: verdict.revisionWitness,
    place: verdict.place === null
      ? null
      : { project_id: verdict.place.projectId, ...(verdict.place.systemBranchId !== undefined ? { system_branch_id: verdict.place.systemBranchId } : {}) },
    ceiling: verdict.ceiling,
  };
}
