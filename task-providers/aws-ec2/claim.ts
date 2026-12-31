import { CreateTagsCommand, StartInstancesCommand, type Instance } from "@aws-sdk/client-ec2";
import {
  taskProviderLostAnswer,
  taskProviderRefusal,
  type TaskProviderRefusal,
  type TaskRealizationContext,
} from "@sdlcworks/components/task";
import { classifyAwsError, providerOutcome, type AwsRunCarriageState } from "./aws-common";
import type { FreshReason } from "./launch-decision";
import { SETTLE_POLL_MILLISECONDS, runTags } from "./machine-input";
import type { AwsEc2AllocationState, AwsEc2Configuration, AwsEc2Credentials, AwsEc2RunState } from "./schemas";
import {
  describeMember,
  endMember,
  holdMember,
  readHolder,
  witnessMember,
  type MemberHolder,
  type MemberWitness,
  type StockWorld,
} from "./stock-member";
import { claimTags, describeStock, isEnding, stockMarks } from "./stock-marks";
import type { StockShape } from "./stock-shape";

const WAKE_WAIT_MILLISECONDS = 90_000;

type Context = TaskRealizationContext<AwsEc2Configuration, AwsEc2Credentials, AwsEc2AllocationState, AwsEc2RunState>;
type RunHolder = Extract<MemberHolder, { kind: "run" }>;
type Waiting = { instance: Instance; witness: MemberWitness };

export type Claim = { instanceId: string; memberId: string; shapeDigest: string; claimedAt: string };

export function reportClaimTrouble(operation: string, error: unknown): void {
  process.stderr.write(`${JSON.stringify({ claim: operation, outcome: providerOutcome(operation, "read", error) })}\n`);
}

export async function endClaimedMember(world: StockWorld, claim: Claim, actIdentity: string): Promise<void> {
  try {
    await endMember(world, claim.memberId, claim.instanceId, actIdentity);
  } catch (error) {
    reportClaimTrouble("end-member", error);
  }
}

async function takeMember(
  world: StockWorld,
  context: Context,
  carriage: AwsRunCarriageState,
  instance: Instance,
  claim: Claim,
): Promise<{ refused: null | { by: "marks" | "wake"; refusal: TaskProviderRefusal } }> {
  const { ec2 } = world.dependencies;
  const InstanceId = claim.instanceId;
  const act = async (operation: string, send: () => Promise<unknown>) => {
    try {
      await send();
      return null;
    } catch (error) {
      return classifyAwsError(operation, "mutation", error);
    }
  };
  const [marked, woken] = await Promise.all([
    act("CreateTags", () => ec2.send(new CreateTagsCommand({
      Resources: [InstanceId],
      Tags: [
        ...runTags(context, carriage, instance.ClientToken!),
        ...claimTags({ runId: context.runId, claimedAt: claim.claimedAt }),
      ],
    }))),
    instance.State?.Name === "stopped"
      ? act("StartInstances", () => ec2.send(new StartInstancesCommand({ InstanceIds: [InstanceId] })))
      : null,
  ]);
  if (marked?.kind === "refusal") return { refused: { by: "marks", refusal: marked } };
  if (woken?.kind === "refusal") return { refused: { by: "wake", refusal: woken } };
  if (marked !== null) throw marked;
  return { refused: null };
}

function freshReason(
  standing: NonNullable<Context["provisionStanding"]>,
  shape: StockShape,
  waiting: Waiting[],
): FreshReason {
  if (standing.unfillable !== null || (standing.currentShapeDigest !== null && standing.currentShapeDigest !== shape.digest))
    return "stock-unfillable";
  const stale = ({ witness }: Waiting) => witness.shapeDigest !== shape.digest || witness.standing === "unready";
  return waiting.length > 0 && waiting.every(stale) ? "stock-stale" : "stock-empty";
}

function preference(left: Waiting, right: Waiting): number {
  const asleep = ({ witness }: Waiting) => Number(witness.posture !== "running");
  const born = ({ instance }: Waiting) => new Date(instance.LaunchTime ?? 0).getTime();
  return asleep(left) - asleep(right) || born(left) - born(right);
}

async function surveyStock(world: StockWorld, runId: string) {
  const instances = (await describeStock(world.dependencies, world.scope)).filter((instance) => !isEnding(instance));
  const waiting: Waiting[] = [];
  let own: { instance: Instance; claimedAt: string } | null = null;
  await Promise.all(instances.map(async (instance) => {
    const marks = stockMarks(instance);
    try {
      const holder = await readHolder(world, marks.memberId);
      if (holder?.kind === "run" && holder.runId === runId) own = { instance, claimedAt: holder.claimedAt };
      else if (holder === null && marks.claim?.runId === runId) own = { instance, claimedAt: marks.claim.claimedAt };
      else if (holder === null && marks.claim === null) waiting.push({ instance, witness: await witnessMember(world, instance) });
    } catch (error) {
      reportClaimTrouble("witness-member", error);
    }
  }));
  return { own: own as { instance: Instance; claimedAt: string } | null, waiting };
}

export async function claimWaitingMachine(
  world: StockWorld,
  context: Context,
  shape: StockShape,
  carriage: AwsRunCarriageState,
): Promise<{ kind: "claimed"; claim: Claim } | { kind: "none"; reason: FreshReason }> {
  const { provisionStanding, runId, actIdentity } = context;
  if (provisionStanding === null) return { kind: "none", reason: "no-provision-declared" };
  let waiting: Waiting[] = [];
  const none = () => ({ kind: "none" as const, reason: freshReason(provisionStanding, shape, waiting) });
  const take = async (instance: Instance, claimedAt: string) => {
    const { memberId, shapeDigest } = stockMarks(instance);
    const claim: Claim = { instanceId: instance.InstanceId!, memberId, shapeDigest: shapeDigest ?? shape.digest, claimedAt };
    const { refused } = await takeMember(world, context, carriage, instance, claim);
    if (refused === null) return { claim, refusedBy: null };
    reportClaimTrouble(refused.by, refused.refusal);
    await endClaimedMember(world, claim, actIdentity);
    return { claim, refusedBy: refused.by };
  };

  let survey: Awaited<ReturnType<typeof surveyStock>>;
  try {
    survey = await surveyStock(world, runId);
  } catch (error) {
    reportClaimTrouble("describe-stock", error);
    return none();
  }
  waiting = survey.waiting;
  if (survey.own !== null) {
    const { claim, refusedBy } = await take(survey.own.instance, survey.own.claimedAt);
    return refusedBy === null ? { kind: "claimed", claim } : none();
  }

  const candidates = waiting
    .filter(({ witness }) => witness.shapeDigest === shape.digest && witness.standing === "ready" && witness.posture !== null)
    .sort(preference);
  for (const candidate of candidates) {
    const holder: RunHolder = {
      version: 1, kind: "run", runId, runPrefix: carriage.runPrefix, claimedAt: world.dependencies.now().toISOString(),
    };
    const hold = () => holdMember(world, candidate.witness.memberId, holder);
    let lock: Awaited<ReturnType<typeof holdMember>>;
    try {
      lock = await hold().catch((error) => {
        if (providerOutcome("PutObject", "mutation", error).kind === "lost-answer") return hold();
        throw error;
      });
    } catch (error) {
      if (providerOutcome("PutObject", "mutation", error).kind === "lost-answer") throw error;
      reportClaimTrouble("hold-member", error);
      return none();
    }
    waiting = waiting.filter((other) => other !== candidate);
    if (!lock.won || lock.holder.kind !== "run") continue;
    const { claim, refusedBy } = await take(candidate.instance, lock.holder.claimedAt);
    if (refusedBy === null) return { kind: "claimed", claim };
    if (refusedBy === "marks") return none();
  }
  return none();
}

export async function awaitRunning(
  world: StockWorld,
  instanceId: string,
  accepted: readonly string[] = ["pending", "running"],
): Promise<Instance> {
  const { ec2, now, sleep } = world.dependencies;
  const deadline = now().getTime() + WAKE_WAIT_MILLISECONDS;
  for (;;) {
    const instance = await describeMember(world.dependencies, instanceId);
    if (instance === null || isEnding(instance)) throw taskProviderRefusal("ec2-claimed-machine-gone", { instanceId });
    const state = instance.State?.Name;
    if (state !== undefined && accepted.includes(state)) return instance;
    if (state === "stopped") {
      try {
        await ec2.send(new StartInstancesCommand({ InstanceIds: [instanceId] }));
      } catch (error) {
        throw classifyAwsError("StartInstances", "mutation", error);
      }
    }
    if (now().getTime() >= deadline) throw taskProviderLostAnswer("StartInstances", { instanceId });
    await sleep(SETTLE_POLL_MILLISECONDS);
  }
}
