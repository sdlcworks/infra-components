import { RunInstancesCommand, StartInstancesCommand, StopInstancesCommand, type Instance } from "@aws-sdk/client-ec2";
import {
  taskProviderLostAnswer,
  taskProviderRefusal,
  type TaskProviderOutcome,
  type TaskStockKeepingAccount,
  type TaskStockKeepingContext,
  type TaskStockKeepingHandler,
  type TaskStockMemberSlice,
} from "@sdlcworks/components/task";
import {
  awsConfigurationDigest,
  classifyAwsError,
  providerOutcome,
  putAwsObjectImmutable,
  selectRunner,
  sha256,
  verifiedRunner,
} from "./aws-common";
import { awaitRunning } from "./claim";
import { packageEc2Program } from "./delivery";
import { electImage } from "./image-election";
import type { AwsEc2Dependencies } from "./index";
import { TRANSITION_WAIT_MILLISECONDS } from "./lifecycle";
import { SETTLE_POLL_MILLISECONDS, machineInput } from "./machine-input";
import { qualifyAllocations } from "./provision";
import type { AwsEc2AllocationState, AwsEc2Configuration, AwsEc2Credentials } from "./schemas";
import { awsStockCloudInitProgram, awsStockGuestProgram } from "./stock-guest";
import { describeStock, isEnding, memberTags, stockMarks, waitingTags } from "./stock-marks";
import {
  describeMember,
  endMember,
  holdMember,
  memberLocation,
  standingClaim,
  stockLocation,
  terminateMember,
  witnessAbsent,
  witnessMember,
  type MemberWitness,
  type StockWorld,
} from "./stock-member";
import { stockShape, type StockShape } from "./stock-shape";

type Context = TaskStockKeepingContext<AwsEc2Configuration, AwsEc2Credentials, AwsEc2AllocationState>;
type Kept = {
  outcome?: TaskProviderOutcome;
  allocationState?: AwsEc2AllocationState;
  members: MemberWitness[];
};

const unfillable = (reason: string) => taskProviderRefusal("provision-unfillable-for-shape", { reason });

function standingInstances(instances: Instance[]): Map<string, Instance> {
  return new Map(instances.filter((instance) => !isEnding(instance)).map((instance) => [stockMarks(instance).memberId, instance]));
}

async function launchMember(
  world: StockWorld,
  context: Context,
  shape: Extract<StockShape, { kind: "fillable" }>,
  allocation: AwsEc2AllocationState,
): Promise<Instance> {
  const { dependencies, configuration, scope } = world;
  const memberId = context.memberId!;
  const definition = context.definition!;
  const guestProgram = awsStockGuestProgram(configuration);
  const runner = selectRunner(configuration.machine.architecture, context.runners);
  const { archive, archiveSha256, treeSha256 } = packageEc2Program(definition.program, configuration.statusCarriage.maximumObjectBytes);
  const location = stockLocation(world, `shapes/${shape.digest}`);
  const association = {
    runDigest: shape.digest,
    configurationDigest: allocation.configurationDigest,
    archiveSha256,
    treeSha256,
    runnerSha256: runner.sha256,
  };
  const put = (key: string, bytes: Uint8Array) => putAwsObjectImmutable(dependencies.s3, location, key, bytes, association);
  const [{ image, election }] = await Promise.all([
    electImage(dependencies, shape.configuration, allocation, context.imageDesignation),
    put("task/archive", archive),
    put("guest/stock.mjs", guestProgram),
    verifiedRunner(runner, dependencies.fetchContent).then((bytes) => put("runner/task-runner", bytes)),
  ]);
  const input = machineInput(shape.configuration, image, {
    clientToken: sha256(`sdlc-stock-member\0${memberId}`),
    userData: awsStockCloudInitProgram(configuration, {
      shapePrefix: location.runPrefix,
      memberPrefix: memberLocation(world, memberId).runPrefix,
      shapeDigest: shape.digest,
      archiveSha256,
      runnerSha256: runner.sha256,
      guestSha256: sha256(guestProgram),
      flakeSelector: definition.entry.flakeSelector,
    }),
    tags: waitingTags({ scope, memberId, shapeDigest: shape.digest, imageElection: election }),
    volumeTags: memberTags({ scope, memberId }),
  });
  let output: { Instances?: Instance[] };
  try {
    output = await dependencies.ec2.send(new RunInstancesCommand(input));
  } catch (error) {
    if ((error as { name?: unknown }).name === "IdempotentParameterMismatch")
      throw taskProviderLostAnswer("RunInstances", { memberId });
    throw classifyAwsError("RunInstances", "mutation", error);
  }
  const instance = output.Instances?.[0];
  if (!instance?.InstanceId) throw taskProviderLostAnswer("RunInstances", { memberId });
  return instance;
}

async function fill(world: StockWorld, context: Context, shape: StockShape): Promise<Kept> {
  if (shape.kind === "unfillable") return { outcome: unfillable(shape.reason), members: [] };
  let allocationState = context.allocationState;
  if (allocationState === null || allocationState.configurationDigest !== awsConfigurationDigest(world.configuration)) {
    const qualification = await qualifyAllocations(world.dependencies, {
      configuration: world.configuration,
      computeConstraints: context.definition!.meta.computeConstraints,
      allocationState,
    });
    if (qualification.kind === "refused") return { outcome: qualification.refusal, members: [] };
    allocationState = qualification.allocationState;
  }
  const standing = standingInstances(await describeStock(world.dependencies, world.scope)).get(context.memberId!);
  const instance = standing ?? await launchMember(world, context, shape, allocationState);
  const witness = await witnessMember(world, instance);
  return { allocationState, members: [{ ...witness, imageElection: stockMarks(instance).imageElection }] };
}

async function reapMember(
  world: StockWorld,
  slice: TaskStockMemberSlice,
  marked: Instance | undefined,
  actIdentity: string,
): Promise<MemberWitness> {
  const { dependencies } = world;
  const { memberId } = slice;
  const witness = marked ? await witnessMember(world, marked) : await witnessAbsent(world, slice);
  if (witness.standing === "claimed" || witness.standing === "gone") return witness;
  const { instanceId } = witness.memberState as { instanceId: string };
  const lock = await holdMember(world, memberId, {
    version: 1, kind: "reap", actIdentity, at: dependencies.now().toISOString(),
  });
  if (lock.won) await terminateMember(world, instanceId);
  else {
    const claim = await standingClaim(world, memberId);
    if (claim !== null) return { ...witness, standing: "claimed", posture: null, claim };
    await endMember(world, memberId, instanceId, actIdentity);
  }
  const deadline = dependencies.now().getTime() + TRANSITION_WAIT_MILLISECONDS;
  for (;;) {
    const instance = await describeMember(dependencies, instanceId);
    const ended = instance === null || instance.State?.Name === "terminated";
    if (ended || dependencies.now().getTime() >= deadline)
      return { ...witness, standing: ended ? "gone" : "unready", posture: null, observedAt: dependencies.now().toISOString() };
    await dependencies.sleep(SETTLE_POLL_MILLISECONDS);
  }
}

async function reap(world: StockWorld, context: Context): Promise<Kept> {
  const marked = standingInstances(await describeStock(world.dependencies, world.scope));
  return {
    members: await Promise.all(context.roster.map((slice) =>
      reapMember(world, slice, marked.get(slice.memberId), context.actIdentity))),
  };
}

async function postureMember(
  world: StockWorld,
  slice: TaskStockMemberSlice,
  marked: Instance | undefined,
  posture: Context["posture"],
): Promise<{ witness: MemberWitness; trouble: TaskProviderOutcome | null }> {
  if (marked === undefined) return { witness: await witnessAbsent(world, slice), trouble: null };
  const witness = await witnessMember(world, marked);
  if (witness.standing !== "ready" || witness.posture === null || witness.posture === posture)
    return { witness, trouble: null };
  const InstanceIds = [marked.InstanceId!];
  const { ec2 } = world.dependencies;
  try {
    if (posture === "running") await ec2.send(new StartInstancesCommand({ InstanceIds }));
    else await ec2.send(new StopInstancesCommand({ InstanceIds, Hibernate: true }));
  } catch (error) {
    return { witness, trouble: classifyAwsError(posture === "running" ? "StartInstances" : "StopInstances", "mutation", error) };
  }
  if (posture === "hibernated" && await standingClaim(world, slice.memberId) !== null)
    return { witness: await witnessMember(world, await awaitRunning(world, marked.InstanceId!)), trouble: null };
  const instance = await describeMember(world.dependencies, marked.InstanceId!);
  return { witness: await (instance === null ? witnessAbsent(world, slice) : witnessMember(world, instance)), trouble: null };
}

async function bringToPosture(world: StockWorld, context: Context): Promise<Kept> {
  const marked = standingInstances(await describeStock(world.dependencies, world.scope));
  const answers = await Promise.all(context.roster.map((slice) =>
    postureMember(world, slice, marked.get(slice.memberId), context.posture)));
  const trouble = answers.find((answer) => answer.trouble !== null)?.trouble;
  return { ...(trouble ? { outcome: trouble } : {}), members: answers.map(({ witness }) => witness) };
}

async function observe(world: StockWorld, context: Context, shape: StockShape | null): Promise<Kept> {
  const marked = standingInstances(await describeStock(world.dependencies, world.scope));
  if (shape?.kind === "unfillable" && marked.size === 0 && context.roster.length === 0)
    return { outcome: unfillable(shape.reason), members: [] };
  return {
    members: await Promise.all([
      ...Array.from(marked.values(), (instance) => witnessMember(world, instance)),
      ...context.roster.filter(({ memberId }) => !marked.has(memberId)).map((slice) => witnessAbsent(world, slice)),
    ]),
  };
}

export function createKeepStock(
  connect: (configuration: AwsEc2Configuration, credentials: AwsEc2Credentials) => AwsEc2Dependencies,
): TaskStockKeepingHandler<AwsEc2Configuration, AwsEc2Credentials, AwsEc2AllocationState> {
  return async (context) => {
    const { actIdentity, act, scope, configuration, credentials, definition, runners } = context;
    const shape = definition === null ? null : stockShape(configuration, definition, runners);
    const account = ({ outcome, allocationState, members }: Kept): TaskStockKeepingAccount<AwsEc2AllocationState> => ({
      version: 1,
      actIdentity,
      scope,
      outcome: outcome ?? { kind: "witnessed" },
      allocationState: allocationState ?? context.allocationState,
      currentShapeDigest: shape?.digest ?? null,
      members,
    });
    if (credentials === null) return account({ outcome: taskProviderRefusal("ec2-credentials-required", null), members: [] });
    try {
      const world: StockWorld = { dependencies: connect(configuration, credentials), configuration, scope };
      switch (act) {
        case "stock-fill": return account(await fill(world, context, shape!));
        case "stock-reap": return account(await reap(world, context));
        case "stock-posture": return account(await bringToPosture(world, context));
        case "stock-observe": return account(await observe(world, context, shape));
      }
    } catch (error) {
      return account({ outcome: providerOutcome(act, "read", error), members: [] });
    }
  };
}
