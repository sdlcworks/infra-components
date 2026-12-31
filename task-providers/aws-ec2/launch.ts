import {
  AttachVolumeCommand,
  DescribeInstancesCommand,
  RunInstancesCommand,
  type RunInstancesCommandInput,
} from "@aws-sdk/client-ec2";
import {
  taskProviderLostAnswer,
  taskProviderRefusal,
  type TaskEnactmentAccount,
  type TaskRealizationContext,
} from "@sdlcworks/components/task";
import {
  canonical,
  awsNativeJSON,
  classifyAwsError,
  putAwsObjectImmutable,
  selectRunner,
  sha256,
  runCarriageState,
  stageRunContent,
  stageRunDelivery,
  stateAssociation,
  type AwsRunCarriageState,
} from "./aws-common";
import { awaitRunning, claimWaitingMachine, endClaimedMember } from "./claim";
import { ordinaryEc2Input, packageEc2Program, putWorkingMaterials } from "./delivery";
import { machineClassConfiguration } from "./machine-class";
import { awsCloudInitProgram, awsGuestCarriageProgram } from "./guest";
import { electImage, type BootImage } from "./image-election";
import type { AwsEc2Dependencies } from "./index";
import { advanceKeyedVolume } from "./keyed-volumes";
import { accountedPath, readDecision, recordDecision } from "./launch-decision";
import { TRANSITION_WAIT_MILLISECONDS } from "./lifecycle";
import { RUN_TAG_KEYS, SETTLE_POLL_MILLISECONDS, machineInput, runTags } from "./machine-input";
import type { AwsEc2AllocationState, AwsEc2Configuration, AwsEc2Credentials, AwsEc2RunState } from "./schemas";
import type { StockWorld } from "./stock-member";
import { stockShape } from "./stock-shape";

type Context = TaskRealizationContext<AwsEc2Configuration, AwsEc2Credentials, AwsEc2AllocationState, AwsEc2RunState>;

export function buildRunInstancesInput(context: Context, carriage: Pick<AwsRunCarriageState, "runPrefix" | "archiveSha256" | "treeSha256">, image: BootImage): RunInstancesCommandInput {
  const clientToken = sha256(`sdlc-task-ec2-v1\0${context.runId}`);
  const tags = runTags(context, carriage, clientToken);
  return machineInput(
    context.configuration,
    image,
    { clientToken, userData: awsCloudInitProgram(context.configuration, carriage.runPrefix, carriage.archiveSha256), tags, volumeTags: tags },
  );
}

function exactInstance(instance: any, input: RunInstancesCommandInput, allocation: AwsEc2AllocationState) {
  const tags = Object.fromEntries((instance?.Tags ?? []).map((tag: any) => [tag.Key, tag.Value]));
  const expectedTags = Object.fromEntries((input.TagSpecifications?.find((item) => item.ResourceType === "instance")?.Tags ?? []).map((tag) => [tag.Key, tag.Value]));
  return instance && instance.ImageId === input.ImageId && instance.InstanceType === input.InstanceType && instance.SubnetId === allocation.network.subnetId && instance.IamInstanceProfile?.Arn === allocation.instanceProfileArn && instance.HibernationOptions?.Configured === true && RUN_TAG_KEYS.every((key) => tags[key] === expectedTags[key]);
}

export function createLaunch(dependencies: AwsEc2Dependencies) {
  return async (context: Context): Promise<TaskEnactmentAccount<AwsEc2AllocationState, AwsEc2RunState>> => {
    const base = { version: 1 as const, actIdentity: context.actIdentity, runId: context.runId, allocationState: context.allocationState, runState: context.runState, providerTestimony: { kind: "silent" as const }, environmentStatus: context.environmentStatus, retention: null };
    if (!context.allocationState)
      return { ...base, outcome: taskProviderRefusal("ec2-allocation-state-required", null) };
    try {
      const classed = machineClassConfiguration(context.configuration, context.definition.meta.computeConstraints);
      if (classed.kind === "refusal")
        return { ...base, outcome: classed.refusal };
      const volume = context.configuration.attachedVolume;
      let keyedVolume: string | null = null;
      if (volume.mode === "persistent-keyed") {
        keyedVolume = context.runState?.attachedVolumeId ?? null;
        if (keyedVolume === null) {
          const advanced = await advanceKeyedVolume(dependencies, context, volume);
          if (advanced.kind === "recorded")
            return { ...base, allocationState: advanced.allocationState, outcome: { kind: "witnessed" } };
          keyedVolume = advanced.volumeId;
        }
      }
      const runner = selectRunner(context.configuration.machine.architecture, context.runners);
      const program = packageEc2Program(context.definition.program, context.configuration.statusCarriage.maximumObjectBytes);
      const delivery = {
        carriage: context.configuration.statusCarriage,
        runId: context.runId,
        configuration: context.configuration,
        content: { archiveSha256: program.archiveSha256, treeSha256: program.treeSha256, entry: context.definition.entry.flakeSelector },
        inputDocument: ordinaryEc2Input(context.inputDocument, context.definition.meta.confidentialInputPaths),
        maximumOutputBytes: context.runners.maximumOutputBytes,
        runnerSha256: runner.sha256,
      };
      const staged = context.runState !== null;
      const carriage = context.runState?.carriage ?? runCarriageState(delivery);
      const location = { bucket: carriage.bucket, runPrefix: carriage.runPrefix, maximumObjectBytes: context.configuration.statusCarriage.maximumObjectBytes };
      await Promise.all([
        ...(staged ? [] : [stageRunDelivery({ ...delivery, s3: dependencies.s3, guestProgram: awsGuestCarriageProgram(context.configuration) })]),
        putWorkingMaterials(dependencies.s3, location, stateAssociation(carriage), context),
      ]);
      const classedContext = { ...context, configuration: classed.configuration };
      const settle = async (
        claimed: { instanceId: string; clientToken: string; rootVolumeId: string },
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
        await putAwsObjectImmutable(dependencies.s3, location, "launch-ready.json", new TextEncoder().encode(canonical({ instanceId, rootVolumeId: claimed.rootVolumeId, attachedVolumeId })), association);
        const state = String(instance?.State?.Name ?? "pending") as AwsEc2RunState["lastProviderState"];
        const runState: AwsEc2RunState = { version: 1, configurationDigest: context.allocationState!.configurationDigest, clientToken: claimed.clientToken, instanceId, rootVolumeId: claimed.rootVolumeId, attachedVolumeId, attachedVolumeOwnership: ownership, carriage, launchAssociationDigest: sha256(canonical({ instanceId, rootVolumeId: claimed.rootVolumeId, attachedVolumeId, clientToken: claimed.clientToken })), lastProviderState: state, pauseWitnessedAt: null, commandSequence: 0, supervisorCommandSequence: 0 };
        return { ...base, runState, ...(path === undefined ? {} : { provisionPath: path }), providerTestimony: { kind: "witnessed", standing: state === "running" ? "live" : "pending", observedAt: dependencies.now().toISOString(), native: awsNativeJSON(described) }, outcome: { kind: "witnessed" } };
      };
      const world: StockWorld = { dependencies, configuration: context.configuration, scope: context.provisionStanding?.scope ?? "" };
      let decision = await readDecision(dependencies, location);
      if (decision === null) {
        const taken = staged
          ? { kind: "none" as const, reason: "no-provision-declared" as const }
          : await claimWaitingMachine(world, context, stockShape(context.configuration, context.definition, context.runners), carriage);
        if (taken.kind === "claimed") {
          const { instanceId, ...claimed } = taken.claim;
          decision = await recordDecision(dependencies, location, {
            version: 1,
            path: { path: "claimed", ...claimed },
            machine: { kind: "waiting", instanceId },
          });
          if (decision.machine.kind !== "waiting" || decision.machine.instanceId !== instanceId)
            await endClaimedMember(world, taken.claim, context.actIdentity);
        } else {
          const { image, election } = await electImage(dependencies, classed.configuration, context.allocationState, staged ? null : context.imageDesignation);
          decision = await recordDecision(dependencies, location, {
            version: 1,
            path: { path: "fresh", reason: taken.reason, imageElection: election },
            machine: { kind: "own", imageId: image.id, rootDeviceName: image.rootDeviceName },
          });
        }
      }
      const path = accountedPath(decision, context);
      if (decision.machine.kind === "waiting") {
        const attaches = volume.mode === "persistent-keyed" || volume.mode === "existing";
        const instance = await awaitRunning(world, decision.machine.instanceId, attaches ? ["running"] : undefined);
        const rootVolumeId = instance.BlockDeviceMappings?.find((mapping) => mapping.DeviceName === instance.RootDeviceName)?.Ebs?.VolumeId;
        if (!rootVolumeId) return { ...base, outcome: taskProviderLostAnswer("DescribeInstances", null) };
        return await settle({ instanceId: instance.InstanceId!, clientToken: instance.ClientToken!, rootVolumeId });
      }
      const image = { id: decision.machine.imageId, rootDeviceName: decision.machine.rootDeviceName };
      if (!staged)
        await stageRunContent({ s3: dependencies.s3, state: carriage, maximumObjectBytes: location.maximumObjectBytes, archive: program.archive, runner, fetchContent: dependencies.fetchContent });
      const input = buildRunInstancesInput(classedContext, carriage, image);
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
          const recovered = await dependencies.ec2.send(new DescribeInstancesCommand({ Filters: [{ Name: "client-token", Values: [input.ClientToken!] }, ...RUN_TAG_KEYS.map((key) => ({ Name: `tag:${key}`, Values: [(input.TagSpecifications?.[0]?.Tags ?? []).find((tag) => tag.Key === key)?.Value!] }))] }));
          const instances = (recovered.Reservations ?? []).flatMap((reservation: any) => reservation.Instances ?? []);
          if (instances.length === 0) return { ...base, outcome: taskProviderLostAnswer("RunInstances", { clientToken: input.ClientToken! }) };
          if (instances.length !== 1 || !exactInstance(instances[0], input, context.allocationState))
        return { ...base, providerTestimony: { kind: "witnessed", standing: "conflict", observedAt: dependencies.now().toISOString(), native: awsNativeJSON(recovered) }, outcome: taskProviderRefusal("ec2-launch-identity-conflict", null) };
          output = { Instances: instances };
        }
      }
      const instanceId = output.Instances?.[0]?.InstanceId;
      if (!instanceId) return { ...base, outcome: taskProviderLostAnswer("RunInstances", null) };
      let rootVolumeId: string | undefined;
      const settleDeadline = dependencies.now().getTime() + TRANSITION_WAIT_MILLISECONDS;
      for (let attempt = 0; !rootVolumeId && (attempt === 0 || dependencies.now().getTime() < settleDeadline); attempt += 1) {
        if (attempt > 0) await dependencies.sleep(Math.min(SETTLE_POLL_MILLISECONDS, Math.max(0, settleDeadline - dependencies.now().getTime())));
        const described = await dependencies.ec2.send(new DescribeInstancesCommand({ InstanceIds: [instanceId] }));
        const instance = described.Reservations?.[0]?.Instances?.[0];
        if (!exactInstance(instance, input, context.allocationState))
          return { ...base, providerTestimony: { kind: "witnessed", standing: "conflict", observedAt: dependencies.now().toISOString(), native: awsNativeJSON(described) }, outcome: taskProviderRefusal("ec2-launch-identity-conflict", null) };
        rootVolumeId = instance.BlockDeviceMappings?.find((mapping: any) => mapping.DeviceName === image.rootDeviceName)?.Ebs?.VolumeId;
      }
      if (!rootVolumeId) return { ...base, outcome: taskProviderLostAnswer("DescribeInstances", null) };
      return await settle({ instanceId, clientToken: input.ClientToken!, rootVolumeId });
    } catch (error) {
      if (typeof error === "object" && error !== null && "kind" in error) return { ...base, outcome: error as any };
      return { ...base, outcome: classifyAwsError("Launch", "mutation", error) };
    }
  };
}
