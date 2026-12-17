import {
  AttachVolumeCommand,
  CreateVolumeCommand,
  DescribeInstancesCommand,
  DescribeVolumesCommand,
  RunInstancesCommand,
  type RunInstancesCommandInput,
  type Volume,
} from "@aws-sdk/client-ec2";
import {
  taskProviderLostAnswer,
  taskProviderRefusal,
  type TaskEnactmentAccount,
  type TaskRealizationContext,
} from "@sdlcworks/machine-components/task";
import {
  canonical,
  awsNativeJSON,
  classifyAwsError,
  putAwsObjectImmutable,
  selectRunner,
  sha256,
  stagePreparedAwsDelivery,
  stateAssociation,
  type AwsRunCarriageState,
} from "../aws-common";
import { ordinaryEc2Input, packageEc2Program } from "./delivery";
import { pinnedEc2Configuration } from "./pinned";
import { awsCloudInitProgram, awsGuestCarriageProgram } from "./guest";
import {
  claimPooledInstance,
  poolConfigurationOf,
  poolShape,
  refusePoolUnsupportedVolume,
  replenishPool,
} from "./pool";
import type { AwsEc2Dependencies } from "./index";
import type { AwsEc2AllocationState, AwsEc2Configuration, AwsEc2Credentials, AwsEc2RunState } from "./schemas";

type Context = TaskRealizationContext<AwsEc2Configuration, AwsEc2Credentials, AwsEc2AllocationState, AwsEc2RunState>;
const protectedTagKeys = ["sdlc:run-digest", "sdlc:configuration-digest", "sdlc:archive-sha256", "sdlc:tree-sha256", "sdlc:client-token"];

function ebsShape(volume: AwsEc2Configuration["rootVolume"] | Extract<AwsEc2Configuration["attachedVolume"], { mode: "create-per-run" | "persistent-keyed" }>) {
  return {
    VolumeType: volume.volumeType,
    VolumeSize: volume.sizeGiB,
    Encrypted: volume.encrypted,
    ...(volume.iops === null ? {} : { Iops: volume.iops }),
    ...(volume.throughputMiBps === null ? {} : { Throughput: volume.throughputMiBps }),
    ...(volume.kmsKeyId === null ? {} : { KmsKeyId: volume.kmsKeyId }),
  };
}

export function buildRunInstancesInput(context: Context, carriage: Pick<AwsRunCarriageState, "runPrefix" | "archiveSha256" | "treeSha256">): RunInstancesCommandInput {
  const configuration = context.configuration;
  const allocation = context.allocationState!;
  const clientToken = sha256(`sdlc-task-ec2-v1\0${context.runId}`);
  const tags = [sha256(context.runId), allocation.configurationDigest, carriage.archiveSha256, carriage.treeSha256, clientToken].map((Value, index) => ({ Key: protectedTagKeys[index], Value }));
  const blockDeviceMappings: NonNullable<RunInstancesCommandInput["BlockDeviceMappings"]> = [{
    DeviceName: allocation.image.rootDeviceName,
    Ebs: { ...ebsShape(configuration.rootVolume), DeleteOnTermination: true },
  }];
  if (configuration.attachedVolume.mode === "create-per-run")
    blockDeviceMappings.push({ DeviceName: configuration.attachedVolume.deviceName, Ebs: { ...ebsShape(configuration.attachedVolume), ...(configuration.attachedVolume.snapshotId === null ? {} : { SnapshotId: configuration.attachedVolume.snapshotId }), DeleteOnTermination: configuration.attachedVolume.deleteOnRetire } });
  const userData = awsCloudInitProgram(configuration, carriage.runPrefix).replace("__ARCHIVE_SHA256__", carriage.archiveSha256);
  return {
    ImageId: configuration.machine.imageId,
    InstanceType: configuration.machine.instanceType as any,
    MinCount: 1,
    MaxCount: 1,
    ClientToken: clientToken,
    HibernationOptions: { Configured: true },
    NetworkInterfaces: [{ DeviceIndex: 0, DeleteOnTermination: true, SubnetId: configuration.machine.subnetId, Groups: configuration.machine.securityGroupIds, AssociatePublicIpAddress: configuration.machine.associatePublicIpv4Address }],
    IamInstanceProfile: { Arn: configuration.machine.instanceProfileArn },
    ...(configuration.machine.keyName === null ? {} : { KeyName: configuration.machine.keyName }),
    Placement: { Tenancy: configuration.machine.tenancy },
    CapacityReservationSpecification: { CapacityReservationPreference: configuration.machine.capacityReservationPreference },
    ...(configuration.machine.cpuCredits.mode === "not-applicable" ? {} : { CreditSpecification: { CpuCredits: configuration.machine.cpuCredits.mode } }),
    EbsOptimized: configuration.machine.ebsOptimized,
    MetadataOptions: { HttpEndpoint: "enabled", HttpTokens: "required", HttpPutResponseHopLimit: configuration.machine.metadata.httpPutResponseHopLimit },
    DisableApiStop: false,
    DisableApiTermination: false,
    InstanceInitiatedShutdownBehavior: "terminate",
    BlockDeviceMappings: blockDeviceMappings,
    UserData: Buffer.from(userData).toString("base64"),
    TagSpecifications: [
      { ResourceType: "instance", Tags: tags },
      { ResourceType: "volume", Tags: tags },
    ],
  };
}

export function cloudInitUserData(
  configuration: AwsEc2Configuration,
  runPrefix: string,
  archiveSha256: string,
): string {
  return Buffer.from(
    awsCloudInitProgram(configuration, runPrefix).replace(
      "__ARCHIVE_SHA256__",
      archiveSha256,
    ),
  ).toString("base64");
}

function exactInstance(instance: any, input: RunInstancesCommandInput, allocation: AwsEc2AllocationState) {
  const tags = Object.fromEntries((instance?.Tags ?? []).map((tag: any) => [tag.Key, tag.Value]));
  const expectedTags = Object.fromEntries((input.TagSpecifications?.find((item) => item.ResourceType === "instance")?.Tags ?? []).map((tag) => [tag.Key, tag.Value]));
  return instance && instance.ImageId === input.ImageId && instance.InstanceType === input.InstanceType && instance.SubnetId === allocation.network.subnetId && instance.IamInstanceProfile?.Arn === allocation.instanceProfileArn && instance.HibernationOptions?.Configured === true && protectedTagKeys.every((key) => tags[key] === expectedTags[key]);
}

async function persistentVolumeId(
  dependencies: AwsEc2Dependencies,
  context: Context,
  volume: Extract<AwsEc2Configuration["attachedVolume"], { mode: "persistent-keyed" }>,
): Promise<string> {
  const keyName = volume.keyInputPointer.slice(1);
  const document = context.inputDocument;
  const key = typeof document === "object" && document !== null && Object.hasOwn(document, keyName)
    ? (document as Record<string, unknown>)[keyName]
    : null;
  if (typeof key !== "string" || key.length === 0)
    throw taskProviderRefusal("ec2-persistent-key-missing", null);

  const keyDigest = sha256(`sdlc-persistent-volume-v1\0${key}`);
  const allocation = context.allocationState!;
  const zone = allocation.network.availabilityZone;
  const tags = [
    { Key: "sdlc:persistent-key", Value: keyDigest },
    { Key: "sdlc:relationship-digest", Value: allocation.configurationDigest },
  ];
  const described = await dependencies.ec2.send(new DescribeVolumesCommand({
    Filters: tags.map(({ Key, Value }) => ({ Name: `tag:${Key}`, Values: [Value] })),
  }));
  const volumes: Volume[] = described.Volumes ?? [];
  if (volumes.length > 1 || described.NextToken)
    throw taskProviderRefusal("ec2-persistent-volume-ambiguous", awsNativeJSON(described));
  const existing = volumes[0];
  if (existing) {
    if (existing.State !== "available")
      throw taskProviderRefusal("ec2-persistent-volume-in-use", awsNativeJSON(described));
    if (existing.AvailabilityZone !== zone)
      throw taskProviderRefusal("ec2-persistent-volume-zone-mismatch", awsNativeJSON(described));
    if (!existing.VolumeId) throw taskProviderLostAnswer("DescribeVolumes", null);
    return existing.VolumeId;
  }

  const { VolumeSize, ...shape } = ebsShape(volume);
  const created: Volume = await dependencies.ec2.send(new CreateVolumeCommand({
    ...shape, Size: VolumeSize, AvailabilityZone: zone,
    ClientToken: sha256(`create\0${keyDigest}`),
    TagSpecifications: [{ ResourceType: "volume", Tags: tags }],
  }));
  const volumeId = created.VolumeId;
  if (!volumeId) throw taskProviderLostAnswer("CreateVolume", null);
  let state = created.State;
  while (state === "creating") {
    await dependencies.sleep(context.configuration.lifecycle.providerPollMilliseconds);
    const result = await dependencies.ec2.send(new DescribeVolumesCommand({ VolumeIds: [volumeId] }));
    state = result.Volumes?.[0]?.State;
  }
  if (state !== "available") throw taskProviderLostAnswer("CreateVolume", { volumeId });
  return volumeId;
}

export function createLaunch(dependencies: AwsEc2Dependencies) {
  return async (context: Context): Promise<TaskEnactmentAccount<AwsEc2AllocationState, AwsEc2RunState>> => {
    const base = { version: 1 as const, actIdentity: context.actIdentity, runId: context.runId, allocationState: context.allocationState, runState: context.runState, providerTestimony: { kind: "silent" as const }, environmentStatus: context.environmentStatus, retention: null };
    if (!context.allocationState)
      return { ...base, outcome: taskProviderRefusal("ec2-allocation-state-required", null) };
    try {
      const pinned = pinnedEc2Configuration(context.configuration, context.inputDocument);
      if (pinned.kind === "refusal")
        return { ...base, outcome: taskProviderRefusal(pinned.name, pinned.detail) };
      const volume = context.configuration.attachedVolume;
      const keyedVolume = volume.mode === "persistent-keyed"
        ? context.runState?.attachedVolumeId ?? await persistentVolumeId(dependencies, context, volume)
        : null;
      const runner = selectRunner(context.configuration.machine.architecture, context.runners);
      let carriage = context.runState?.carriage;
      if (!carriage) {
        const { archive, archiveSha256, treeSha256 } = packageEc2Program(
          context.definition.program, context.configuration.statusCarriage.maximumObjectBytes,
        );
        carriage = await stagePreparedAwsDelivery({
          s3: dependencies.s3,
          carriage: context.configuration.statusCarriage,
          runId: context.runId,
          configuration: context.configuration,
          content: { archiveSha256, treeSha256, entry: context.definition.entry.flakeSelector },
          archive,
          inputDocument: ordinaryEc2Input(context.inputDocument, context.definition.meta.confidentialInputPaths),
          maximumOutputBytes: context.runners.maximumOutputBytes,
          runner,
          guestProgram: awsGuestCarriageProgram(context.configuration),
          fetchContent: dependencies.fetchContent,
        });
      }
      const pool = poolConfigurationOf(context.configuration);
      const shape = pool ? poolShape(pinned.configuration, context.allocationState, carriage) : null;
      const poolContent = () => {
        const { archive } = packageEc2Program(
          context.definition.program, context.configuration.statusCarriage.maximumObjectBytes,
        );
        return (async () => ({
          archive,
          runner: await dependencies.fetchContent(runner.path),
          flakeSelector: context.definition.entry.flakeSelector,
        }))();
      };
      const settle = async (
        claimed: { instanceId: string; clientToken: string; rootVolumeId: string },
        pooled: boolean,
      ): Promise<TaskEnactmentAccount<AwsEc2AllocationState, AwsEc2RunState>> => {
        const instanceId = claimed.instanceId;
        const before = await dependencies.ec2.send(new DescribeInstancesCommand({ InstanceIds: [instanceId] }));
        const mapped = (volumeId: string) =>
          before.Reservations?.[0]?.Instances?.[0]?.BlockDeviceMappings?.some(
            (mapping: any) => mapping.Ebs?.VolumeId === volumeId,
          );
        let attachedVolumeId: string | null = null;
        let ownership: AwsEc2RunState["attachedVolumeOwnership"] = "none";
        if (context.configuration.attachedVolume.mode === "existing") {
          const existingVolume = context.configuration.attachedVolume;
          attachedVolumeId = existingVolume.volumeId;
          ownership = "external";
          if (!mapped(existingVolume.volumeId))
            await dependencies.ec2.send(new AttachVolumeCommand({ InstanceId: instanceId, VolumeId: existingVolume.volumeId, Device: existingVolume.deviceName }));
        } else if (volume.mode === "persistent-keyed" && keyedVolume !== null) {
          attachedVolumeId = keyedVolume;
          ownership = "keyed";
          if (!mapped(keyedVolume))
            await dependencies.ec2.send(new AttachVolumeCommand({ InstanceId: instanceId, VolumeId: keyedVolume, Device: volume.deviceName }));
        } else if (context.configuration.attachedVolume.mode === "create-per-run") {
          const createdVolume = context.configuration.attachedVolume;
          attachedVolumeId = before.Reservations?.[0]?.Instances?.[0]?.BlockDeviceMappings?.find(
            (mapping: any) => mapping.DeviceName === createdVolume.deviceName,
          )?.Ebs?.VolumeId ?? null;
          ownership = "run";
        }
        const described = await dependencies.ec2.send(new DescribeInstancesCommand({ InstanceIds: [instanceId] }));
        const instance = described.Reservations?.[0]?.Instances?.[0];
        if (attachedVolumeId && !instance?.BlockDeviceMappings?.some((mapping: any) => mapping.Ebs?.VolumeId === attachedVolumeId))
          return { ...base, outcome: taskProviderRefusal("ec2-attached-volume-association-conflict", awsNativeJSON(described)) };
        const association = stateAssociation(carriage);
        await putAwsObjectImmutable(dependencies.s3, { bucket: carriage.bucket, runPrefix: carriage.runPrefix, maximumObjectBytes: context.configuration.statusCarriage.maximumObjectBytes }, "launch-ready.json", new TextEncoder().encode(canonical({ instanceId, rootVolumeId: claimed.rootVolumeId, attachedVolumeId })), association);
        void pooled;
        if (pool && shape) {
          try {
            await replenishPool(dependencies, context, pinned.configuration, pool, shape, await poolContent());
          } catch {
            // The reservoir refills on the next launch; a claim never fails on it.
          }
        }
        const state = String(instance?.State?.Name ?? "pending") as AwsEc2RunState["lastProviderState"];
        const runState: AwsEc2RunState = { version: 1, configurationDigest: context.allocationState!.configurationDigest, clientToken: claimed.clientToken, instanceId, rootVolumeId: claimed.rootVolumeId, attachedVolumeId, attachedVolumeOwnership: ownership, carriage, launchAssociationDigest: sha256(canonical({ instanceId, rootVolumeId: claimed.rootVolumeId, attachedVolumeId, clientToken: claimed.clientToken })), lastProviderState: state, pauseWitnessedAt: null, commandSequence: 0, supervisorCommandSequence: 0 };
        return { ...base, runState, providerTestimony: { kind: "witnessed", standing: state === "running" ? "live" : "pending", observedAt: dependencies.now().toISOString(), native: awsNativeJSON(described) }, outcome: { kind: "witnessed" } };
      };
      if (pool && shape && !context.runState?.instanceId) {
        refusePoolUnsupportedVolume(context.configuration);
        const claimed = await claimPooledInstance(dependencies, context, pool, shape, carriage);
        if (claimed) return await settle(claimed, true);
      }
      const input = buildRunInstancesInput({ ...context, configuration: pinned.configuration }, carriage);
      let output: any;
      try {
        output = await dependencies.ec2.send(new RunInstancesCommand(input));
      } catch (firstError) {
        const classified = classifyAwsError("RunInstances", "mutation", firstError);
        if (classified.kind !== "lost-answer") return { ...base, outcome: classified };
        try {
          output = await dependencies.ec2.send(new RunInstancesCommand(input));
        } catch (secondError) {
          const second = classifyAwsError("RunInstances", "mutation", secondError);
          if (second.kind === "refusal") return { ...base, outcome: second };
          const recovered = await dependencies.ec2.send(new DescribeInstancesCommand({ Filters: [{ Name: "client-token", Values: [input.ClientToken!] }, ...protectedTagKeys.map((key) => ({ Name: `tag:${key}`, Values: [(input.TagSpecifications?.[0]?.Tags ?? []).find((tag) => tag.Key === key)?.Value!] }))] }));
          const instances = (recovered.Reservations ?? []).flatMap((reservation: any) => reservation.Instances ?? []);
          if (instances.length === 0) return { ...base, outcome: taskProviderLostAnswer("RunInstances", { clientToken: input.ClientToken! }) };
          if (instances.length !== 1 || !exactInstance(instances[0], input, context.allocationState))
        return { ...base, providerTestimony: { kind: "witnessed", standing: "conflict", observedAt: dependencies.now().toISOString(), native: awsNativeJSON(recovered) }, outcome: taskProviderRefusal("ec2-launch-identity-conflict", null) };
          output = { Instances: instances };
        }
      }
      const instanceId = output.Instances?.[0]?.InstanceId;
      if (!instanceId) return { ...base, outcome: taskProviderLostAnswer("RunInstances", null) };
      const described = await dependencies.ec2.send(new DescribeInstancesCommand({ InstanceIds: [instanceId] }));
      const instance = described.Reservations?.[0]?.Instances?.[0];
      if (!exactInstance(instance, input, context.allocationState))
        return { ...base, providerTestimony: { kind: "witnessed", standing: "conflict", observedAt: dependencies.now().toISOString(), native: awsNativeJSON(described) }, outcome: taskProviderRefusal("ec2-launch-identity-conflict", null) };
      const rootVolumeId = instance.BlockDeviceMappings?.find((mapping: any) => mapping.DeviceName === context.allocationState!.image.rootDeviceName)?.Ebs?.VolumeId;
      if (!rootVolumeId) return { ...base, outcome: taskProviderLostAnswer("DescribeInstances", null) };
      return await settle({ instanceId, clientToken: input.ClientToken!, rootVolumeId }, false);
    } catch (error) {
      if (typeof error === "object" && error !== null && "kind" in error) return { ...base, outcome: error as any };
      return { ...base, outcome: classifyAwsError("Launch", "mutation", error) };
    }
  };
}
