import type {
  CodeHostWitness, Command, ConfirmedSeatRoot, SeatCommand, SeatRefusal as GuestSeatRefusal, SeatStage, SeatWitness, SupervisorTestimony, Tokens,
} from "../../../ade-compositions/t3-code/supervisor/protocol.ts";

export type { ConfirmedSeatRoot, SeatCommand, SeatStage, SeatWitness };
import type { MachineRegistration } from "../../access-broker/src/machines.ts";
import type { CONFIDENTIAL_INPUT_COGNITION } from "./constants.ts";

export type MachineIdentity = { organizationId: string; projectId: string; principalId: string; machineReservation?: string };
export type Allocation = MachineIdentity & {
  allocationId: string;
  projectName: string;
  branchName: string;
  configuration: Record<string, unknown>;
  admittedPrincipalIds?: string[];
};
export type MemberAct = MachineIdentity & {
  actId: string;
  kind: "arrival" | "start" | "upgrade" | "retire" | "pairing";
  sessionRef: string;
  recipientPublicKey?: string;
  at: string;
};
export type CompositionRelease = {
  releaseId: string;
  definitionPath: string;
  snapshotDigest: string;
  snapshotLocator: string;
  closureIdentity: string;
};
export type SpanView = {
  reservationKey: string;
  taskId: string;
  spanIndex: number;
  state: "reserved" | "dispatched" | "provisioning" | "executing" | "suspended" | "disrupted" | "terminal";
  terminalClass: string | null;
  horizonRemainingSeconds: number | null;
  composition: CompositionRelease | null;
  executingSince: string | null;
};
export type LaneAddress = { bucket: string; runPrefix: string };
export type RetireSignal = { specification: string; provider: string; withdrawnRevision: string };
export type Standing = Exclude<MachineRegistration["standing"], "not-summoned">;
export type PrivateAddress = NonNullable<MachineRegistration["private"]>;

export type Outcome = { kind: "served" } | { kind: "refused"; name: string };
export type Demand = { kind: string; coordinate: string };
export type SuspensionBasis = "rest-election" | "witness-lapse";
export type RetirementCause = "member-act" | "entitlement-withdrawn" | "upgrade";
export type OpenAndDispatchInput = {
  reservationKey: string;
  continuationOf: string | null;
  composition: CompositionRelease;
  inputAssignment: Record<string, string | number | boolean>;
  confidentialInputNames: [typeof CONFIDENTIAL_INPUT_COGNITION];
  recoveryGrade: "resumable";
};
export type Presence = {
  conductionId: string;
  machineName: string;
  machineKey: string;
  standing: Standing;
  brokerAddress: string;
  pairingStanding: "none" | "pending" | "minted";
  wakingProgress: "provisioning" | "booting" | "upgrading" | "ready" | null;
};
export type CognitionUsageFact = {
  organizationId: string;
  projectId: string;
  provider: { specification: "provided_cognition"; provider: string };
  modelGroup: string | null;
  modelIdentity: string | null;
  machineTaskSpan: string;
  memberPrincipalId: string;
  instanceId: string;
  witness: "ade-resident-supervisor";
  observedAt: string;
  watermark: number;
  factors: { requests: number; tokens: Tokens | null };
};

export type AttestedSample = { watermark: number; requests: number; tokens: Tokens | null };
export type PairingDemand = {
  commandId: string;
  laneTaskId: string;
  startedAt: number;
  sent?: boolean;
};
export type PairingCleanup = { commandId: string; laneTaskId: string };

export type CodeHostDelivery = {
  commandId: string;
  sentAt: number;
  expiresAt: string | null;
  checkedAt?: number;
  status?: "solo" | "shared" | "departed";
  retired?: "withdrawn" | "expired";
};

export type CognitionDelivery = { commandId: string; sentAt: number; refused?: string };

export type SeatSelectionRoot = {
  path: string; provider: "github"; owner: string; repository: string; trackedBranch: string; revision: string;
};
export type SeatConveyance = {
  seatId: string;
  epoch: number;
  workspaceId: string;
  principalId: string;
  machineReservation: string;
  organizationId?: string;
  projectName?: string;
  platformUrl?: string;
  selection: { workspaceId: string; branchName: string; title?: string; preparationIdentity: string; roots: SeatSelectionRoot[] };
};
export type SeatRefusal = GuestSeatRefusal | "machine-unavailable" | "machine-upgrade-required";
export type SeatObservation = {
  seatId: string;
  epoch: number;
  conductionId: string;
  stage: SeatStage;
  at: string;
  refusal?: SeatRefusal;
  coordinate?: string;
  roots?: ConfirmedSeatRoot[];
};
export type SeatRecord = {
  epoch: number; machineKey: string; taskId: string; environmentPublicKey?: string; observed?: SeatStage; settled?: true;
};

export type CustodianState = {
  attested: Record<string, AttestedSample>;
  pendingUsage: Record<string, { sample: AttestedSample; fact: CognitionUsageFact }>;
  pairing: Record<string, PairingDemand>;
  pairingCleanup: Record<string, PairingCleanup>;
  lastAddress: Record<string, PrivateAddress>;
  registrations: Record<string, { registration: MachineRegistration & { epoch: number }; removed?: true }>;
  machines: Record<string, MachineIdentity>;
  retired: Record<string, { epoch: string; since: number; removed?: boolean }>;
  presence: Record<string, Presence>;
  outcomes: Record<string, { outcome: Outcome; acknowledged: boolean }>;
  sentCommands: Record<string, true>;
  codeHost: Record<string, CodeHostDelivery>;
  cognition: Record<string, CognitionDelivery>;
  upgrades: Record<string, { actId: string; predecessor: string; input: OpenAndDispatchInput }>;
  seats: Record<string, SeatRecord>;
};

export function emptyState(): CustodianState {
  return {
    attested: {}, pendingUsage: {}, pairing: {}, pairingCleanup: {}, lastAddress: {}, registrations: {}, machines: {}, retired: {},
    presence: {}, outcomes: {}, sentCommands: {}, codeHost: {}, cognition: {}, upgrades: {}, seats: {},
  };
}

export type SpanWitness = { span: SpanView; testimony: SupervisorTestimony };
export type MachineView = {
  allocation: Allocation | null;
  identity?: MachineIdentity;
  spans: SpanView[];
  address: LaneAddress | null;
  testimony: SupervisorTestimony | null;
  testimonyAgeSeconds: number | null;
  lastAddress: PrivateAddress | null;
  priorWitnesses?: SpanWitness[];
  withdrawn?: boolean;
  retireSignals?: RetireSignal[];
};
export type World = {
  nowMs: number;
  allocations: Allocation[];
  withdrawnPrincipals: string[];
  acts: MemberAct[];
  composition: CompositionRelease;
  machines: Record<string, MachineView>;
  retireSignals: RetireSignal[];
  state: CustodianState;
  upgradeEnabled?: boolean;
  brokerAddress?: string;
  brokerMachineDomain?: string;
  seats?: SeatConveyance[];
  seatsUnavailable?: string;
};

export type Action = { machineKey: string } & (
  | { kind: "OpenAndDispatch"; input: OpenAndDispatchInput; act: MemberAct; allocation: Allocation; upgradeFrom?: string }
  | { kind: "Suspend"; taskId: string; basis: SuspensionBasis }
  | { kind: "Resume"; taskId: string; act: MemberAct }
  | { kind: "RenewAndResume"; taskId: string; demand: Demand; grantSeconds: number; act: MemberAct }
  | { kind: "Retire"; taskId: string; cause: RetirementCause; act?: MemberAct; successor?: OpenAndDispatchInput }
  | { kind: "ClearUpgrade" }
  | { kind: "AckAct"; actId: string; outcome: Outcome }
  | { kind: "Pairing"; act: MemberAct; laneTaskId: string; address: LaneAddress }
  | { kind: "DiscardPairing"; actId: string }
  | { kind: "DrainPairing"; actId: string; cleanup: PairingCleanup }
  | { kind: "ObserveRetired"; epoch: string; since: number }
  | { kind: "Register"; registration: Omit<MachineRegistration, "epoch"> }
  | { kind: "RemoveRegistration"; machineName: string }
  | { kind: "PublishPresence"; presence: Presence; projected?: true }
  | { kind: "RecordUsage"; key: string; sample: AttestedSample; fact?: CognitionUsageFact }
  | {
      kind: "ConveyCodeHost"; taskId: string; address: LaneAddress; principalId: string; holder: boolean;
      status: "solo" | "shared" | "departed"; environmentPublicKey: string; witness?: CodeHostWitness;
      acknowledgements: SupervisorTestimony["acknowledgements"];
    }
  | {
      kind: "ConveyCognition"; taskId: string; address: LaneAddress; environmentPublicKey: string;
      acknowledgements: SupervisorTestimony["acknowledgements"];
    }
  | { kind: "SendCommand"; address: LaneAddress; taskId: string; command: Command }
  | { kind: "ConveySeat"; seat: SeatConveyance; taskId: string; address: LaneAddress; environmentPublicKey: string }
  | { kind: "ObserveSeat"; observation: SeatObservation; record: SeatRecord }
);
