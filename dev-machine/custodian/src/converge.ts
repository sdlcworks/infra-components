import { parseEnvelope, SUPERVISOR_PROTOCOL_VERSION, type SealedEnvelope } from "../../../ade-compositions/t3-code/supervisor/protocol.ts";
import { samePrivateAddress } from "../../access-broker/src/machines.ts";
import { conveyCodeHost } from "./code-host.ts";
import { conveyCognition } from "./cognition.ts";
import { assertPortsWired } from "./adapters/unwired.ts";
import { PAIRING_INLINE_POLL_MS, PAIRING_INLINE_WAIT_MS, PAIRING_TTL_SECONDS } from "./constants.ts";
import { commandReceiptKey, decide, keyOf, latestSpan, machineForAct } from "./decide.ts";
import type {
  Action, Allocation, CustodianState, MachineIdentity, MachineView, Outcome, SeatConveyance, SpanView, World,
} from "./model.ts";
import { sha256hex } from "./names.ts";
import { PortRefusal, PortUnwired, type Ports } from "./ports.ts";
import { conveySeat, observeSeat } from "./seats.ts";

type Report = (event: string) => void;
type SaveState = (patch: Partial<CustodianState>) => Promise<void>;
const served = { kind: "served" } as const;

function without<T>(entries: Record<string, T>, key: string): Record<string, T> {
  const rest = { ...entries };
  delete rest[key];
  return rest;
}

function identityOf(identity: MachineIdentity, allocation?: Allocation): MachineIdentity {
  const { organizationId, projectId, principalId } = identity;
  const machineReservation = allocation?.machineReservation ?? identity.machineReservation ?? allocation?.allocationId;
  return { organizationId, projectId, principalId, ...(machineReservation && { machineReservation }) };
}

export async function readWorld(
  ports: Ports, options: Pick<World, "upgradeEnabled" | "brokerAddress" | "brokerMachineDomain"> = {},
): Promise<World> {
  assertPortsWired(ports);
  const nowMs = ports.clock.now();
  const [allocations, acts, composition, state, seats] = await Promise.all([
    ports.entitlement.approvedAllocations(), ports.acts.pending(), ports.composition.current(), ports.state.read(),
    ports.seats.pending().then(
      (pending): { pending: SeatConveyance[]; unavailable?: string } => ({ pending }),
      (error: unknown) => {
        if (error instanceof PortUnwired) throw error;
        return { pending: [], unavailable: error instanceof PortRefusal ? error.kind : "transport" };
      },
    ),
  ]);
  const known = new Map(Object.entries(state.machines));
  const approved = new Map(allocations.map(allocation => [keyOf(allocation), allocation]));
  for (const allocation of allocations) {
    const key = keyOf(allocation);
    known.set(key, identityOf(allocation, allocation));
  }
  for (const act of acts) {
    const key = machineForAct(act, known);
    if (key && !known.has(key)) known.set(key, identityOf(act));
  }

  const readSpan = async (span: SpanView | undefined) => {
    const address = span ? await ports.runAddresses.laneAddress(span.taskId) : null;
    const testimony = address ? await ports.lane.readTestimony(address) : null;
    return { address, testimony };
  };
  const entries = await Promise.all([...known].map(async ([key, identity]): Promise<[string, MachineView]> => {
    const [spans, withdrawn] = await Promise.all([
      ports.tasks.listSpans(key, identity), ports.entitlement.withdrawnPrincipals(identity),
    ]);
    const latest = latestSpan(spans);
    const [retireSignals, { address, testimony }, ...priorWitnesses] = await Promise.all([
      latest ? ports.custody.retireSignals(identity, latest.taskId) : [],
      readSpan(latest),
      ...spans.filter(span => span !== latest).map(async span => {
        const prior = await readSpan(span);
        return prior.testimony ? { span, testimony: prior.testimony } : null;
      }),
    ]);
    return [key, {
      allocation: approved.get(key) ?? null, identity, spans, address, testimony,
      testimonyAgeSeconds: testimony ? (nowMs - Date.parse(testimony.reportedAt)) / 1000 : null,
      lastAddress: state.lastAddress[key] ?? null,
      withdrawn: withdrawn.includes(identity.principalId), retireSignals,
      priorWitnesses: priorWitnesses.filter(witness => witness !== null),
    }];
  }));

  return {
    nowMs, allocations, acts, withdrawnPrincipals: [], composition, state, machines: Object.fromEntries(entries),
    retireSignals: [], seats: seats.pending, ...(seats.unavailable && { seatsUnavailable: seats.unavailable }), ...options,
  };
}

async function acknowledge(
  ports: Ports, state: CustodianState, save: SaveState, actId: string, outcome: Outcome, machineKey?: string,
): Promise<void> {
  const remembered = Object.hasOwn(state.outcomes, actId) ? state.outcomes[actId] : undefined;
  if (remembered?.acknowledged) return;
  if (!remembered) await save({ outcomes: { ...state.outcomes, [actId]: { outcome, acknowledged: false } } });
  const recorded = remembered?.outcome ?? outcome;
  await ports.acts.acknowledge(actId, recorded);
  const upgrades = machineKey && state.upgrades[machineKey]?.actId === actId
    ? without(state.upgrades, machineKey) : state.upgrades;
  await save({ outcomes: { ...state.outcomes, [actId]: { outcome: recorded, acknowledged: true } }, upgrades });
}

async function pairing(
  ports: Ports, world: World, save: SaveState, action: Extract<Action, { kind: "Pairing" }>, report: Report,
): Promise<void> {
  const { act, laneTaskId, address } = action;
  const { actId, recipientPublicKey } = act;
  if (!recipientPublicKey) throw new PortRefusal("pairing-recipient-absent");
  const { state, nowMs } = world;
  const commandId = sha256hex(act.sessionRef);
  let demand = Object.hasOwn(state.pairing, actId) ? state.pairing[actId] : undefined;
  if (!demand) {
    demand = { commandId, laneTaskId, startedAt: nowMs };
    await save({ pairing: { ...state.pairing, [actId]: demand } });
  }
  if (demand.commandId !== commandId) return;
  if (!demand.sent) {
    await ports.lane.sendCommand(address, {
      version: SUPERVISOR_PROTOCOL_VERSION, kind: "pairing-mint", commandId: demand.commandId,
      recipientPublicKey, principalId: act.principalId,
      ttlSeconds: PAIRING_TTL_SECONDS, label: "sdlc-" + actId.slice(0, 8),
    });
    await save({ pairing: { ...state.pairing, [actId]: { ...demand, sent: true } } });
  }

  const mintId = demand.commandId;
  let result = world.machines[action.machineKey]?.testimony?.pairing.find(pair => pair.commandId === mintId);
  const sleep = ports.clock.sleep;
  if (!result && sleep) {
    const deadline = ports.clock.now() + PAIRING_INLINE_WAIT_MS;
    while (!result && ports.clock.now() < deadline) {
      await sleep(PAIRING_INLINE_POLL_MS);
      const testimony = await ports.lane.readTestimony(address).catch(() => null);
      result = testimony?.pairing.find(pair => pair.commandId === mintId);
    }
  }
  if (!result) return;
  if (result.outcome === "refused") {
    await save({ pairing: without(state.pairing, actId) });
    await acknowledge(ports, state, save, actId, { kind: "refused", name: "pairing-mint-failed" });
    return;
  }
  const expiresAt = result.expiresAt;
  if (!expiresAt) throw new PortRefusal("pairing-expiry-absent");
  const sealed = await ports.lane.takePairing(address, demand.commandId);
  if (!sealed) return;
  let envelope: SealedEnvelope;
  try {
    const raw: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(sealed));
    envelope = parseEnvelope(raw, demand.commandId);
  } catch {
    await save({ pairing: without(state.pairing, actId) });
    await acknowledge(ports, state, save, actId, { kind: "refused", name: "pairing-envelope-invalid" });
    return;
  } finally {
    sealed.fill(0);
  }
  const interrupted = { kind: "refused", name: "pairing-delivery-interrupted" } as const;
  await save({
    pairing: without(state.pairing, actId),
    outcomes: { ...state.outcomes, [actId]: { outcome: interrupted, acknowledged: false } },
  });
  try {
    await ports.pairing.deliver({ sessionRef: act.sessionRef, conductionId: laneTaskId, envelope, expiresAt });
    await save({ outcomes: { ...state.outcomes, [actId]: { outcome: served, acknowledged: false } } });
  } catch (error) {
    if (error instanceof PortUnwired) throw error;
    if (error instanceof PortRefusal) {
      await save({ outcomes: { ...state.outcomes, [actId]: {
        outcome: { kind: "refused", name: error.kind }, acknowledged: false,
      } } });
    } else {
      report("custodian-pairing-delivery-interrupted");
    }
  }
  await acknowledge(ports, state, save, actId, served);
}

async function execute(ports: Ports, world: World, save: SaveState, action: Action, report: Report): Promise<void> {
  const { state } = world;
  const key = action.machineKey;
  switch (action.kind) {
    case "OpenAndDispatch": {
      if (action.upgradeFrom) {
        const predecessor = (await ports.tasks.listSpans(key, action.allocation)).find(span => span.taskId === action.upgradeFrom);
        if (predecessor?.state !== "terminal") throw new Error("upgrade-awaiting-terminal-predecessor");
      }
      await ports.tasks.openAndDispatch(action.input, { allocation: action.allocation, act: action.act });
      await save({
        machines: { ...state.machines, [key]: identityOf(action.allocation, action.allocation) },
        outcomes: { ...state.outcomes, [action.act.actId]: { outcome: served, acknowledged: false } },
      });
      return;
    }
    case "Suspend":
      await ports.tasks.suspend(action.taskId, action.basis);
      return;
    case "Resume":
    case "RenewAndResume":
      if (action.kind === "Resume") await ports.tasks.resume(action.taskId, action.act);
      else await ports.tasks.renewAndResume(action.taskId, action.demand, action.grantSeconds, action.act);
      await save({ outcomes: { ...state.outcomes, [action.act.actId]: { outcome: served, acknowledged: false } } });
      return;
    case "Retire":
      if (action.cause === "upgrade" && action.act && action.successor) {
        if (!state.upgrades[key]) {
          await save({ upgrades: { ...state.upgrades, [key]: {
            actId: action.act.actId, predecessor: action.taskId, input: action.successor,
          } } });
        }
      } else if (state.upgrades[key]) {
        await save({ upgrades: without(state.upgrades, key) });
      }
      await ports.tasks.retire(action.taskId, action.cause, action.act);
      return;
    case "ClearUpgrade":
      await save({ upgrades: without(state.upgrades, key) });
      return;
    case "AckAct":
      await acknowledge(ports, state, save, action.actId, action.outcome, key);
      return;
    case "Pairing":
      await pairing(ports, world, save, action, report);
      return;
    case "DiscardPairing": {
      const demand = state.pairing[action.actId];
      if (!demand) return;
      await save({
        pairing: without(state.pairing, action.actId),
        pairingCleanup: { ...state.pairingCleanup, [action.actId]: { commandId: demand.commandId, laneTaskId: demand.laneTaskId } },
      });
      return;
    }
    case "DrainPairing": {
      const { commandId, laneTaskId } = action.cleanup;
      const address = await ports.runAddresses.laneAddress(laneTaskId);
      const sealed = address && await ports.lane.takePairing(address, commandId);
      if (sealed) {
        sealed.fill(0);
        await save({ pairingCleanup: without(state.pairingCleanup, action.actId) });
      }
      return;
    }
    case "ObserveRetired":
      await save({ retired: { ...state.retired, [key]: { epoch: action.epoch, since: action.since } } });
      return;
    case "Register": {
      const publication = state.registrations[key];
      const previous = publication?.registration;
      const registration = action.registration;
      const unchanged = previous && !publication.removed && previous.organizationId === registration.organizationId &&
        previous.memberPrincipalId === registration.memberPrincipalId && previous.standing === registration.standing &&
        samePrivateAddress(previous.private, registration.private) &&
        JSON.stringify(previous.admittedPrincipalIds) === JSON.stringify(registration.admittedPrincipalIds);
      const revision = unchanged ? previous : { ...registration, epoch: (previous?.epoch ?? 0) + 1 };
      if (!unchanged) await save({ registrations: { ...state.registrations, [key]: { registration: revision } } });
      await ports.broker.put(revision);
      return;
    }
    case "RemoveRegistration": {
      await ports.broker.remove(action.machineName);
      const publication = state.registrations[key];
      const retirement = state.retired[key];
      await save({
        lastAddress: without(state.lastAddress, key),
        ...(publication && { registrations: { ...state.registrations, [key]: { ...publication, removed: true } } }),
        ...(retirement && { retired: { ...state.retired, [key]: { ...retirement, removed: true } } }),
      });
      return;
    }
    case "PublishPresence":
      await ports.presence.publish(action.presence);
      await save({ presence: { ...state.presence, [key]: action.presence } });
      return;
    case "RecordUsage": {
      const { key, sample, fact } = action;
      if (fact) {
        if (!Object.hasOwn(state.pendingUsage, key)) {
          await save({ pendingUsage: { ...state.pendingUsage, [key]: { sample, fact } } });
        }
        await ports.usage.attest(fact);
      }
      await save({
        attested: { ...state.attested, [key]: sample },
        pendingUsage: without(state.pendingUsage, key),
      });
      return;
    }
    case "ConveyCodeHost": {
      const delivery = await conveyCodeHost(ports, state.codeHost, world.nowMs, action);
      if (delivery) {
        const receipt = commandReceiptKey(action.taskId, action.principalId);
        await save({ codeHost: { ...state.codeHost, [receipt]: delivery } });
      }
      return;
    }
    case "ConveyCognition": {
      const delivery = await conveyCognition(ports, world.nowMs, action);
      await save({ cognition: { ...state.cognition, [action.taskId]: delivery } });
      return;
    }
    case "ConveySeat":
      await conveySeat(ports, world, save, action, report);
      return;
    case "ObserveSeat":
      await observeSeat(ports, world, save, action, report);
      return;
    case "SendCommand": {
      const receipt = commandReceiptKey(action.taskId, action.command.commandId);
      if (!state.sentCommands[receipt]) {
        await ports.lane.sendCommand(action.address, action.command);
        await save({ sentCommands: { ...state.sentCommands, [receipt]: true } });
      }
      return;
    }
  }
}

const LIFECYCLE_ACTIONS = new Set<Action["kind"]>([
  "OpenAndDispatch", "Suspend", "Resume", "RenewAndResume", "Retire", "ClearUpgrade", "AckAct", "Pairing", "DiscardPairing",
]);

export async function converge(ports: Ports, world: World, report: Report = () => {}): Promise<void> {
  assertPortsWired(ports);
  const save: SaveState = async patch => {
    const next = { ...world.state, ...patch };
    await ports.state.write(next);
    Object.assign(world.state, next);
  };
  const machines = { ...world.state.machines };
  const lastAddress = { ...world.state.lastAddress };
  let observed = false;
  for (const [key, machine] of Object.entries(world.machines)) {
    if (!machine.spans.length && machine.allocation?.admittedPrincipalIds === undefined) continue;
    const identity = machine.allocation ?? machine.identity;
    if (identity && !machines[key]) {
      machines[key] = identityOf(identity, machine.allocation ?? undefined);
      observed = true;
    }
    const address = machine.testimony?.readiness.listen ?? machine.lastAddress;
    const retirement = world.state.retired[key];
    const removed = retirement?.removed && retirement.epoch === latestSpan(machine.spans)?.reservationKey;
    if (address && !removed &&
        (lastAddress[key]?.host !== address.host || lastAddress[key]?.adePort !== address.adePort ||
         lastAddress[key]?.relayPort !== address.relayPort)) {
      lastAddress[key] = address;
      observed = true;
    }
  }
  if (observed) await save({ machines, lastAddress });
  if (world.seatsUnavailable) report("custodian-seats-unavailable:" + world.seatsUnavailable);

  const blocked = new Set<string>();
  for (const action of decide(world)) {
    const lifecycle = LIFECYCLE_ACTIONS.has(action.kind) || action.kind === "PublishPresence" && action.projected === true;
    if (lifecycle && blocked.has(action.machineKey)) continue;
    try {
      await execute(ports, world, save, action, report);
    } catch (error) {
      if (error instanceof PortUnwired) throw error;
      if (error instanceof PortRefusal) {
        if (!("act" in action) || !action.act) throw error;
        const actId = action.act.actId;
        const outcome = { kind: "refused", name: error.kind } as const;
        await acknowledge(ports, world.state, save, actId, outcome, action.machineKey);
        blocked.add(action.machineKey);
        continue;
      }
      if (lifecycle) blocked.add(action.machineKey);
      report("custodian-action-retry:" + action.kind);
    }
  }
}
