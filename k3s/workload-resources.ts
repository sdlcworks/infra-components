import { z } from "zod";
import type * as k8s from "@pulumi/kubernetes";

export const ResourceQuantitySchema = z.object({
  cpu: z.string().describe('CPU quantity, e.g. "500m" or "2"'),
  memory: z.string().describe('Memory quantity, e.g. "512Mi" or "2Gi"'),
  ephemeralStorage: z
    .string()
    .optional()
    .describe('Ephemeral storage quantity, e.g. "2Gi"'),
});

export type ResourceQuantity = z.infer<typeof ResourceQuantitySchema>;

function buildQuantity(quantity: ResourceQuantity): Record<string, string> {
  return {
    cpu: quantity.cpu,
    memory: quantity.memory,
    ...(quantity.ephemeralStorage && {
      "ephemeral-storage": quantity.ephemeralStorage,
    }),
  };
}

export function buildResources(
  limits: ResourceQuantity | undefined,
  requests: ResourceQuantity | undefined,
): k8s.types.input.core.v1.ResourceRequirements | undefined {
  if (!limits && !requests) return undefined;
  return {
    limits: limits && buildQuantity(limits),
    requests: requests && buildQuantity(requests),
  };
}
