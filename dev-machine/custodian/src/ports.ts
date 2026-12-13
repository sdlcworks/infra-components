import type { Command, SealedEnvelope, SupervisorTestimony } from "../../../ade-compositions/t3-code/supervisor/protocol.ts";
import type { MachineRegistration } from "../../access-broker/src/machines.ts";
import type {
  Allocation, CognitionUsageFact, CompositionRelease, CustodianState, Demand, LaneAddress, MachineIdentity,
  MemberAct, OpenAndDispatchInput, Outcome, Presence, RetireSignal, RetirementCause, SeatConveyance, SeatObservation,
  SpanView, SuspensionBasis,
} from "./model.ts";

export interface EntitlementReader {
  approvedAllocations(): Promise<Allocation[]>;
  withdrawnPrincipals(identity?: MachineIdentity): Promise<string[]>;
}
export interface MemberActSource {
  pending(): Promise<MemberAct[]>;
  acknowledge(actId: string, outcome: Outcome): Promise<void>;
}
export interface CompositionSource {
  current(): Promise<CompositionRelease>;
}
export interface TaskCustody {
  listSpans(machineKey: string, identity?: MachineIdentity): Promise<SpanView[]>;
  openAndDispatch(input: OpenAndDispatchInput, context?: { allocation: Allocation; act: MemberAct }): Promise<SpanView>;
  suspend(taskId: string, basis: SuspensionBasis): Promise<void>;
  renewAndResume(taskId: string, demand: Demand, grantSeconds: number, act?: MemberAct): Promise<void>;
  resume(taskId: string, act?: MemberAct): Promise<void>;
  retire(taskId: string, cause: RetirementCause, act?: MemberAct): Promise<void>;
}
export interface RunAddressSource {
  laneAddress(taskId: string): Promise<LaneAddress | null>;
}
export interface LaneClient {
  readTestimony(address: LaneAddress): Promise<SupervisorTestimony | null>;
  sendCommand(address: LaneAddress, command: Command): Promise<void>;
  takePairing(address: LaneAddress, commandId: string): Promise<Uint8Array | null>;
}
export interface BrokerRegistrar {
  put(registration: MachineRegistration): Promise<void>;
  remove(machineName: string): Promise<void>;
}
export interface PresencePublisher {
  publish(presence: Presence): Promise<void>;
}
export interface PairingConveyor {
  deliver(delivery: { sessionRef: string; conductionId: string; envelope: SealedEnvelope; expiresAt: string }): Promise<void>;
}
export interface UsageAttestor {
  attest(fact: CognitionUsageFact): Promise<void>;
}
export interface CustodyWatcher {
  retireSignals(identity: MachineIdentity, taskId: string): Promise<RetireSignal[]>;
}
export interface CodeHostFacetSource {
  fetch(input: {
    conductionId: string;
    environmentPublicKey: string;
    commandId: string;
    principalId?: string;
    observedExpiredAt?: string;
  }): Promise<{ sealed: SealedEnvelope; expiresAt: string }>;
}
export interface CognitionFacetSource {
  fetch(input: { conductionId: string; environmentPublicKey: string; commandId: string }): Promise<{ sealed: SealedEnvelope }>;
}
export interface SeatConveyanceSource {
  pending(): Promise<SeatConveyance[]>;
}
export interface SeatObserver {
  observe(seatId: string, observation: SeatObservation): Promise<void>;
}
export interface Clock {
  now(): number;
  sleep?(milliseconds: number): Promise<void>;
}
export interface StateStore {
  read(): Promise<CustodianState>;
  write(state: CustodianState): Promise<void>;
}
export type Ports = {
  entitlement: EntitlementReader;
  acts: MemberActSource;
  composition: CompositionSource;
  tasks: TaskCustody;
  runAddresses: RunAddressSource;
  lane: LaneClient;
  broker: BrokerRegistrar;
  presence: PresencePublisher;
  pairing: PairingConveyor;
  usage: UsageAttestor;
  custody: CustodyWatcher;
  codeHost: CodeHostFacetSource;
  cognition: CognitionFacetSource;
  seats: SeatConveyanceSource;
  seatObserver: SeatObserver;
  clock: Clock;
  state: StateStore;
};

export class PortUnwired extends Error {
  constructor(readonlyPorts: readonly string[] | string) {
    super("PortUnwired: " + (typeof readonlyPorts === "string" ? readonlyPorts : readonlyPorts.join(", ")));
    this.name = "PortUnwired";
  }
}

export class PortRefusal extends Error {
  readonly retryable = false;

  readonly kind: string;

  constructor(kind: string) {
    super(kind);
    this.kind = kind;
    this.name = "PortRefusal";
  }
}

export class PortTransportFault extends Error {
  readonly retryable = true;

  readonly status?: number;

  constructor(status?: number) {
    super("platform-transport-fault" + (status === undefined ? "" : ":" + status));
    this.status = status;
    this.name = "PortTransportFault";
  }
}
