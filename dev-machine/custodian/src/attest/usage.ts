import type { SupervisorTestimony, Tokens } from "../../../../ade-compositions/t3-code/supervisor/protocol.ts";
import type { AttestedSample, CognitionUsageFact, MachineIdentity } from "../model.ts";

type UsageIds = MachineIdentity & { machineTaskSpan: string; reservationKey: string };
const ZERO_TOKENS = { input: 0, output: 0, cache: 0 };

export function usageKey(reservationKey: string, instanceId: string): string {
  return reservationKey + "|" + instanceId;
}

function tokenDelta(current: Tokens | null, previous: Tokens | null): Tokens | null {
  if (current === null) return null;
  const base = previous ?? ZERO_TOKENS;
  return { input: current.input - base.input, output: current.output - base.output, cache: current.cache - base.cache };
}

export function foldUsage(prev: Record<string, AttestedSample>, testimony: SupervisorTestimony, ids: UsageIds): {
  facts: CognitionUsageFact[];
  next: Record<string, AttestedSample>;
} {
  const facts: CognitionUsageFact[] = [];
  const next = { ...prev };
  for (const { consumption, providerKey, instanceId } of testimony.cognition.instances) {
    if (consumption === null) continue;
    const key = usageKey(ids.reservationKey, instanceId);
    const last = next[key];
    if (last && testimony.sequence <= last.watermark) continue;
    const requests = consumption.requests - (last?.requests ?? 0);
    const tokens = tokenDelta(consumption.tokens, last?.tokens ?? null);
    const deltas = tokens === null ? [requests] : [requests, tokens.input, tokens.output, tokens.cache];
    const reset = deltas.some(delta => delta < 0);
    next[key] = {
      watermark: testimony.sequence,
      requests: consumption.requests,
      tokens: reset ? consumption.tokens : consumption.tokens ?? last?.tokens ?? null,
    };
    if (reset || deltas.every(delta => delta === 0)) continue;
    facts.push({
      organizationId: ids.organizationId,
      projectId: ids.projectId,
      provider: { specification: "provided_cognition", provider: providerKey },
      modelGroup: null,
      modelIdentity: null,
      machineTaskSpan: ids.machineTaskSpan,
      memberPrincipalId: ids.principalId,
      instanceId,
      witness: "ade-resident-supervisor",
      observedAt: testimony.reportedAt,
      watermark: testimony.sequence,
      factors: { requests, tokens },
    });
  }
  return { facts, next };
}
