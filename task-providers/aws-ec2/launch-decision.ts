import {
  taskProviderLostAnswer,
  type TaskProvisionPath,
  type TaskRealizationContext,
} from "@sdlcworks/components/task";
import { z } from "zod";
import { canonical, createAwsObject, getAwsObjectOptional, type AwsObjectLocation } from "./aws-common";
import type { AwsEc2Dependencies } from "./index";

const DECISION_KEY = "provision-path.json";
const nonempty = z.string().min(1);

export const ImageElectionSchema = z.discriminatedUnion("elected", [
  z.strictObject({ elected: z.literal(true) }),
  z.strictObject({ elected: z.literal(false), reason: nonempty }),
]);

const LaunchDecisionSchema = z.strictObject({
  version: z.literal(1),
  path: z.discriminatedUnion("path", [
    z.strictObject({
      path: z.literal("claimed"),
      memberId: nonempty,
      shapeDigest: z.string().regex(/^[0-9a-f]{64}$/),
      claimedAt: z.string().datetime(),
    }),
    z.strictObject({
      path: z.literal("fresh"),
      reason: z.enum(["no-provision-declared", "stock-empty", "stock-unfillable", "stock-stale"]),
      imageElection: ImageElectionSchema.nullable(),
    }),
  ]),
  machine: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("waiting"), instanceId: nonempty }),
    z.strictObject({ kind: z.literal("own"), imageId: nonempty, rootDeviceName: nonempty }),
  ]),
});
export type LaunchDecision = z.infer<typeof LaunchDecisionSchema>;
export type FreshReason = Extract<LaunchDecision["path"], { path: "fresh" }>["reason"];

export async function readDecision(
  dependencies: Pick<AwsEc2Dependencies, "s3">,
  location: AwsObjectLocation,
): Promise<LaunchDecision | null> {
  const bytes = await getAwsObjectOptional(dependencies.s3, location, DECISION_KEY);
  return bytes === null ? null : LaunchDecisionSchema.parse(JSON.parse(new TextDecoder().decode(bytes)));
}

export async function recordDecision(
  dependencies: Pick<AwsEc2Dependencies, "s3">,
  location: AwsObjectLocation,
  decision: LaunchDecision,
): Promise<LaunchDecision> {
  if (await createAwsObject(dependencies.s3, location, DECISION_KEY, new TextEncoder().encode(canonical(decision))) === "created")
    return decision;
  const standing = await readDecision(dependencies, location);
  if (standing === null) throw taskProviderLostAnswer("GetObject", { key: DECISION_KEY });
  return standing;
}

export function accountedPath(
  decision: LaunchDecision,
  context: Pick<TaskRealizationContext<unknown, unknown, unknown, unknown>, "provisionStanding" | "imageDesignation">,
): TaskProvisionPath | undefined {
  const { provisionStanding, imageDesignation } = context;
  if (provisionStanding === null && imageDesignation === null) return undefined;
  const { path } = decision;
  if (path.path === "claimed") return path;
  return {
    path: "fresh",
    reason: provisionStanding === null ? "no-provision-declared" : path.reason,
    imageElection: imageDesignation === null
      ? null
      : path.imageElection ?? { elected: false, reason: "launch-already-decided" },
  };
}
