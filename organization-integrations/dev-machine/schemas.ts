import { z } from "zod";

const name = z.string().min(1);
const cognitionBinding = z.strictObject({
  binding: name,
  group: z.string().optional(),
});

export const machineClassSchema = z.strictObject({
  name,
  label: name,
  description: z.string().min(1),
  realization_config: z.looseObject({}),
  default: z.boolean().default(false),
});

export const offeringConfigurationSchema = z.strictObject({
  realization: z.string().regex(/^[^/]+\/[\s\S]+$/),
  composition_package: z.string().regex(/^composition-package-[^:]+$/),
  composition_version_policy: z.enum(["current", "hold"]).default("current"),
  anchor: z.strictObject({ project: name, branch: name }).optional(),
  span_ceiling_seconds: z.int().positive(),
  recovery_grade: z.enum(["resumable", "disk-only"]).default("resumable"),
  rest_horizon_seconds: z.int().nonnegative(),
  dormancy_retention_seconds: z.int().nonnegative(),
  cognition_bindings: z.array(cognitionBinding).refine(
    (bindings) => new Set(bindings.map(({ binding }) => binding)).size === bindings.length,
  ).default([]),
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
  worktopic_ref: z.string().optional(),
  machine_class: name.optional(),
}).meta({ required: [] });
