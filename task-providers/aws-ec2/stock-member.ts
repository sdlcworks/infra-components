import { DescribeInstancesCommand, TerminateInstancesCommand, type Instance } from "@aws-sdk/client-ec2";
import { PutObjectCommand } from "@aws-sdk/client-s3";
import {
  taskProviderLostAnswer,
  taskProviderRefusal,
  type TaskStockKeepingAccount,
  type TaskStockMemberSlice,
} from "@sdlcworks/components/task";
import { z } from "zod";
import { canonical, classifyAwsError, createAwsObject, getAwsObjectOptional, type AwsObjectLocation } from "./aws-common";
import type { AwsEc2Dependencies } from "./index";
import { readDecision } from "./launch-decision";
import type { AwsEc2AllocationState, AwsEc2Configuration } from "./schemas";
import { stockMarks, type StockClaim } from "./stock-marks";

export const TESTIMONY_STALE_MILLISECONDS = 120_000;
export const HIBERNATED_REASON = "Client.UserInitiatedHibernate";

const nonempty = z.string().min(1);
const instant = z.string().datetime();

const MemberHolderSchema = z.discriminatedUnion("kind", [
  z.strictObject({ version: z.literal(1), kind: z.literal("run"), runId: nonempty, runPrefix: nonempty, claimedAt: instant }),
  z.strictObject({ version: z.literal(1), kind: z.literal("reap"), actIdentity: nonempty, at: instant }),
]);
export type MemberHolder = z.infer<typeof MemberHolderSchema>;

const TestimonySchema = z.strictObject({
  version: z.literal(1),
  at: instant,
  bootId: nonempty,
  standing: z.enum(["prepared", "faulted"]),
  fault: nonempty.nullable(),
});

const MemberStateSchema = z.strictObject({ version: z.literal(1), instanceId: nonempty });

export type StockWorld = { dependencies: AwsEc2Dependencies; configuration: AwsEc2Configuration; scope: string };
export type MemberWitness = TaskStockKeepingAccount<AwsEc2AllocationState>["members"][number];

const encode = (value: unknown) => new TextEncoder().encode(canonical(value));
const decode = (bytes: Uint8Array): unknown => JSON.parse(new TextDecoder().decode(bytes));

export function stockLocation(world: Pick<StockWorld, "configuration" | "scope">, path: string): AwsObjectLocation {
  const { bucket, prefix, maximumObjectBytes } = world.configuration.statusCarriage;
  return { bucket, runPrefix: `${prefix}/stock/${world.scope}/${path}`, maximumObjectBytes };
}

export const memberLocation = (world: Pick<StockWorld, "configuration" | "scope">, memberId: string) =>
  stockLocation(world, `members/${memberId}`);

export async function readHolder(world: StockWorld, memberId: string): Promise<MemberHolder | null> {
  const bytes = await getAwsObjectOptional(world.dependencies.s3, memberLocation(world, memberId), "claim.json");
  if (bytes === null) return null;
  const holder = MemberHolderSchema.safeParse(decode(bytes));
  if (!holder.success) throw taskProviderRefusal("ec2-stock-lock-unreadable", { memberId });
  return holder.data;
}

export async function holdMember(
  world: StockWorld,
  memberId: string,
  holder: MemberHolder,
): Promise<{ won: boolean; holder: MemberHolder }> {
  if (await createAwsObject(world.dependencies.s3, memberLocation(world, memberId), "claim.json", encode(holder)) === "created")
    return { won: true, holder };
  const standing = await readHolder(world, memberId);
  if (standing === null) throw taskProviderLostAnswer("GetObject", { memberId });
  const own = holder.kind === "run"
    ? standing.kind === "run" && standing.runId === holder.runId
    : standing.kind === "reap";
  return { won: own, holder: standing };
}

async function claimOf(world: StockWorld, memberId: string, holder: MemberHolder | null): Promise<StockClaim | null> {
  if (holder?.kind !== "run") return null;
  const decision = await readDecision(world.dependencies, {
    ...memberLocation(world, memberId),
    runPrefix: holder.runPrefix,
  });
  const elsewhere = decision !== null && !(decision.path.path === "claimed" && decision.path.memberId === memberId);
  return elsewhere ? null : { runId: holder.runId, claimedAt: holder.claimedAt };
}

export async function standingClaim(world: StockWorld, memberId: string): Promise<StockClaim | null> {
  return claimOf(world, memberId, await readHolder(world, memberId));
}

const isMissingInstance = (error: unknown) =>
  (error as { name?: unknown }).name === "InvalidInstanceID.NotFound";

export async function terminateMember(world: Pick<StockWorld, "dependencies">, instanceId: string): Promise<void> {
  try {
    await world.dependencies.ec2.send(new TerminateInstancesCommand({ InstanceIds: [instanceId] }));
  } catch (error) {
    if (!isMissingInstance(error)) throw classifyAwsError("TerminateInstances", "mutation", error);
  }
}

export async function endMember(world: StockWorld, memberId: string, instanceId: string, actIdentity: string): Promise<void> {
  const { bucket, runPrefix } = memberLocation(world, memberId);
  const holder: MemberHolder = { version: 1, kind: "reap", actIdentity, at: world.dependencies.now().toISOString() };
  try {
    await world.dependencies.s3.send(new PutObjectCommand({ Bucket: bucket, Key: `${runPrefix}/claim.json`, Body: encode(holder) }));
  } catch (error) {
    throw classifyAwsError("PutObject", "mutation", error);
  }
  await terminateMember(world, instanceId);
}

export async function describeMember(dependencies: Pick<AwsEc2Dependencies, "ec2">, instanceId: string): Promise<Instance | null> {
  try {
    const described = await dependencies.ec2.send(new DescribeInstancesCommand({ InstanceIds: [instanceId] }));
    return described.Reservations?.[0]?.Instances?.[0] ?? null;
  } catch (error) {
    if (isMissingInstance(error)) return null;
    throw classifyAwsError("DescribeInstances", "read", error);
  }
}

async function readTestimony(world: StockWorld, memberId: string) {
  const bytes = await getAwsObjectOptional(world.dependencies.s3, memberLocation(world, memberId), "testimony.json");
  if (bytes === null) return null;
  try {
    return TestimonySchema.parse(decode(bytes));
  } catch {
    return null;
  }
}

export async function witnessMember(world: StockWorld, instance: Instance): Promise<MemberWitness> {
  const marks = stockMarks(instance);
  const { memberId } = marks;
  const state = instance.State?.Name;
  const [holder, testimony] = await Promise.all([readHolder(world, memberId), readTestimony(world, memberId)]);
  const now = world.dependencies.now();
  const witness = (
    standing: MemberWitness["standing"],
    posture: MemberWitness["posture"] = null,
    claim: StockClaim | null = null,
  ): MemberWitness => ({
    memberId,
    standing,
    shapeDigest: marks.shapeDigest,
    posture,
    claim,
    imageElection: null,
    memberState: { version: 1, instanceId: instance.InstanceId! },
    observedAt: now.toISOString(),
  });

  const claim = holder === null ? marks.claim : await claimOf(world, memberId, holder);
  if (claim !== null) return witness("claimed", null, claim);
  if (state === "shutting-down" || state === "terminated") return witness("gone");
  if (holder !== null) return witness("unready");
  if (state === "pending" || testimony?.standing !== "prepared") return witness("filling");
  if (state === "running") {
    const fresh = now.getTime() - Date.parse(testimony.at) <= TESTIMONY_STALE_MILLISECONDS;
    return witness(fresh ? "ready" : "unready", "running");
  }
  if (instance.StateReason?.Code === HIBERNATED_REASON) {
    if (state === "stopping") return witness("ready");
    if (state === "stopped") return witness("ready", "hibernated");
  }
  return witness("unready");
}

export async function witnessAbsent(world: StockWorld, slice: TaskStockMemberSlice): Promise<MemberWitness> {
  const state = MemberStateSchema.safeParse(slice.memberState);
  const instance = state.success ? await describeMember(world.dependencies, state.data.instanceId) : null;
  if (instance !== null && stockMarks(instance).scope === world.scope)
    return { ...await witnessMember(world, instance), memberId: slice.memberId };
  const claim = await standingClaim(world, slice.memberId);
  return {
    memberId: slice.memberId,
    standing: claim === null ? "gone" : "claimed",
    shapeDigest: slice.shapeDigest,
    posture: null,
    claim,
    imageElection: null,
    memberState: slice.memberState,
    observedAt: world.dependencies.now().toISOString(),
  };
}
