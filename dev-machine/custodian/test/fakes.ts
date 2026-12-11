import { generateEnvironmentKey } from "../../../ade-compositions/t3-code/supervisor/pairing/seal.ts";
import type { Command, SupervisorTestimony } from "../../../ade-compositions/t3-code/supervisor/protocol.ts";
import type { MachineRegistration } from "../../access-broker/src/machines.ts";
import { emptyState } from "../src/model.ts";
import type {
  Allocation, CognitionUsageFact, CompositionRelease, LaneAddress, MemberAct, Outcome, Presence, SeatCommand, SeatObservation,
  SpanView, World,
} from "../src/model.ts";
import { machineKey, reservationKey } from "../src/names.ts";
import { PortRefusal, type PairingConveyor, type Ports } from "../src/ports.ts";

export const now = Date.parse("2026-11-30T12:00:00Z");
export const at = new Date(now).toISOString();
export const identity = { organizationId: "org", projectId: "project", principalId: "principal" };
export const key = machineKey("org", "project", "principal");
export const address = { bucket: "machine-carriage", runPrefix: "carriage/run" };
export const listen = { host: "10.0.1.5", adePort: 6768, relayPort: 6769 };
export const allocation: Allocation = {
  ...identity, allocationId: "allocation", projectName: "project-name", branchName: "main",
  configuration: {
    power_policy: {
      rest_horizon_seconds: 900, span_ceiling_seconds: 7200, dormancy_retention_seconds: 86400, witness_horizon_seconds: 60,
    },
  },
};
export const release: CompositionRelease = {
  releaseId: "new-release", definitionPath: "ade-compositions/t3-code", snapshotDigest: "snapshot",
  snapshotLocator: "locator", closureIdentity: "closure",
};

export const pairingRecipient = generateEnvironmentKey();

export function act(kind: MemberAct["kind"], actId: string = kind): MemberAct {
  return {
    ...identity, kind, actId, at, sessionRef: "session-for-" + actId,
    ...(kind === "pairing" && { recipientPublicKey: pairingRecipient.publicKey }),
  };
}

export function span(state: SpanView["state"], overrides: Partial<SpanView> = {}): SpanView {
  return {
    reservationKey: reservationKey(key, 1), taskId: "task-1", spanIndex: 1, state,
    terminalClass: state === "terminal" ? "cancelled" : null,
    horizonRemainingSeconds: 300, composition: release, executingSince: at, ...overrides,
  };
}

export function testimony(overrides: Partial<SupervisorTestimony> = {}): SupervisorTestimony {
  const signal = { state: "inactive" as const, reason: "idle", lastActivityAt: at };
  return {
    version: 1, sequence: 1, reportedAt: at, bootId: "boot",
    readiness: { state: "ready", ade: { kind: "t3-code", version: "0.1.13" }, listen },
    activity: { orchestration: signal, terminal: signal, whole: "idle", idleSince: at },
    restElection: null, pairing: [], cognition: { observability: "per-instance", instances: [] },
    acknowledgements: [], ...overrides,
  };
}

export function world(overrides: Partial<World> = {}, machine: Partial<World["machines"][string]> = {}): World {
  const allocations = overrides.allocations ?? [structuredClone(allocation)];
  return {
    nowMs: now, allocations, withdrawnPrincipals: [], acts: [], composition: release,
    machines: {
      [key]: {
        allocation: allocations[0] ?? null, identity, spans: [], address, testimony: null,
        testimonyAgeSeconds: null, lastAddress: null, ...machine,
      },
    },
    retireSignals: [], state: emptyState(), ...overrides,
  };
}

export function fakes(view = world()) {
  let persisted = structuredClone(view.state);
  const calls: unknown[][] = [];
  const registrations: MachineRegistration[] = [];
  const published: Presence[] = [];
  const facts: CognitionUsageFact[] = [];
  const commands: Array<Command | SeatCommand> = [];
  const observations: SeatObservation[] = [];
  const acknowledgements: Array<{ actId: string; outcome: Outcome }> = [];
  const delivered: Array<Parameters<PairingConveyor["deliver"]>[0]> = [];
  const pairing = new Map<string, Uint8Array>();
  const ports: Ports = {
    entitlement: {
      async approvedAllocations() { return view.allocations; },
      async withdrawnPrincipals() { return view.withdrawnPrincipals; },
    },
    acts: {
      async pending() { return view.acts; },
      async acknowledge(actId, outcome) { acknowledgements.push({ actId, outcome }); },
    },
    composition: { async current() { return view.composition; } },
    tasks: {
      async listSpans(machineKey) { return view.machines[machineKey]?.spans ?? []; },
      async openAndDispatch(input) {
        calls.push(["open", input]);
        const ordinal = Number(input.reservationKey.split(":").at(-1));
        const opened = span("dispatched", {
          taskId: "task-" + ordinal, reservationKey: input.reservationKey, spanIndex: ordinal,
          composition: input.composition,
        });
        const spans = view.machines[key].spans;
        const existing = spans.find(row => row.reservationKey === input.reservationKey);
        if (existing) return existing;
        spans.push(opened);
        return opened;
      },
      async suspend(taskId, basis) { calls.push(["suspend", taskId, basis]); },
      async resume(taskId) { calls.push(["resume", taskId]); },
      async renewAndResume(taskId, demand, grant) { calls.push(["renew", taskId, demand, grant]); },
      async retire(taskId, cause) {
        calls.push(["retire", taskId, cause]);
        const current = view.machines[key].spans.find(row => row.taskId === taskId);
        if (current) current.state = "terminal";
      },
    },
    runAddresses: {
      async laneAddress(taskId) {
        return Object.values(view.machines).find(machine => machine.spans.some(span => span.taskId === taskId))?.address ?? null;
      },
    },
    lane: {
      async readTestimony(lane: LaneAddress) {
        return Object.values(view.machines).find(machine => machine.address === lane)?.testimony ?? null;
      },
      async sendCommand(_address, command) { commands.push(command); },
      async takePairing(_address, commandId) {
        const value = pairing.get(commandId) ?? null;
        pairing.delete(commandId);
        return value;
      },
    },
    broker: {
      async put(registration) { registrations.push(registration); },
      async remove(machineName) { calls.push(["remove", machineName]); },
    },
    presence: { async publish(presence) { published.push(presence); } },
    pairing: { async deliver(delivery) { delivered.push(delivery); } },
    usage: { async attest(fact) { facts.push(fact); } },
    custody: { async retireSignals() { return view.retireSignals; } },
    codeHost: { async fetch() { throw new PortRefusal("connection-absent"); } },
    cognition: { async fetch() { throw new PortRefusal("provided_cognition_not_elected"); } },
    seats: { async pending() { return view.seats ?? []; } },
    seatObserver: { async observe(_seatId, observation) { observations.push(observation); } },
    clock: { now: () => view.nowMs },
    state: {
      async read() { return structuredClone(persisted); },
      async write(state) { persisted = structuredClone(state); },
    },
  };
  return { ports, calls, registrations, published, facts, commands, observations, acknowledgements, delivered, pairing };
}
