import { taskProviderRefusal, type JSONValue, type TaskProviderRefusal } from "@sdlcworks/components/task";
import type { E2bConfiguration } from "./schemas";

export const MACHINE_CLASS_UNKNOWN = "e2b-machine-class-unknown";

export type E2bMachineSize = { cpuCount: number | null; memoryMB: number | null };

export function machineClassSize(
  configuration: E2bConfiguration,
  computeConstraints: Record<string, JSONValue>,
): { kind: "sized"; size: E2bMachineSize } | { kind: "refusal"; refusal: TaskProviderRefusal } {
  const elected = computeConstraints.kind;
  const name = typeof elected === "string" ? elected : configuration.defaultMachineClass;
  if (!Object.hasOwn(configuration.machineClasses, name))
    return { kind: "refusal", refusal: taskProviderRefusal(MACHINE_CLASS_UNKNOWN, { kind: name }) };
  const { cpuCount, memoryMB } = configuration.machineClasses[name]!;
  return { kind: "sized", size: { cpuCount, memoryMB } };
}
