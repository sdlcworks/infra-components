import { SEAT_COMMAND_KIND, SUPERVISOR_PROTOCOL_VERSION, type SupervisorTestimony } from "../../../ade-compositions/t3-code/supervisor/protocol.ts";
import { commandReceiptKey, latestSpan } from "./decide.ts";
import type {
  Action, CustodianState, MachineIdentity, MachineView, SeatCommand, SeatConveyance, SeatObservation, SeatRecord, SeatStage,
  SeatWitness, World,
} from "./model.ts";
import { sha256hex } from "./names.ts";
import { PortRefusal, type Ports } from "./ports.ts";

type SaveState = (patch: Partial<CustodianState>) => Promise<void>;
type Report = (event: string) => void;

const CLOSING_STAGES = new Set<SeatStage>(["refused", "concluded"]);
const SETTLING_REFUSALS = new Set(["seat-stale", "seat-absent", "seat-invalid"]);
const CREDENTIAL_REFUSALS = new Set(["connection-absent", "connection-expired", "allocation-absent"]);
const OUTDATED_GUEST_DETAILS = new Set(["command-malformed", "workspace-seat-unavailable"]);

function outdatedGuest(testimony: SupervisorTestimony | null, commandId: string): boolean {
  return Boolean(testimony?.acknowledgements.some(ack =>
    ack.commandId === commandId && ack.lane === "custodian" && ack.outcome === "refused" &&
    ack.detail !== null && OUTDATED_GUEST_DETAILS.has(ack.detail)));
}

function seatWitnesses(testimony: SupervisorTestimony | null): SeatWitness[] {
  return testimony?.seats ?? [];
}

function observation(witness: SeatWitness, conductionId: string): SeatObservation {
  return {
    seatId: witness.seatId, epoch: witness.epoch, conductionId, stage: witness.stage, at: witness.at,
    ...(witness.stage === "refused" && witness.refusal && { refusal: witness.refusal }),
    ...(witness.stage === "seated" && witness.coordinate && { coordinate: witness.coordinate }),
    ...(witness.stage === "seated" && { roots: witness.roots }),
  };
}

function closed(record: SeatRecord): boolean {
  return Boolean(record.settled || (record.observed && CLOSING_STAGES.has(record.observed)));
}

function spanOrder(world: World, record: SeatRecord): number {
  return world.machines[record.machineKey]?.spans.find(row => row.taskId === record.taskId)?.spanIndex ?? -1;
}

function superseded(world: World, seatId: string, record: SeatRecord): boolean {
  const current = world.state.seats[seatId];
  if (!current || current.epoch < record.epoch) return false;
  if (current.epoch > record.epoch) return true;
  return current.taskId !== record.taskId && spanOrder(world, current) > spanOrder(world, record);
}

function machineFor(seat: SeatConveyance, identities: ReadonlyMap<string, MachineIdentity>): string | undefined {
  for (const [key, identity] of identities) {
    if (identity.machineReservation === seat.machineReservation) return key;
  }
  return undefined;
}

export function appendSeats(actions: Action[], world: World, identities: ReadonlyMap<string, MachineIdentity>): void {
  const { state } = world;
  const at = new Date(world.nowMs).toISOString();
  const empty: MachineView = { allocation: null, spans: [], address: null, testimony: null, testimonyAgeSeconds: null, lastAddress: null };
  const latest = new Map(Object.entries(world.machines).map(([key, machine]) => [key, latestSpan(machine.spans)]));

  const pending = new Map<string, SeatConveyance>();
  for (const seat of world.seats ?? []) {
    const known = pending.get(seat.seatId);
    if (!known || seat.epoch > known.epoch) pending.set(seat.seatId, seat);
  }
  for (const seat of [...pending.values()].sort((a, b) => a.seatId.localeCompare(b.seatId))) {
    const record = state.seats[seat.seatId];
    if (record && record.epoch > seat.epoch) continue;
    const key = machineFor(seat, identities);
    if (!key) continue;
    const machine = world.machines[key] ?? empty;
    const span = latest.get(key);
    if (!span) continue;
    if (record?.epoch === seat.epoch && record.machineKey === key && record.taskId === span.taskId && closed(record)) continue;
    if (identities.get(key)?.principalId !== seat.principalId) {
      actions.push({
        machineKey: key, kind: "ObserveSeat",
        record: { epoch: seat.epoch, machineKey: key, taskId: span.taskId },
        observation: { seatId: seat.seatId, epoch: seat.epoch, conductionId: span.taskId, stage: "refused", at, refusal: "machine-unavailable" },
      });
      continue;
    }
    const { address, testimony } = machine;
    if (span.state !== "executing" || !address || testimony?.readiness.state !== "ready" || !testimony.environmentPublicKey) continue;
    actions.push({
      machineKey: key, kind: "ConveySeat", seat, taskId: span.taskId, address, environmentPublicKey: testimony.environmentPublicKey,
    });
  }

  for (const [key, machine] of Object.entries(world.machines)) {
    const span = latest.get(key);
    if (!span || span.state !== "executing") continue;
    for (const witness of seatWitnesses(machine.testimony)) {
      const record = state.seats[witness.seatId];
      if (!record || record.machineKey !== key || record.epoch !== witness.epoch || record.taskId !== span.taskId ||
          !record.environmentPublicKey || record.environmentPublicKey !== machine.testimony?.environmentPublicKey ||
          record.settled || record.observed === witness.stage ||
          !state.sentCommands[commandReceiptKey(span.taskId, witness.seatId + "-" + witness.epoch)]) continue;
      actions.push({ machineKey: key, kind: "ObserveSeat", record, observation: observation(witness, span.taskId) });
    }
    for (const [seatId, record] of Object.entries(state.seats)) {
      const commandId = seatId + "-" + record.epoch;
      if (record.machineKey !== key || record.taskId !== span.taskId || closed(record) ||
          !state.sentCommands[commandReceiptKey(span.taskId, commandId)] || !outdatedGuest(machine.testimony, commandId) ||
          seatWitnesses(machine.testimony).some(witness => witness.seatId === seatId && witness.epoch === record.epoch)) continue;
      actions.push({
        machineKey: key, kind: "ObserveSeat", record,
        observation: { seatId, epoch: record.epoch, conductionId: span.taskId, stage: "refused", at, refusal: "machine-upgrade-required" },
      });
    }
  }

  for (const seatId of Object.keys(state.seats).sort()) {
    const record = state.seats[seatId];
    if (closed(record)) continue;
    const span = latest.get(record.machineKey);
    const sent = world.machines[record.machineKey]?.spans.find(row => row.taskId === record.taskId);
    if (!span || span.state !== "terminal" || sent?.state !== "terminal" || state.upgrades[record.machineKey]) continue;
    actions.push({
      machineKey: record.machineKey, kind: "ObserveSeat", record,
      observation: { seatId, epoch: record.epoch, conductionId: span.taskId, stage: "concluded", at },
    });
  }
}

async function credentialAbsent(
  ports: Ports, state: CustodianState, testimony: SupervisorTestimony | null, action: Extract<Action, { kind: "ConveySeat" }>,
): Promise<boolean | null> {
  const { seat, taskId, environmentPublicKey } = action;
  const delivery = state.codeHost[commandReceiptKey(taskId, seat.principalId)];
  if (delivery?.retired) return true;
  const witness = testimony?.codeHost?.find(entry => entry.principalId === seat.principalId);
  if (witness?.status === "configured") return false;
  if (delivery) return null;
  try {
    await ports.codeHost.fetch({
      conductionId: taskId, environmentPublicKey,
      commandId: sha256hex(JSON.stringify(["seat-code-host", taskId, seat.seatId, seat.epoch])),
    });
    return null;
  } catch (error) {
    if (error instanceof PortRefusal && CREDENTIAL_REFUSALS.has(error.kind)) return true;
    throw error;
  }
}

export async function conveySeat(
  ports: Ports, world: World, save: SaveState, action: Extract<Action, { kind: "ConveySeat" }>, report: Report,
): Promise<void> {
  const { state } = world;
  const { seat, taskId, address, environmentPublicKey } = action;
  const record: SeatRecord = { epoch: seat.epoch, machineKey: action.machineKey, taskId, environmentPublicKey };
  const known = state.seats[seat.seatId];
  const sameConduction = known?.epoch === seat.epoch && known.taskId === taskId && known.machineKey === action.machineKey;
  if (sameConduction && known.environmentPublicKey && known.environmentPublicKey !== environmentPublicKey) {
    report("custodian-seat-conduction-key-mismatch");
    return;
  }
  let absent: boolean | null;
  try {
    absent = await credentialAbsent(ports, state, world.machines[action.machineKey]?.testimony ?? null, action);
  } catch (error) {
    if (!(error instanceof PortRefusal)) throw error;
    report("custodian-seat-credential-unread:" + error.kind);
    return;
  }
  if (absent === null) return;
  if (absent) {
    await observeSeat(ports, world, save, {
      machineKey: action.machineKey, kind: "ObserveSeat", record,
      observation: {
        seatId: seat.seatId, epoch: seat.epoch, conductionId: taskId, stage: "refused",
        at: new Date(world.nowMs).toISOString(), refusal: "source-credential-absent",
      },
    }, report);
    return;
  }
  const toolingAware = world.machines[action.machineKey]?.testimony?.tooling !== undefined;
  const command: SeatCommand = {
    version: SUPERVISOR_PROTOCOL_VERSION, commandId: seat.seatId + "-" + seat.epoch, kind: SEAT_COMMAND_KIND,
    seatId: seat.seatId, epoch: seat.epoch, principalId: seat.principalId, workspaceId: seat.workspaceId,
    roots: seat.selection.roots.map(({ path, provider, owner, repository, revision, trackedBranch }) => ({
      path, provider, owner, repository, revision, ...(trackedBranch && { trackedBranch }),
    })),
    environmentPublicKey,
    branch: { title: seat.selection.title ?? "", system: seat.selection.branchName },
    ...(toolingAware && seat.organizationId !== undefined && { organizationId: seat.organizationId }),
    ...(toolingAware && seat.projectName !== undefined && { projectName: seat.projectName }),
    ...(toolingAware && seat.platformUrl !== undefined && { platformUrl: seat.platformUrl }),
  };
  const receipt = commandReceiptKey(taskId, command.commandId);
  if (!sameConduction) {
    await save({ seats: { ...state.seats, [seat.seatId]: record } });
  } else if (!known.environmentPublicKey) {
    await save({ seats: { ...state.seats, [seat.seatId]: { ...known, environmentPublicKey } } });
  }
  if (state.sentCommands[receipt]) return;
  await ports.lane.sendCommand(address, command);
  await save({ sentCommands: { ...state.sentCommands, [receipt]: true } });
}

export async function observeSeat(
  ports: Ports, world: World, save: SaveState, action: Extract<Action, { kind: "ObserveSeat" }>, report: Report,
): Promise<void> {
  const { observation: seen, record } = action;
  if (superseded(world, seen.seatId, record)) return;
  const settle = async (settled: boolean) => {
    if (superseded(world, seen.seatId, record)) return;
    await save({ seats: { ...world.state.seats, [seen.seatId]: {
      ...record, observed: seen.stage, ...((settled || CLOSING_STAGES.has(seen.stage)) && { settled: true as const }),
    } } });
  };
  try {
    await ports.seatObserver.observe(seen.seatId, seen);
  } catch (error) {
    if (!(error instanceof PortRefusal)) throw error;
    if (!SETTLING_REFUSALS.has(error.kind)) {
      report("custodian-seat-observation-refused:" + error.kind);
      return;
    }
    await settle(true);
    return;
  }
  await settle(false);
}
