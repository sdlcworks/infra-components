import {
  CreateTagsCommand,
  DeleteTagsCommand,
  DescribeInstancesCommand,
  RunInstancesCommand,
  TerminateInstancesCommand,
  type RunInstancesCommandInput,
} from "@aws-sdk/client-ec2";
import { taskProviderRefusal, type TaskRealizationContext } from "@sdlcworks/components/task";
import {
  canonical,
  getAwsObjectOptional,
  putAwsObjectImmutable,
  sha256,
  type AwsObjectAssociation,
  type AwsRunCarriageState,
} from "./aws-common";
import { awsPoolCloudInitProgram } from "./guest";
import type { AwsEc2Dependencies } from "./index";
import { ebsShape } from "./launch";
import type {
  AwsEc2AllocationState,
  AwsEc2Configuration,
  AwsEc2Credentials,
  AwsEc2RunState,
} from "./schemas";

type Context = TaskRealizationContext<AwsEc2Configuration, AwsEc2Credentials, AwsEc2AllocationState, AwsEc2RunState>;
export type PoolConfiguration = {
  minReady: number;
  maxReady: number;
  prewarm: boolean;
  readinessStaleSeconds: number;
  assignmentPollSeconds: number;
};

// Expedient (PX-763 MVP): every relationship keeps one waiting machine per pool
// shape. This is not a configuration key: the platform judges standing
// configurations against the published schema, which admits no optional key.
export const EXPEDIENT_POOL_DEFAULT: PoolConfiguration = {
  minReady: 1,
  maxReady: 1,
  prewarm: true,
  readinessStaleSeconds: 120,
  assignmentPollSeconds: 2,
};

export const POOL_TAG_DIGEST = "sdlc:pool-digest";
export const POOL_TAG_SLOT = "sdlc:pool-slot";
export const POOL_TAG_MVP = "sdlc:pool-mvp";
export const POOL_MVP_WAITING = "px763";
export const POOL_MVP_CLAIMED = "px763-claimed";

// stderr: stdout carries the provider host's account.
export function poolLog(message: string): void {
  process.stderr.write(`[pool-mvp px763] ${message}\n`);
}

export type PoolShape = {
  digest: string;
  contentPrefix: string;
  association: AwsObjectAssociation;
};

export function poolShape(
  pinnedConfiguration: AwsEc2Configuration,
  allocation: AwsEc2AllocationState,
  carriage: AwsRunCarriageState,
): PoolShape {
  const digest = sha256(canonical({
    pinnedConfiguration: sha256(canonical(pinnedConfiguration)),
    archiveSha256: carriage.archiveSha256,
    treeSha256: carriage.treeSha256,
    runnerSha256: carriage.runnerSha256,
  }));
  return {
    digest,
    contentPrefix: `${pinnedConfiguration.statusCarriage.prefix}/pools/${digest}/content`,
    association: {
      runDigest: digest,
      configurationDigest: allocation.configurationDigest,
      archiveSha256: carriage.archiveSha256,
      treeSha256: carriage.treeSha256,
      runnerSha256: carriage.runnerSha256,
    },
  };
}

function slotPrefix(configuration: AwsEc2Configuration, digest: string, slotToken: string): string {
  return `${configuration.statusCarriage.prefix}/pools/${digest}/slots/${slotToken}`;
}

function poolLocation(configuration: AwsEc2Configuration, prefix: string) {
  return {
    bucket: configuration.statusCarriage.bucket,
    runPrefix: prefix,
    maximumObjectBytes: configuration.statusCarriage.maximumObjectBytes,
  };
}

export async function stagePoolContent(
  dependencies: AwsEc2Dependencies,
  configuration: AwsEc2Configuration,
  shape: PoolShape,
  content: { archive: Uint8Array; runner: Uint8Array; flakeSelector: string },
): Promise<void> {
  const location = poolLocation(configuration, shape.contentPrefix);
  await putAwsObjectImmutable(dependencies.s3, location, "task/archive", content.archive, shape.association);
  await putAwsObjectImmutable(dependencies.s3, location, "runner/task-runner", content.runner, shape.association);
}

type PoolSlotInstance = {
  instanceId: string;
  slotToken: string;
  clientToken: string;
  rootVolumeId: string | null;
  launchedAt: string;
  state: string;
};

// One allocation serves every machine class of a relationship, so a waiting
// machine is judged against the machine the pool launches, not the allocation.
function instanceMatchesMachine(instance: any, machine: AwsEc2Configuration["machine"]): boolean {
  return (
    instance.ImageId === machine.imageId &&
    instance.InstanceType === machine.instanceType &&
    instance.SubnetId === machine.subnetId &&
    instance.IamInstanceProfile?.Arn === machine.instanceProfileArn &&
    instance.HibernationOptions?.Configured === true
  );
}

async function describePoolSlots(
  dependencies: AwsEc2Dependencies,
  allocation: AwsEc2AllocationState,
  machine: AwsEc2Configuration["machine"],
  digest: string,
  states: string[],
): Promise<PoolSlotInstance[]> {
  const output = await dependencies.ec2.send(new DescribeInstancesCommand({
    Filters: [
      { Name: `tag:${POOL_TAG_DIGEST}`, Values: [digest] },
      { Name: "tag-key", Values: [POOL_TAG_SLOT] },
      { Name: "instance-state-name", Values: states },
    ],
  }));
  const instances = (output.Reservations ?? []).flatMap((reservation: any) => reservation.Instances ?? []);
  const slots: PoolSlotInstance[] = [];
  for (const instance of instances) {
    if (!instanceMatchesMachine(instance, machine)) continue;
    const tags = Object.fromEntries((instance.Tags ?? []).map((tag: any) => [tag.Key, tag.Value]));
    const slotToken = tags[POOL_TAG_SLOT];
    if (typeof slotToken !== "string" || !/^[0-9a-f]{64}$/.test(slotToken)) continue;
    if (typeof instance.InstanceId !== "string" || typeof instance.ClientToken !== "string") continue;
    slots.push({
      instanceId: instance.InstanceId,
      slotToken,
      clientToken: instance.ClientToken,
      rootVolumeId: instance.BlockDeviceMappings?.find(
        (mapping: any) => mapping.DeviceName === allocation.image.rootDeviceName,
      )?.Ebs?.VolumeId ?? null,
      launchedAt: String(instance.LaunchTime ?? ""),
      state: String(instance.State?.Name ?? ""),
    });
  }
  return slots.sort((left, right) => left.launchedAt.localeCompare(right.launchedAt));
}

type SlotReadiness = { at: number; prewarmed: boolean } | null;

async function slotReadiness(
  dependencies: AwsEc2Dependencies,
  configuration: AwsEc2Configuration,
  digest: string,
  slotToken: string,
): Promise<SlotReadiness> {
  const bytes = await getAwsObjectOptional(
    dependencies.s3,
    poolLocation(configuration, slotPrefix(configuration, digest, slotToken)),
    "ready.json",
  );
  if (!bytes) return null;
  try {
    const parsed = JSON.parse(new TextDecoder().decode(bytes)) as { at?: unknown; prewarmed?: unknown };
    const at = Date.parse(typeof parsed.at === "string" ? parsed.at : "");
    if (Number.isNaN(at)) return null;
    return { at, prewarmed: parsed.prewarmed === true };
  } catch {
    return null;
  }
}

export type ClaimedPoolInstance = {
  instanceId: string;
  clientToken: string;
  rootVolumeId: string;
};

function assignmentBody(context: Context, carriage: AwsRunCarriageState): Uint8Array {
  return new TextEncoder().encode(canonical({
    version: 1,
    runId: context.runId,
    bucket: carriage.bucket,
    runPrefix: carriage.runPrefix,
    archiveSha256: carriage.archiveSha256,
    runnerSha256: carriage.runnerSha256,
    treeSha256: carriage.treeSha256,
  }));
}

function runAssociation(context: Context, carriage: AwsRunCarriageState): AwsObjectAssociation {
  return {
    runDigest: sha256(context.runId),
    configurationDigest: context.allocationState!.configurationDigest,
    archiveSha256: carriage.archiveSha256,
    treeSha256: carriage.treeSha256,
    runnerSha256: carriage.runnerSha256,
  };
}

function runIdentityTags(context: Context, carriage: AwsRunCarriageState, clientToken: string) {
  return [
    { Key: "sdlc:run-digest", Value: sha256(context.runId) },
    { Key: "sdlc:configuration-digest", Value: context.allocationState!.configurationDigest },
    { Key: "sdlc:archive-sha256", Value: carriage.archiveSha256 },
    { Key: "sdlc:tree-sha256", Value: carriage.treeSha256 },
    { Key: "sdlc:client-token", Value: clientToken },
  ];
}

type StandingMachine =
  | { kind: "none" }
  | { kind: "launched" }
  | { kind: "claimed"; instance: ClaimedPoolInstance };

// A repeated launch returns to the machine its run already has: a claimed one is
// recovered here, a fresh one by the launch's own client token.
async function standingMachine(dependencies: AwsEc2Dependencies, context: Context): Promise<StandingMachine> {
  const output = await dependencies.ec2.send(new DescribeInstancesCommand({
    Filters: [
      { Name: "tag:sdlc:run-digest", Values: [sha256(context.runId)] },
      { Name: "instance-state-name", Values: ["pending", "running", "stopping", "stopped"] },
    ],
  }));
  const instances = (output.Reservations ?? []).flatMap((reservation: any) => reservation.Instances ?? []);
  if (instances.length === 0) return { kind: "none" };
  const instance = instances.find((candidate: any) =>
    (candidate.Tags ?? []).some((tag: any) => tag.Key === POOL_TAG_DIGEST));
  if (!instance) return { kind: "launched" };
  const rootVolumeId = instance.BlockDeviceMappings?.find(
    (mapping: any) => mapping.DeviceName === context.allocationState!.image.rootDeviceName,
  )?.Ebs?.VolumeId;
  if (instances.length !== 1 || !instanceMatchesMachine(instance, context.configuration.machine) ||
      typeof instance.InstanceId !== "string" || typeof instance.ClientToken !== "string" || typeof rootVolumeId !== "string")
    throw taskProviderRefusal("ec2-launch-identity-conflict", null);
  return { kind: "claimed", instance: { instanceId: instance.InstanceId, clientToken: instance.ClientToken, rootVolumeId } };
}

export async function claimPooledInstance(
  dependencies: AwsEc2Dependencies,
  context: Context,
  pool: PoolConfiguration,
  shape: PoolShape,
  carriage: AwsRunCarriageState,
): Promise<ClaimedPoolInstance | null> {
  const standing = await standingMachine(dependencies, context);
  if (standing.kind === "launched") {
    poolLog(`claim: run ${sha256(context.runId)} already launched its own machine`);
    return null;
  }
  if (standing.kind === "claimed") {
    poolLog(`claim: run ${sha256(context.runId)} returned to its machine ${standing.instance.instanceId}`);
    return standing.instance;
  }
  const configuration = context.configuration;
  const slots = await describePoolSlots(dependencies, context.allocationState!, configuration.machine, shape.digest, ["running"]);
  const horizon = dependencies.now().getTime() - pool.readinessStaleSeconds * 1000;
  const ranked: { slot: PoolSlotInstance; prewarmed: boolean }[] = [];
  for (const slot of slots) {
    const readiness = await slotReadiness(dependencies, configuration, shape.digest, slot.slotToken);
    if (!readiness || readiness.at < horizon) continue;
    ranked.push({ slot, prewarmed: readiness.prewarmed });
  }
  ranked.sort((left, right) => Number(right.prewarmed) - Number(left.prewarmed));
  for (const { slot } of ranked) {
    try {
      await putAwsObjectImmutable(
        dependencies.s3,
        poolLocation(configuration, slotPrefix(configuration, shape.digest, slot.slotToken)),
        "assignment.json",
        assignmentBody(context, carriage),
        runAssociation(context, carriage),
      );
    } catch {
      continue;
    }
    if (!slot.rootVolumeId) continue;
    await dependencies.ec2.send(new CreateTagsCommand({
      Resources: [slot.instanceId],
      Tags: [...runIdentityTags(context, carriage, slot.clientToken), { Key: POOL_TAG_MVP, Value: POOL_MVP_CLAIMED }],
    }));
    try {
      await dependencies.ec2.send(new DeleteTagsCommand({
        Resources: [slot.instanceId],
        Tags: [{ Key: POOL_TAG_SLOT }],
      }));
    } catch {
      // Tag removal is custody hygiene only: the assignment record is the
      // claim, and replenishment ignores assigned slots that kept the tag.
    }
    poolLog(`claim: run ${sha256(context.runId)} took waiting machine ${slot.instanceId}`);
    return { instanceId: slot.instanceId, clientToken: slot.clientToken, rootVolumeId: slot.rootVolumeId };
  }
  poolLog(`claim: no waiting machine in pool ${shape.digest}, launching fresh`);
  return null;
}

export function buildPoolInstanceInput(
  pinnedConfiguration: AwsEc2Configuration,
  allocation: AwsEc2AllocationState,
  pool: PoolConfiguration,
  shape: PoolShape,
  slotToken: string,
  flakeSelector: string,
): RunInstancesCommandInput {
  const machine = pinnedConfiguration.machine;
  const userData = awsPoolCloudInitProgram(pinnedConfiguration, {
    contentPrefix: shape.contentPrefix,
    slotPrefix: slotPrefix(pinnedConfiguration, shape.digest, slotToken),
    archiveSha256: shape.association.archiveSha256,
    runnerSha256: shape.association.runnerSha256,
    flakeSelector,
    prewarm: pool.prewarm,
    assignmentPollSeconds: pool.assignmentPollSeconds,
  });
  return {
    ImageId: machine.imageId,
    InstanceType: machine.instanceType as any,
    MinCount: 1,
    MaxCount: 1,
    ClientToken: sha256(`sdlc-task-ec2-pool-v1\0${slotToken}`),
    HibernationOptions: { Configured: true },
    NetworkInterfaces: [{ DeviceIndex: 0, DeleteOnTermination: true, SubnetId: machine.subnetId, Groups: machine.securityGroupIds, AssociatePublicIpAddress: machine.associatePublicIpv4Address }],
    IamInstanceProfile: { Arn: machine.instanceProfileArn },
    ...(machine.keyName === null ? {} : { KeyName: machine.keyName }),
    Placement: { Tenancy: machine.tenancy },
    CapacityReservationSpecification: { CapacityReservationPreference: machine.capacityReservationPreference },
    ...(machine.cpuCredits.mode === "not-applicable" ? {} : { CreditSpecification: { CpuCredits: machine.cpuCredits.mode } }),
    EbsOptimized: machine.ebsOptimized,
    MetadataOptions: { HttpEndpoint: "enabled", HttpTokens: "required", HttpPutResponseHopLimit: machine.metadata.httpPutResponseHopLimit },
    DisableApiStop: false,
    DisableApiTermination: false,
    InstanceInitiatedShutdownBehavior: "terminate",
    BlockDeviceMappings: [{
      DeviceName: allocation.image.rootDeviceName,
      Ebs: { ...ebsShape(pinnedConfiguration.rootVolume), DeleteOnTermination: true },
    }],
    UserData: Buffer.from(userData).toString("base64"),
    TagSpecifications: [{
      ResourceType: "instance",
      Tags: [
        { Key: POOL_TAG_DIGEST, Value: shape.digest },
        { Key: POOL_TAG_SLOT, Value: slotToken },
        { Key: POOL_TAG_MVP, Value: POOL_MVP_WAITING },
      ],
    }],
  };
}

export async function replenishPool(
  dependencies: AwsEc2Dependencies,
  context: Context,
  pinnedConfiguration: AwsEc2Configuration,
  pool: PoolConfiguration,
  shape: PoolShape,
  content: { archive: Uint8Array; runner: Uint8Array; flakeSelector: string },
): Promise<void> {
  const allocation = context.allocationState!;
  const configuration = context.configuration;
  const slots = await describePoolSlots(dependencies, allocation, pinnedConfiguration.machine, shape.digest, ["pending", "running"]);
  const horizon = dependencies.now().getTime() - pool.readinessStaleSeconds * 1000;
  const graceHorizon = dependencies.now().getTime() - pool.readinessStaleSeconds * 4000;
  let standing = 0;
  const stale: string[] = [];
  const idle: PoolSlotInstance[] = [];
  for (const slot of slots) {
    if (slot.state === "pending") {
      standing += 1;
      continue;
    }
    const assigned = await getAwsObjectOptional(
      dependencies.s3,
      poolLocation(configuration, slotPrefix(configuration, shape.digest, slot.slotToken)),
      "assignment.json",
    );
    if (assigned) continue;
    const readiness = await slotReadiness(dependencies, configuration, shape.digest, slot.slotToken);
    if (readiness && readiness.at >= horizon) {
      standing += 1;
      idle.push(slot);
    } else if (Date.parse(slot.launchedAt) < graceHorizon && (!readiness || readiness.at < graceHorizon)) {
      stale.push(slot.instanceId);
    } else {
      standing += 1;
      idle.push(slot);
    }
  }
  const excess = standing - pool.maxReady;
  if (excess > 0) {
    for (const slot of idle.slice(Math.max(0, idle.length - excess))) stale.push(slot.instanceId);
    standing -= Math.min(excess, idle.length);
  }
  if (stale.length > 0)
    await dependencies.ec2.send(new TerminateInstancesCommand({ InstanceIds: stale }));
  const wanted = Math.max(0, Math.min(pool.maxReady, pool.minReady) - standing);
  poolLog(`replenish: pool ${shape.digest} standing=${standing} launching=${wanted} terminated=${stale.length}`);
  if (wanted === 0) return;
  await stagePoolContent(dependencies, configuration, shape, content);
  for (let index = 0; index < wanted; index += 1) {
    const slotToken = sha256(`sdlc-pool-slot-v1\0${shape.digest}\0${context.runId}\0${dependencies.now().getTime()}\0${index}`);
    const input = buildPoolInstanceInput(pinnedConfiguration, allocation, pool, shape, slotToken, content.flakeSelector);
    await dependencies.ec2.send(new RunInstancesCommand(input));
  }
}

// A create-per-run volume is mapped at launch, so such a relationship stays poolless.
export function poolConfigurationOf(configuration: AwsEc2Configuration): PoolConfiguration | null {
  return configuration.attachedVolume.mode === "create-per-run" ? null : EXPEDIENT_POOL_DEFAULT;
}
