import { isInteger, isRecord } from "../../../ade-compositions/t3-code/supervisor/protocol.ts";
import {
  POWER_POLICY_DORMANCY_RETENTION, POWER_POLICY_REST_HORIZON, POWER_POLICY_SPAN_CEILING,
  POWER_POLICY_WITNESS_HORIZON,
} from "./constants.ts";

type PowerPolicy = Record<
  typeof POWER_POLICY_REST_HORIZON | typeof POWER_POLICY_SPAN_CEILING |
  typeof POWER_POLICY_DORMANCY_RETENTION | typeof POWER_POLICY_WITNESS_HORIZON, number
>;
export type Policy = PowerPolicy & { release?: string; upgrade: "on-wake" | "hold"; founding_brief?: string };
export type PolicyRefusal = { refused: string };

export function readPolicy(configuration: Record<string, unknown>): Policy | PolicyRefusal {
  const power = isRecord(configuration.power_policy) ? configuration.power_policy : {};
  const rest = power[POWER_POLICY_REST_HORIZON];
  const ceiling = power[POWER_POLICY_SPAN_CEILING];
  const dormancy = power[POWER_POLICY_DORMANCY_RETENTION];
  const witness = power[POWER_POLICY_WITNESS_HORIZON];
  if (!isInteger(rest, 1)) return { refused: "policy-incomplete:" + POWER_POLICY_REST_HORIZON };
  if (!isInteger(ceiling, 1)) return { refused: "policy-incomplete:" + POWER_POLICY_SPAN_CEILING };
  if (!isInteger(dormancy, 1)) return { refused: "policy-incomplete:" + POWER_POLICY_DORMANCY_RETENTION };
  if (!isInteger(witness, 1)) return { refused: "policy-incomplete:" + POWER_POLICY_WITNESS_HORIZON };
  const composition = isRecord(configuration.ade_composition) ? configuration.ade_composition : {};
  const { release, upgrade = "on-wake" } = composition;
  if (release !== undefined && (typeof release !== "string" || !release.trim())) {
    return { refused: "policy-incomplete:release" };
  }
  if (upgrade !== "hold" && upgrade !== "on-wake") return { refused: "policy-incomplete:upgrade" };
  const brief = configuration.founding_brief;
  if (brief !== undefined && (typeof brief !== "string" || !brief.trim())) {
    return { refused: "policy-incomplete:founding_brief" };
  }
  return {
    [POWER_POLICY_REST_HORIZON]: rest,
    [POWER_POLICY_SPAN_CEILING]: ceiling,
    [POWER_POLICY_DORMANCY_RETENTION]: dormancy,
    [POWER_POLICY_WITNESS_HORIZON]: witness,
    release,
    upgrade,
    ...(brief === undefined ? {} : { founding_brief: brief }),
  };
}
