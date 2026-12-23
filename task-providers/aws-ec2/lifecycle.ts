import {
  DeleteVolumeCommand,
  DescribeInstancesCommand,
  DescribeVolumesCommand,
  StartInstancesCommand,
  StopInstancesCommand,
  TerminateInstancesCommand,
} from "@aws-sdk/client-ec2";
import {
  taskProviderLostAnswer,
  taskProviderRefusal,
  type EnvironmentStatusReport,
  type JSONValue,
  type ProviderTestimony,
  type TaskEnactmentAccount,
  type TaskRealizationContext,
} from "@sdlcworks/components/task";
import {
  classifyAwsError,
  mergeAwsEnvironmentAcknowledgements,
  readAwsEnvironmentStatus,
  sha256,
  stateAssociation,
  writeAwsCommandImmutable,
} from "./aws-common";
import { putWorkingMaterials, sweepWorkingMaterials } from "./delivery";
import { listRealizationSlots, readSupervisorTestimonyAcks, realizationAcknowledgements, writeRealizationCommand } from "./supervisor-lane";
import type { AwsEc2Dependencies } from "./index";
import type { AwsEc2AllocationState, AwsEc2Configuration, AwsEc2Credentials, AwsEc2RunState } from "./schemas";

type Context = TaskRealizationContext<AwsEc2Configuration, AwsEc2Credentials, AwsEc2AllocationState, AwsEc2RunState>;
type Account = TaskEnactmentAccount<AwsEc2AllocationState, AwsEc2RunState>;

export const TRANSITION_WAIT_MILLISECONDS = 30_000;

const protectedTags = {
  run: "sdlc:run-digest",
  configuration: "sdlc:configuration-digest",
  archive: "sdlc:archive-sha256",
  tree: "sdlc:tree-sha256",
  token: "sdlc:client-token",
};
const nativeJSON = (value: unknown): JSONValue => JSON.parse(JSON.stringify(value)) as JSONValue;

function account(context: Context, additions: Partial<Account>): Account {
  return {
    version: 1,
    actIdentity: context.actIdentity,
    runId: context.runId,
    allocationState: context.allocationState,
    runState: context.runState,
    providerTestimony: { kind: "silent" },
    environmentStatus: context.environmentStatus,
    retention: null,
    outcome: { kind: "witnessed" },
    ...additions,
  };
}

function standing(state: string, paused: boolean): Exclude<ProviderTestimony, { kind: "silent" }>["standing"] {
  if (state === "pending") return "pending";
  if (state === "running") return "live";
  if (state === "stopped") return paused ? "paused" : "conflict";
  if (state === "stopping" || state === "shutting-down") return "terminal";
  if (state === "terminated" || state === "missing") return "gone";
  return "conflict";
}

export async function readScopedInstance(
  dependencies: AwsEc2Dependencies,
  context: Context,
): Promise<{ kind: "found"; output: any; instance: any } | { kind: "missing"; native: JSONValue } | { kind: "conflict"; native: JSONValue }> {
  const runState = context.runState;
  const allocation = context.allocationState;
  if (!runState) throw taskProviderRefusal("ec2-run-state-required", null);
  let output: any;
  try {
    output = await dependencies.ec2.send(new DescribeInstancesCommand({ InstanceIds: [runState.instanceId] }));
  } catch (error) {
    const code = String((error as { name?: unknown; code?: unknown }).name ?? (error as { code?: unknown }).code ?? "");
    if (/InvalidInstanceID\.NotFound|NotFound/.test(code)) return { kind: "missing", native: nativeJSON({ state: "missing", instanceId: runState.instanceId }) };
    throw classifyAwsError("DescribeInstances", "read", error);
  }
  const instances = (output.Reservations ?? []).flatMap((reservation: any) => reservation.Instances ?? []);
  if (instances.length === 0) return { kind: "missing", native: nativeJSON(output) };
  const instance = instances[0];
  const tags = Object.fromEntries((instance.Tags ?? []).map((tag: any) => [tag.Key, tag.Value]));
  const mappings = instance.BlockDeviceMappings ?? [];
  const attachedMatches = runState.attachedVolumeId === null || mappings.some((mapping: any) => mapping.Ebs?.VolumeId === runState.attachedVolumeId);
  const identity =
    instances.length === 1 &&
    instance.InstanceId === runState.instanceId &&
    instance.ClientToken === runState.clientToken &&
    tags[protectedTags.run] === sha256(context.runId) &&
    tags[protectedTags.configuration] === runState.configurationDigest &&
    tags[protectedTags.archive] === runState.carriage.archiveSha256 &&
    tags[protectedTags.tree] === runState.carriage.treeSha256 &&
    tags[protectedTags.token] === runState.clientToken;
  const retired =
    instance.State?.Name === "terminated" || instance.State?.Name === "shutting-down";
  const allocationMatches =
    !allocation ||
    (instance.ImageId === allocation.image.id &&
      instance.InstanceType === allocation.instanceType.name &&
      instance.SubnetId === allocation.network.subnetId &&
      instance.IamInstanceProfile?.Arn === allocation.instanceProfileArn);
  const exact =
    identity &&
    (retired ||
      (allocationMatches &&
        instance.HibernationOptions?.Configured === true &&
        mappings.some((mapping: any) => mapping.Ebs?.VolumeId === runState.rootVolumeId) &&
        attachedMatches));
  return exact ? { kind: "found", output, instance } : { kind: "conflict", native: nativeJSON(output) };
}

type Acknowledgement = EnvironmentStatusReport["commandAcknowledgements"][number];

async function supervisorAcknowledgements(dependencies: AwsEc2Dependencies, runState: AwsEc2RunState) {
  return realizationAcknowledgements(await readSupervisorTestimonyAcks(dependencies.s3, runState.carriage));
}

async function environment(dependencies: AwsEc2Dependencies, context: Context) {
  const runState = context.runState;
  if (!runState) return context.environmentStatus;
  const supervisor = context.configuration.lifecycle.supervisorLane.mode === "supervisor-lane"
    ? { previous: context.environmentStatus, readAcknowledgements: () => supervisorAcknowledgements(dependencies, runState) }
    : undefined;
  return readAwsEnvironmentStatus(dependencies.s3, runState.carriage, supervisor);
}

const refusalNamed = (error: unknown, name: string) =>
  typeof error === "object" && error !== null && (error as { name?: unknown }).name === name;

async function placeRealizationCommand(
  dependencies: AwsEc2Dependencies,
  carriage: AwsEc2RunState["carriage"],
  counter: number,
  command: Parameters<typeof writeRealizationCommand>[2],
): Promise<{ sequence: number; commandId: string }> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const slots = await listRealizationSlots(dependencies.s3, carriage, counter);
    const own = slots.find((slot) => slot.occupant?.commandId === command.commandId);
    if (own) return { sequence: own.sequence, commandId: command.commandId };
    const last = slots[slots.length - 1];
    if (last?.occupant?.kind === command.kind) return { sequence: last.sequence, commandId: last.occupant.commandId };
    const sequence = (last?.sequence ?? counter) + 1;
    try {
      await writeRealizationCommand(dependencies.s3, carriage, command, sequence);
      return { sequence, commandId: command.commandId };
    } catch (error) {
      if (!refusalNamed(error, "aws-object-content-conflict")) throw error;
    }
  }
  throw taskProviderRefusal("ec2-supervisor-command-slot-contended", { counter, kind: command.kind });
}

async function announce(
  dependencies: AwsEc2Dependencies,
  context: Context,
  kind: "pause" | "resume",
  timeout: number,
) {
  const commandId = sha256(`${kind}\0${context.actIdentity}`);
  const command = kind === "pause" ? { commandId, kind, graceMilliseconds: timeout } : { commandId, kind };
  const placed = await placeRealizationCommand(dependencies, context.runState!.carriage, context.runState!.supervisorCommandSequence, command);
  const runState = { ...context.runState!, supervisorCommandSequence: placed.sequence };
  const deadline = dependencies.now().getTime() + timeout;
  let acknowledgements: Acknowledgement[];
  let acknowledgement: Acknowledgement | undefined;
  for (;;) {
    acknowledgements = await supervisorAcknowledgements(dependencies, runState);
    acknowledgement = acknowledgements.find((ack) => ack.commandId === placed.commandId && ack.command === kind);
    const remaining = deadline - dependencies.now().getTime();
    if (acknowledgement || remaining <= 0) break;
    await dependencies.sleep(Math.min(remaining, context.configuration.lifecycle.providerPollMilliseconds));
    if (dependencies.now().getTime() >= deadline) break;
  }
  return { runState, acknowledgement, acknowledgements };
}

function pausedRetention(context: Context, pausedAt: string): Account["retention"] {
  return {
    kind: "paused",
    expiresAt: new Date(Date.parse(pausedAt) + context.configuration.lifecycle.pausedRetentionSeconds * 1000).toISOString(),
  };
}

export function createObserve(dependencies: AwsEc2Dependencies) {
  return async (context: Context): Promise<Account> => {
    try {
      const scoped = await readScopedInstance(dependencies, context);
      const environmentStatus = await environment(dependencies, context);
      if (scoped.kind === "missing")
        return account(context, { environmentStatus, providerTestimony: { kind: "witnessed", standing: "gone", observedAt: dependencies.now().toISOString(), native: scoped.native } });
      if (scoped.kind === "conflict")
        return account(context, { environmentStatus, providerTestimony: { kind: "witnessed", standing: "conflict", observedAt: dependencies.now().toISOString(), native: scoped.native }, outcome: taskProviderRefusal("ec2-run-scope-conflict", null) });
      const state = String(scoped.instance.State?.Name ?? "unknown");
      const runState = { ...context.runState!, lastProviderState: state as AwsEc2RunState["lastProviderState"] };
      return account(context, { runState, environmentStatus, retention: state === "stopped" && runState.pauseWitnessedAt !== null ? pausedRetention(context, runState.pauseWitnessedAt) : null, providerTestimony: { kind: "witnessed", standing: standing(state, runState.pauseWitnessedAt !== null), observedAt: dependencies.now().toISOString(), native: nativeJSON(scoped.output) } });
    } catch (error) {
      if (typeof error === "object" && error !== null && "kind" in error) return account(context, { outcome: error as any });
      return account(context, { outcome: classifyAwsError("Observe", "read", error) });
    }
  };
}

type PendingTransition = { kind: "pending"; output: any; instance: any };

async function pollState(
  dependencies: AwsEc2Dependencies,
  context: Context,
  wanted: string,
): Promise<Awaited<ReturnType<typeof readScopedInstance>> | PendingTransition> {
  const deadline = dependencies.now().getTime() + TRANSITION_WAIT_MILLISECONDS;
  for (;;) {
    const scoped = await readScopedInstance(dependencies, context);
    if (scoped.kind !== "found") return scoped;
    if (scoped.instance.State?.Name === wanted) return scoped;
    const remaining = deadline - dependencies.now().getTime();
    if (remaining <= 0) return { ...scoped, kind: "pending" };
    await dependencies.sleep(Math.min(remaining, context.configuration.lifecycle.providerPollMilliseconds));
  }
}

function pendingAccount(
  dependencies: AwsEc2Dependencies,
  context: Context,
  transition: PendingTransition,
  runState: AwsEc2RunState,
  environmentStatus: EnvironmentStatusReport,
): Account {
  return account(context, {
    runState: { ...runState, lastProviderState: transition.instance.State?.Name as AwsEc2RunState["lastProviderState"] },
    environmentStatus,
    providerTestimony: { kind: "witnessed", standing: "pending", observedAt: dependencies.now().toISOString(), native: nativeJSON(transition.output) },
  });
}

export function createPause(dependencies: AwsEc2Dependencies) {
  return async (context: Context): Promise<Account> => {
    try {
      const scoped = await readScopedInstance(dependencies, context);
      const state = scoped.kind === "found" ? String(scoped.instance.State?.Name ?? "unknown") : "unscoped";
      if (scoped.kind !== "found" || (state !== "running" && state !== "stopping" && state !== "stopped"))
        return account(context, { outcome: taskProviderRefusal("ec2-pause-state-invalid", scoped.kind === "found" ? nativeJSON(scoped.output) : scoped.native) });
      if (state !== "running") {
        const stopped = await pollState(dependencies, context, "stopped");
        if (stopped.kind === "pending") return pendingAccount(dependencies, context, stopped, context.runState!, context.environmentStatus);
        if (stopped.kind !== "found") return account(context, { outcome: taskProviderRefusal("ec2-hibernation-unwitnessed", stopped.native) });
        const pausedAt = context.runState!.pauseWitnessedAt ?? dependencies.now().toISOString();
        const converged = { ...context.runState!, lastProviderState: "stopped" as const, pauseWitnessedAt: pausedAt };
        return account(context, {
          runState: converged,
          providerTestimony: { kind: "witnessed", standing: "paused", observedAt: dependencies.now().toISOString(), native: nativeJSON({ ...stopped.output, flush: "converged" }) },
          retention: pausedRetention(context, pausedAt),
        });
      }
      let runState = context.runState!;
      let environmentStatus = context.environmentStatus;
      let flush = "not-requested";
      const lane = context.configuration.lifecycle.supervisorLane;
      if (lane.mode === "supervisor-lane") {
        const announcement = await announce(dependencies, context, "pause", lane.ackTimeoutMilliseconds);
        runState = announcement.runState;
        environmentStatus = mergeAwsEnvironmentAcknowledgements(environmentStatus, environmentStatus, announcement.acknowledgements);
        const ack = announcement.acknowledgement;
        if (ack?.outcome === "refused")
          return account(context, { runState, environmentStatus, outcome: taskProviderRefusal("ec2-pause-refused-by-environment", { commandId: ack.commandId, detail: ack.detail }) });
        flush = ack ? "acknowledged" : "unacknowledged";
      }
      const response = await dependencies.ec2.send(new StopInstancesCommand({ InstanceIds: [context.runState!.instanceId], Hibernate: true }));
      if (scoped.instance.HibernationOptions?.Configured !== true || response.StoppingInstances?.[0]?.InstanceId !== context.runState!.instanceId)
        return account(context, { runState, environmentStatus, outcome: taskProviderRefusal("ec2-hibernation-unwitnessed", nativeJSON(response)) });
      const stopped = await pollState(dependencies, context, "stopped");
      if (stopped.kind === "pending") return pendingAccount(dependencies, context, stopped, runState, environmentStatus);
      if (stopped.kind !== "found") return account(context, { runState, environmentStatus, outcome: taskProviderRefusal("ec2-hibernation-unwitnessed", stopped.native) });
      const pausedAt = dependencies.now().toISOString();
      runState = { ...runState, lastProviderState: "stopped", pauseWitnessedAt: pausedAt };
      return account(context, {
        runState,
        environmentStatus,
        providerTestimony: { kind: "witnessed", standing: "paused", observedAt: pausedAt, native: nativeJSON({ ...stopped.output, flush }) },
        retention: pausedRetention(context, pausedAt),
      });
    } catch (error) {
      return account(context, { outcome: typeof error === "object" && error !== null && "kind" in error ? error as any : classifyAwsError("StopInstances", "mutation", error) });
    }
  };
}

export function createResume(dependencies: AwsEc2Dependencies) {
  return async (context: Context): Promise<Account> => {
    try {
      const scoped = await readScopedInstance(dependencies, context);
      const state = scoped.kind === "found" ? String(scoped.instance.State?.Name ?? "unknown") : "unscoped";
      const resumable = state === "stopped" ? context.runState?.pauseWitnessedAt !== null : state === "pending" || state === "running";
      if (scoped.kind !== "found" || !resumable)
        return account(context, { outcome: taskProviderRefusal("ec2-resume-state-invalid", scoped.kind === "found" ? nativeJSON(scoped.output) : scoped.native) });
      const carriage = context.runState!.carriage;
      await putWorkingMaterials(
        dependencies.s3,
        { bucket: carriage.bucket, runPrefix: carriage.runPrefix, maximumObjectBytes: context.configuration.statusCarriage.maximumObjectBytes },
        stateAssociation(carriage),
        context,
      );
      if (state === "stopped") await dependencies.ec2.send(new StartInstancesCommand({ InstanceIds: [context.runState!.instanceId] }));
      const running = await pollState(dependencies, context, "running");
      if (running.kind === "pending") return pendingAccount(dependencies, context, running, context.runState!, context.environmentStatus);
      if (running.kind !== "found") return account(context, { outcome: taskProviderLostAnswer("StartInstances", running.native) });
      let environmentStatus = await environment(dependencies, context);
      let runState = context.runState!;
      const lane = context.configuration.lifecycle.supervisorLane;
      if (lane.mode === "supervisor-lane") {
        const announcement = await announce(dependencies, context, "resume", lane.ackTimeoutMilliseconds);
        runState = announcement.runState;
        environmentStatus = mergeAwsEnvironmentAcknowledgements(environmentStatus, environmentStatus, announcement.acknowledgements);
      }
      return account(context, { runState: { ...runState, lastProviderState: "running", pauseWitnessedAt: null }, environmentStatus, providerTestimony: { kind: "witnessed", standing: "live", observedAt: dependencies.now().toISOString(), native: nativeJSON(running.output) } });
    } catch (error) {
      return account(context, { outcome: typeof error === "object" && error !== null && "kind" in error ? error as any : classifyAwsError("StartInstances", "mutation", error) });
    }
  };
}

async function terminate(dependencies: AwsEc2Dependencies, context: Context) {
  await dependencies.ec2.send(new TerminateInstancesCommand({ InstanceIds: [context.runState!.instanceId] }));
  return pollState(dependencies, context, "terminated");
}

export function createCancel(dependencies: AwsEc2Dependencies) {
  return async (context: Context): Promise<Account> => {
    if (!context.runState) return account(context, { outcome: taskProviderRefusal("ec2-run-state-required", null) });
    try {
      const scoped = await readScopedInstance(dependencies, context);
      if (scoped.kind === "conflict")
        return account(context, { outcome: taskProviderRefusal("ec2-run-scope-conflict", null), providerTestimony: { kind: "witnessed", standing: "conflict", observedAt: dependencies.now().toISOString(), native: scoped.native } });
      let carriage = context.runState.carriage;
      let environmentStatus: EnvironmentStatusReport;
      let terminal;
      const state = scoped.kind === "found" ? scoped.instance.State?.Name : "missing";
      if (state === "missing" || state === "stopped" || state === "shutting-down" || state === "terminated") {
        terminal = state === "stopped" || state === "shutting-down"
          ? await terminate(dependencies, context)
          : scoped;
        environmentStatus = await environment(dependencies, context);
      } else {
        const commandId = sha256(`cancel\0${context.actIdentity}`);
        carriage = await writeAwsCommandImmutable(dependencies.s3, carriage, { version: 1, commandId, command: "cancel", graceMilliseconds: context.configuration.lifecycle.cancelGraceMilliseconds });
        const deadline = dependencies.now().getTime() + context.configuration.lifecycle.cancelGraceMilliseconds;
        const commandContext = { ...context, runState: { ...context.runState, carriage } };
        environmentStatus = await environment(dependencies, commandContext);
        while (!environmentStatus.entryExited && !environmentStatus.commandAcknowledgements.some((item) => item.commandId === commandId) && dependencies.now().getTime() < deadline) {
          await dependencies.sleep(context.configuration.lifecycle.providerPollMilliseconds);
          environmentStatus = await environment(dependencies, commandContext);
        }
        terminal = await terminate(dependencies, context);
      }
      const runState = { ...context.runState, carriage, commandSequence: carriage.lastCommandSequence };
      if (terminal.kind === "pending") return pendingAccount(dependencies, context, terminal, runState, environmentStatus);
      const native = terminal.kind === "found" ? nativeJSON(terminal.output) : terminal.native;
      return account(context, { runState: { ...runState, lastProviderState: terminal.kind === "missing" ? "missing" : "terminated" }, environmentStatus, providerTestimony: { kind: "witnessed", standing: terminal.kind === "conflict" ? "conflict" : terminal.kind === "missing" ? "gone" : "terminal", observedAt: dependencies.now().toISOString(), native }, outcome: terminal.kind === "conflict" ? taskProviderRefusal("ec2-run-scope-conflict", null) : { kind: "witnessed" } });
    } catch (error) {
      return account(context, { outcome: typeof error === "object" && error !== null && "kind" in error ? error as any : classifyAwsError("Cancel", "mutation", error) });
    }
  };
}

export function createRetire(dependencies: AwsEc2Dependencies) {
  return async (context: Context): Promise<Account> => {
    if (!context.runState) return account(context, { outcome: taskProviderRefusal("ec2-run-state-required", null) });
    try {
      const scoped = await readScopedInstance(dependencies, context);
      let terminal: Awaited<ReturnType<typeof pollState>> = scoped;
      if (scoped.kind === "found" && scoped.instance.State?.Name !== "terminated") terminal = await terminate(dependencies, context);
      if (terminal.kind === "conflict") return account(context, { providerTestimony: { kind: "witnessed", standing: "conflict", observedAt: dependencies.now().toISOString(), native: terminal.native }, outcome: taskProviderRefusal("ec2-run-scope-conflict", null) });
      if (terminal.kind === "pending") return pendingAccount(dependencies, context, terminal, context.runState, context.environmentStatus);
      await sweepWorkingMaterials(dependencies.s3, context.runState.carriage);
      const attached = context.configuration.attachedVolume;
      if (context.runState.attachedVolumeOwnership === "run" && context.runState.attachedVolumeId && attached.mode === "create-per-run" && attached.deleteOnRetire) {
        try {
          await dependencies.ec2.send(new DeleteVolumeCommand({ VolumeId: context.runState.attachedVolumeId }));
          await dependencies.ec2.send(new DescribeVolumesCommand({ VolumeIds: [context.runState.attachedVolumeId] }));
          return account(context, { outcome: taskProviderLostAnswer("DeleteVolume", { volumeId: context.runState.attachedVolumeId }) });
        } catch (error) {
          const code = String((error as { name?: unknown; code?: unknown }).name ?? (error as { code?: unknown }).code ?? "");
          if (!/NotFound|InvalidVolume\.NotFound/.test(code)) return account(context, { outcome: classifyAwsError("DeleteVolume", "mutation", error) });
        }
      }
      if ((context.runState.attachedVolumeOwnership === "external" || context.runState.attachedVolumeOwnership === "keyed") && context.runState.attachedVolumeId) {
        const volume = await dependencies.ec2.send(new DescribeVolumesCommand({ VolumeIds: [context.runState.attachedVolumeId] }));
        if (volume.Volumes?.[0]?.State !== "available") return account(context, { outcome: taskProviderRefusal("ec2-existing-volume-not-detached", nativeJSON(volume)) });
      }
      const native = terminal.kind === "found" ? nativeJSON(terminal.output) : terminal.native;
      return account(context, { runState: { ...context.runState, lastProviderState: terminal.kind === "missing" ? "missing" : "terminated" }, providerTestimony: { kind: "witnessed", standing: terminal.kind === "missing" ? "gone" : "terminal", observedAt: dependencies.now().toISOString(), native } });
    } catch (error) {
      return account(context, { outcome: typeof error === "object" && error !== null && "kind" in error ? error as any : classifyAwsError("Retire", "mutation", error) });
    }
  };
}
