import {
  taskProviderLostAnswer,
  taskProviderRefusal,
  type JSONValue,
  type ProviderTestimony,
  type TaskAllocationRetirementHandler,
  type TaskEnactmentAccount,
} from "@sdlcworks/components/task";
import { classifyE2bFailure, type E2bPort, type E2bSandboxFacts } from "./client";
import {
  buildDelivery,
  canonical,
  placeCommand,
  placeDelivery,
  placeWorkingMaterials,
  readEnvironmentStatus,
  sha256,
  startCarriage,
  type E2bContext,
} from "./delivery";
import { machineClassSize } from "./machine-class";
import type { E2bAllocationState, E2bConfiguration, E2bCredentials, E2bRunState } from "./schemas";

export type E2bDependencies = {
  port: E2bPort;
  now(): Date;
  sleep(milliseconds: number): Promise<void>;
  fetchContent(uri: string): Promise<Uint8Array>;
};

type Account = TaskEnactmentAccount<E2bAllocationState, E2bRunState>;
type Witnessed = Exclude<ProviderTestimony, { kind: "silent" }>["standing"];

export const RUN_METADATA = "sdlc-run-digest";
export const CONFIGURATION_METADATA = "sdlc-configuration-digest";

export const retireAllocations: TaskAllocationRetirementHandler<E2bConfiguration, E2bCredentials, E2bAllocationState> = async ({ actIdentity, allocationState }) =>
  ({ version: 1, actIdentity, allocationState, retired: [], remaining: [], outcome: { kind: "witnessed" } });

const isOutcome = (error: unknown): error is Account["outcome"] =>
  typeof error === "object" && error !== null && "kind" in error && ((error as any).kind === "refusal" || (error as any).kind === "lost-answer");

function account(context: E2bContext, additions: Partial<Account>): Account {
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

function failed(context: E2bContext, operation: string, error: unknown): Account {
  if (isOutcome(error)) return account(context, { outcome: error });
  const failure = classifyE2bFailure(error);
  if (failure.kind === "refused") return account(context, { outcome: taskProviderRefusal(failure.reason, { operation, ...failure.detail }) });
  return account(context, { outcome: taskProviderLostAnswer(operation, failure.detail) });
}

export const nativeFacts = (facts: E2bSandboxFacts | null): JSONValue =>
  facts === null ? { state: "missing" } : JSON.parse(canonical(facts)) as JSONValue;

function witnessed(dependencies: E2bDependencies, standing: Witnessed, native: JSONValue): ProviderTestimony {
  return { kind: "witnessed", standing, observedAt: dependencies.now().toISOString(), native };
}

function retention(context: E2bContext, pausedAt: string): Account["retention"] {
  return { kind: "paused", expiresAt: new Date(Date.parse(pausedAt) + context.configuration.lifecycle.pausedRetentionSeconds * 1000).toISOString() };
}

const runDigestOf = (runId: string) => sha256(`sdlc-task-e2b-v1\0${runId}`);

function scoped(context: E2bContext, facts: E2bSandboxFacts): boolean {
  const runState = context.runState!;
  return facts.sandboxId === runState.sandboxId &&
    facts.templateId === runState.templateId &&
    facts.metadata[RUN_METADATA] === runState.runDigest &&
    facts.metadata[CONFIGURATION_METADATA] === runState.configurationDigest;
}

async function toleratedStatus(dependencies: E2bDependencies, context: E2bContext, sandboxId: string): Promise<Account["environmentStatus"]> {
  try {
    return await readEnvironmentStatus(dependencies.port, context, sandboxId);
  } catch (error) {
    if (isOutcome(error)) throw error;
    return context.environmentStatus;
  }
}

async function scopedFacts(dependencies: E2bDependencies, context: E2bContext): Promise<{ kind: "found"; facts: E2bSandboxFacts } | { kind: "missing" } | { kind: "conflict"; facts: E2bSandboxFacts }> {
  const facts = await dependencies.port.info(context.runState!.sandboxId);
  if (facts === null) return { kind: "missing" };
  return scoped(context, facts) ? { kind: "found", facts } : { kind: "conflict", facts };
}

export function createLaunch(dependencies: E2bDependencies) {
  return async (context: E2bContext): Promise<Account> => {
    const allocation = context.allocationState;
    if (!allocation) return account(context, { outcome: taskProviderRefusal("e2b-allocation-state-required", null) });
    try {
      const machineClass = machineClassSize(context.configuration, context.definition.meta.computeConstraints);
      if (machineClass.kind === "refusal") return account(context, { outcome: machineClass.refusal });
      const delivery = await buildDelivery(context, dependencies.fetchContent);
      const runDigest = runDigestOf(context.runId);
      const metadata = { [RUN_METADATA]: runDigest, [CONFIGURATION_METADATA]: allocation.configurationDigest };
      const timeoutMs = context.configuration.sandbox.liveTimeoutSeconds * 1000;
      let sandboxId = context.runState?.sandboxId ?? null;
      if (sandboxId === null) {
        const existing = await dependencies.port.find(metadata);
        if (existing.length > 1)
          return account(context, { providerTestimony: witnessed(dependencies, "conflict", existing.map(nativeFacts)), outcome: taskProviderRefusal("e2b-launch-identity-conflict", null) });
        sandboxId = existing[0]?.sandboxId ?? await dependencies.port.create({
          template: allocation.template.templateId,
          idempotencyKey: runDigest,
          metadata,
          timeoutMs,
          pausedRetentionMs: context.configuration.lifecycle.pausedRetentionSeconds * 1000,
          size: machineClass.size,
        });
      }
      let facts = await dependencies.port.info(sandboxId);
      if (facts === null) return account(context, { outcome: taskProviderLostAnswer("CreateSandbox", { sandboxId }) });
      if (facts.templateId !== allocation.template.templateId || facts.metadata[RUN_METADATA] !== runDigest || facts.metadata[CONFIGURATION_METADATA] !== allocation.configurationDigest)
        return account(context, { providerTestimony: witnessed(dependencies, "conflict", nativeFacts(facts)), outcome: taskProviderRefusal("e2b-launch-identity-conflict", null) });
      if (facts.state === "paused") {
        await dependencies.port.resume(sandboxId, timeoutMs);
        facts = await dependencies.port.info(sandboxId);
        if (facts?.state !== "running") return account(context, { outcome: taskProviderLostAnswer("ResumeSandbox", { sandboxId }) });
      }
      await placeDelivery(dependencies.port, context, sandboxId, delivery);
      await dependencies.port.setTimeout(sandboxId, timeoutMs);
      await startCarriage(dependencies.port, context, sandboxId);
      const materialsActDigest = await placeWorkingMaterials(dependencies.port, context, sandboxId);
      const runState: E2bRunState = {
        version: 1,
        configurationDigest: allocation.configurationDigest,
        runDigest,
        sandboxId,
        templateId: facts.templateId,
        deliveryDigest: delivery.digest,
        lastProviderState: "running",
        pauseWitnessedAt: null,
        commandSequence: context.runState?.commandSequence ?? 0,
        materialsActDigest,
      };
      const environmentStatus = await toleratedStatus(dependencies, { ...context, runState }, sandboxId);
      return account(context, { runState, environmentStatus, providerTestimony: witnessed(dependencies, "live", nativeFacts(facts)) });
    } catch (error) {
      return failed(context, "Launch", error);
    }
  };
}

export function createObserve(dependencies: E2bDependencies) {
  return async (context: E2bContext): Promise<Account> => {
    if (!context.runState) return account(context, { outcome: taskProviderRefusal("e2b-run-state-required", null) });
    try {
      const found = await scopedFacts(dependencies, context);
      if (found.kind === "missing")
        return account(context, { runState: { ...context.runState, lastProviderState: "missing" }, providerTestimony: witnessed(dependencies, "gone", nativeFacts(null)) });
      if (found.kind === "conflict")
        return account(context, { providerTestimony: witnessed(dependencies, "conflict", nativeFacts(found.facts)), outcome: taskProviderRefusal("e2b-run-scope-conflict", null) });
      const runState = context.runState;
      const timeoutMs = context.configuration.sandbox.liveTimeoutSeconds * 1000;
      if (found.facts.state === "paused" && runState.pauseWitnessedAt !== null)
        return account(context, { runState: { ...runState, lastProviderState: "paused" }, retention: retention(context, runState.pauseWitnessedAt), providerTestimony: witnessed(dependencies, "paused", nativeFacts(found.facts)) });
      let facts = found.facts;
      if (facts.state === "paused") {
        await dependencies.port.resume(runState.sandboxId, timeoutMs);
        const resumed = await dependencies.port.info(runState.sandboxId);
        if (resumed?.state !== "running") return account(context, { outcome: taskProviderLostAnswer("ResumeSandbox", { sandboxId: runState.sandboxId }) });
        facts = resumed;
      } else {
        await dependencies.port.setTimeout(runState.sandboxId, timeoutMs);
      }
      if (context.environmentStatus.entryExited === null) await startCarriage(dependencies.port, context, runState.sandboxId);
      const environmentStatus = await readEnvironmentStatus(dependencies.port, context, runState.sandboxId);
      return account(context, { runState: { ...runState, lastProviderState: "running" }, environmentStatus, providerTestimony: witnessed(dependencies, "live", nativeFacts(facts)) });
    } catch (error) {
      return failed(context, "Observe", error);
    }
  };
}

export function createPause(dependencies: E2bDependencies) {
  return async (context: E2bContext): Promise<Account> => {
    if (!context.runState) return account(context, { outcome: taskProviderRefusal("e2b-run-state-required", null) });
    try {
      const found = await scopedFacts(dependencies, context);
      if (found.kind !== "found")
        return account(context, { outcome: taskProviderRefusal("e2b-pause-state-invalid", found.kind === "conflict" ? nativeFacts(found.facts) : nativeFacts(null)) });
      let environmentStatus = context.environmentStatus;
      if (found.facts.state === "running") {
        environmentStatus = await readEnvironmentStatus(dependencies.port, context, context.runState.sandboxId);
        await dependencies.port.pause(context.runState.sandboxId);
      }
      const paused = await dependencies.port.info(context.runState.sandboxId);
      if (paused?.state !== "paused") return account(context, { outcome: taskProviderRefusal("e2b-pause-unwitnessed", nativeFacts(paused)) });
      const pausedAt = context.runState.pauseWitnessedAt ?? dependencies.now().toISOString();
      return account(context, {
        runState: { ...context.runState, lastProviderState: "paused", pauseWitnessedAt: pausedAt },
        environmentStatus,
        retention: retention(context, pausedAt),
        providerTestimony: witnessed(dependencies, "paused", nativeFacts(paused)),
      });
    } catch (error) {
      return failed(context, "PauseSandbox", error);
    }
  };
}

export function createResume(dependencies: E2bDependencies) {
  return async (context: E2bContext): Promise<Account> => {
    if (!context.runState) return account(context, { outcome: taskProviderRefusal("e2b-run-state-required", null) });
    try {
      const found = await scopedFacts(dependencies, context);
      if (found.kind !== "found")
        return account(context, { outcome: taskProviderRefusal("e2b-resume-state-invalid", found.kind === "conflict" ? nativeFacts(found.facts) : nativeFacts(null)) });
      const sandboxId = context.runState.sandboxId;
      const timeoutMs = context.configuration.sandbox.liveTimeoutSeconds * 1000;
      if (found.facts.state === "paused") await dependencies.port.resume(sandboxId, timeoutMs);
      const running = await dependencies.port.info(sandboxId);
      if (running?.state !== "running") return account(context, { outcome: taskProviderLostAnswer("ResumeSandbox", { sandboxId }) });
      await dependencies.port.setTimeout(sandboxId, timeoutMs);
      await startCarriage(dependencies.port, context, sandboxId);
      const materialsActDigest = await placeWorkingMaterials(dependencies.port, context, sandboxId);
      const environmentStatus = await toleratedStatus(dependencies, context, sandboxId);
      return account(context, {
        runState: { ...context.runState, lastProviderState: "running", pauseWitnessedAt: null, materialsActDigest },
        environmentStatus,
        providerTestimony: witnessed(dependencies, "live", nativeFacts(running)),
      });
    } catch (error) {
      return failed(context, "ResumeSandbox", error);
    }
  };
}

async function kill(dependencies: E2bDependencies, context: E2bContext): Promise<Account> {
  const runState = context.runState!;
  await dependencies.port.kill(runState.sandboxId);
  const after = await dependencies.port.info(runState.sandboxId);
  if (after !== null) return account(context, { outcome: taskProviderLostAnswer("KillSandbox", { sandboxId: runState.sandboxId }) });
  return account(context, { runState: { ...runState, lastProviderState: "killed" }, providerTestimony: witnessed(dependencies, "gone", nativeFacts(null)) });
}

export function createCancel(dependencies: E2bDependencies) {
  return async (context: E2bContext): Promise<Account> => {
    if (!context.runState) return account(context, { outcome: taskProviderRefusal("e2b-run-state-required", null) });
    try {
      const found = await scopedFacts(dependencies, context);
      if (found.kind === "conflict")
        return account(context, { providerTestimony: witnessed(dependencies, "conflict", nativeFacts(found.facts)), outcome: taskProviderRefusal("e2b-run-scope-conflict", null) });
      if (found.kind === "missing")
        return account(context, { runState: { ...context.runState, lastProviderState: "missing" }, providerTestimony: witnessed(dependencies, "gone", nativeFacts(null)) });
      let environmentStatus = context.environmentStatus;
      let commandSequence = context.runState.commandSequence;
      if (found.facts.state === "running") {
        const commandId = sha256(`cancel\0${context.actIdentity}`);
        const grace = context.configuration.lifecycle.cancelGraceMilliseconds;
        commandSequence = await placeCommand(dependencies.port, context, context.runState.sandboxId, { commandId, command: "cancel", graceMilliseconds: grace });
        const deadline = dependencies.now().getTime() + grace;
        environmentStatus = await readEnvironmentStatus(dependencies.port, context, context.runState.sandboxId);
        while (!environmentStatus.entryExited && dependencies.now().getTime() < deadline) {
          await dependencies.sleep(context.configuration.lifecycle.providerPollMilliseconds);
          environmentStatus = await readEnvironmentStatus(dependencies.port, context, context.runState.sandboxId);
        }
      }
      const killed = await kill(dependencies, { ...context, runState: { ...context.runState, commandSequence } });
      return { ...killed, environmentStatus };
    } catch (error) {
      return failed(context, "Cancel", error);
    }
  };
}

export function createRetire(dependencies: E2bDependencies) {
  return async (context: E2bContext): Promise<Account> => {
    if (!context.runState) return account(context, { outcome: taskProviderRefusal("e2b-run-state-required", null) });
    try {
      const found = await scopedFacts(dependencies, context);
      if (found.kind === "conflict")
        return account(context, { providerTestimony: witnessed(dependencies, "conflict", nativeFacts(found.facts)), outcome: taskProviderRefusal("e2b-run-scope-conflict", null) });
      if (found.kind === "missing")
        return account(context, { runState: { ...context.runState, lastProviderState: "missing" }, providerTestimony: witnessed(dependencies, "gone", nativeFacts(null)) });
      return await kill(dependencies, context);
    } catch (error) {
      return failed(context, "Retire", error);
    }
  };
}

export function createProvisionAllocations(dependencies: E2bDependencies) {
  return async (context: E2bContext): Promise<Account> => {
    try {
      const template = await dependencies.port.template(context.configuration.template.name);
      if (template === null) return account(context, { outcome: taskProviderRefusal("e2b-template-not-found", { name: context.configuration.template.name }) });
      if (template.buildStatus !== "ready" || !template.buildId || !template.cpuCount || !template.memoryMB || template.diskSizeMB === null || !template.envdVersion)
        return account(context, { outcome: taskProviderRefusal("e2b-template-not-ready", JSON.parse(canonical(template)) as JSONValue) });
      const allocationState: E2bAllocationState = {
        version: 1,
        configurationDigest: sha256(canonical(context.configuration)),
        template: { templateId: template.templateId, name: context.configuration.template.name, buildId: template.buildId, envdVersion: template.envdVersion },
        qualifiedConstraints: {
          os: "linux",
          architecture: "x86_64",
          vcpus: template.cpuCount,
          memoryMiB: template.memoryMB,
          workspaceGiB: Math.floor(template.diskSizeMB / 1024),
          gpu: false,
        },
      };
      return account(context, { allocationState, providerTestimony: witnessed(dependencies, "live", JSON.parse(canonical(template)) as JSONValue) });
    } catch (error) {
      return failed(context, "ReadTemplate", error);
    }
  };
}
