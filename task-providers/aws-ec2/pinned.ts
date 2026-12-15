import { z } from "zod";
import type { AwsEc2Configuration } from "./schemas";

const nonempty = z.string().min(1);
const positive = z.number().int().positive();

export const AwsEc2RealizationConfigSchema = z.strictObject({
  instanceType: nonempty.optional(),
  ebsOptimized: z.boolean().optional(),
  cpuCredits: z
    .discriminatedUnion("mode", [
      z.strictObject({ mode: z.literal("not-applicable") }),
      z.strictObject({ mode: z.enum(["standard", "unlimited"]) }),
    ])
    .optional(),
  tenancy: z.enum(["default", "dedicated"]).optional(),
  capacityReservationPreference: z.enum(["none", "open"]).optional(),
  rootVolume: z
    .strictObject({
      volumeType: z.enum(["gp2", "gp3", "io1", "io2"]).optional(),
      sizeGiB: positive.optional(),
      iops: positive.nullable().optional(),
      throughputMiBps: positive.nullable().optional(),
    })
    .optional(),
});
export type AwsEc2RealizationConfig = z.infer<typeof AwsEc2RealizationConfigSchema>;

export type PinnedEc2Resolution =
  | { kind: "configured"; configuration: AwsEc2Configuration }
  | { kind: "refusal"; name: "ec2-region-unrealizable" | "ec2-realization-config-invalid"; detail: Record<string, unknown> };

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function mergedVolumeIssues(volume: AwsEc2Configuration["rootVolume"]): string[] {
  const issues: string[] = [];
  if (volume.volumeType === "gp2" && (volume.iops !== null || volume.throughputMiBps !== null))
    issues.push("ec2-gp2-performance-fields-forbidden");
  if ((volume.volumeType === "io1" || volume.volumeType === "io2") && volume.iops === null)
    issues.push("ec2-provisioned-iops-required");
  if ((volume.volumeType === "io1" || volume.volumeType === "io2") && volume.throughputMiBps !== null)
    issues.push("ec2-provisioned-iops-throughput-forbidden");
  return issues;
}

export function pinnedEc2Configuration(configuration: AwsEc2Configuration, inputDocument: unknown): PinnedEc2Resolution {
  const document = asRecord(inputDocument);
  const machine = asRecord(document?.machine);
  if (machine !== null && machine.region !== undefined && machine.region !== null) {
    if (typeof machine.region !== "string" || machine.region !== configuration.region)
      return { kind: "refusal", name: "ec2-region-unrealizable", detail: { pinned: machine.region, bound: configuration.region } };
  }
  const overlayValue = document?.realization_config;
  if (overlayValue === undefined || overlayValue === null) return { kind: "configured", configuration };
  const parsed = AwsEc2RealizationConfigSchema.safeParse(overlayValue);
  if (!parsed.success) {
    return {
      kind: "refusal",
      name: "ec2-realization-config-invalid",
      detail: { issues: parsed.error.issues.map((issue) => ({ path: issue.path.join("."), message: issue.message })) },
    };
  }
  const { rootVolume: volumeOverlay, ...machineOverlay } = parsed.data;
  const merged: AwsEc2Configuration = {
    ...configuration,
    machine: { ...configuration.machine, ...machineOverlay },
    rootVolume: { ...configuration.rootVolume, ...volumeOverlay },
  };
  const issues = mergedVolumeIssues(merged.rootVolume);
  if (issues.length > 0) return { kind: "refusal", name: "ec2-realization-config-invalid", detail: { issues } };
  return { kind: "configured", configuration: merged };
}
