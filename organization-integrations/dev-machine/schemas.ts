import { createRequire } from "node:module";
import type { output } from "zod";

const require = createRequire(new URL("../../.js/package.json", import.meta.url));
const { z }: typeof import("zod") = require("zod");

const name = z.string().min(1);
const seconds = z.int().positive();

export const anchorSchema = z.strictObject({
  project: name,
  branch: name,
});

export const machineClassSchema = z.strictObject({
  name,
  label: name,
  description: z.string().min(1),
  realization_config: z.looseObject({}),
  default: z.boolean().default(false),
});

export const offeringConfigurationSchema = z.strictObject({
  realization: name,
  composition_package: name,
  composition_version_policy: z.enum(["current", "hold"]).default("current"),
  anchor: anchorSchema.optional(),
  span_ceiling_seconds: seconds,
  recovery_grade: z.enum(["resumable", "disk-only"]).default("resumable"),
  rest_horizon_seconds: seconds,
  dormancy_retention_seconds: seconds,
  cognition_bindings: z.array(z.strictObject({ binding: name, group: name.optional() })).default([]),
  founding_brief: z.string().min(1).max(4000).optional(),
  allocation_mode: name.optional(),
  machine_classes: z.array(machineClassSchema).min(1).optional(),
  region: name.optional(),
  eligibility_config: z.looseObject({}).optional(),
}).meta({
  required: ["realization", "composition_package", "span_ceiling_seconds", "rest_horizon_seconds", "dormancy_retention_seconds"],
});

export const memberAllocationSchema = z.strictObject({
  cognition_standing: z.enum(["provided", "none"]).default("provided"),
  cognition_bindings: z.array(name).optional(),
  worktopic_ref: name.optional(),
  machine_class: name.optional(),
}).meta({ required: [] });

export type Anchor = output<typeof anchorSchema>;
export type MachineClass = output<typeof machineClassSchema>;
export type OfferingConfiguration = output<typeof offeringConfigurationSchema>;
export type MemberAllocation = output<typeof memberAllocationSchema>;

export function parseMemberAllocation(input: unknown, offering: OfferingConfiguration): MemberAllocation {
  const allocation = memberAllocationSchema.parse(input);
  const roster = new Set(offering.cognition_bindings.map(({ binding }) => binding));
  if (allocation.cognition_bindings?.some(binding => !roster.has(binding))) {
    throw new Error("cognition-binding-outside-offering");
  }
  if (allocation.machine_class !== undefined &&
      !offering.machine_classes?.some(entry => entry.name === allocation.machine_class)) {
    throw new Error("machine-class-outside-offering");
  }
  return allocation;
}

export function resolveCognitionBindings(
  offering: OfferingConfiguration, providerLabels: ReadonlyMap<string, string>,
): { binding: string; group: string }[] {
  return offering.cognition_bindings.flatMap(({ binding, group }) => {
    const provider = providerLabels.get(binding);
    return provider === undefined ? [] : [{ binding, group: group ?? provider }];
  });
}
