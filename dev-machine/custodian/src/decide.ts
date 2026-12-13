import { SUPERVISOR_PROTOCOL_VERSION } from "../../../ade-compositions/t3-code/supervisor/protocol.ts";
import { foldUsage, usageKey } from "./attest/usage.ts";
import {
  CONFIDENTIAL_INPUT_COGNITION, DEMAND_KIND_MEMBER_ACT, ELECTION_FRESHNESS_SECONDS, PAIRING_WAIT_SECONDS, POWER_POLICY_REST_HORIZON,
  POWER_POLICY_SPAN_CEILING, POWER_POLICY_WITNESS_HORIZON, READY_WITNESS_SECONDS, REGISTRATION_RETAIN_SECONDS, WITNESS_STARTUP_GRACE_SECONDS,
} from "./constants.ts";
import type {
  Action, CompositionRelease, MachineIdentity, MachineView, MemberAct, OpenAndDispatchInput, Outcome,
  Presence, SpanView, Standing, World,
} from "./model.ts";
import { machineKey, machineName, reservationKey, sha256hex } from "./names.ts";
import { readPolicy, type Policy } from "./policy.ts";
import { appendSeats } from "./seats.ts";

const served = { kind: "served" } as const;
const refused = (name: string): Outcome => ({ kind: "refused", name });

export function keyOf(identity: MachineIdentity): string {
  return machineKey(identity.organizationId, identity.projectId, identity.principalId);
}

export function machineForAct(act: MemberAct, identities: ReadonlyMap<string, MachineIdentity>): string | undefined {
  if (act.machineReservation) {
    for (const [key, identity] of identities) {
      if (identity.organizationId === act.organizationId && identity.projectId === act.projectId &&
          identity.machineReservation === act.machineReservation) return key;
    }
  }
  const own = keyOf(act);
  const machine = identities.get(own);
  return !act.machineReservation || machine?.machineReservation === act.machineReservation ? own : undefined;
}

export function admittedPrincipals(machine: MachineView, identity: MachineIdentity): string[] {
  return [...new Set([identity.principalId, ...(machine.allocation?.admittedPrincipalIds ?? [])])].sort();
}

export function latestSpan(spans: SpanView[]): SpanView | undefined {
  return spans.reduce<SpanView | undefined>((latest, span) => (
    !latest || span.spanIndex > latest.spanIndex ? span : latest
  ), undefined);
}

function interrupted(span: SpanView): boolean {
  return span.state === "suspended" || span.state === "disrupted";
}

function opening(
  key: string, latest: SpanView | undefined, policy: Policy, composition: CompositionRelease,
): OpenAndDispatchInput {
  return {
    reservationKey: reservationKey(key, (latest?.spanIndex ?? 0) + 1),
    continuationOf: latest?.composition ? latest.taskId : null,
    composition,
    inputAssignment: {
      machine_key: key,
      [POWER_POLICY_REST_HORIZON]: policy.rest_horizon_seconds,
      ...(policy.founding_brief === undefined ? {} : { founding_brief: policy.founding_brief }),
    },
    confidentialInputNames: [CONFIDENTIAL_INPUT_COGNITION],
    recoveryGrade: "resumable",
  };
}

function selectedRelease(world: World, machine: MachineView, policy: Policy): CompositionRelease | undefined {
  if (policy.release) {
    if (policy.release === world.composition.releaseId) return world.composition;
    return machine.spans.find(span => span.composition?.releaseId === policy.release)?.composition ?? undefined;
  }
  if (policy.upgrade === "hold") {
    const latest = latestSpan(machine.spans);
    return latest ? latest.composition ?? undefined : world.composition;
  }
  return world.composition;
}

function appendLifecycle(
  actions: Action[], acks: Action[], key: string, world: World, machine: MachineView, acts: MemberAct[],
  latest: SpanView | undefined,
): boolean {
  const allocation = machine.allocation;
  const identity = allocation ?? machine.identity ?? acts[0];
  const withdrawn = machine.withdrawn ?? (identity !== undefined && world.withdrawnPrincipals.includes(identity.principalId));
  const unhandled = acts.filter(act => !Object.hasOwn(world.state.outcomes, act.actId));
  const retireAct = unhandled.find(act => act.kind === "retire" && act.principalId === identity?.principalId);
  const policy = allocation && readPolicy(allocation.configuration);
  const pendingUpgrade = world.state.upgrades[key];
  const ack = (act: MemberAct, outcome: Outcome): void => {
    acks.push({ machineKey: key, kind: "AckAct", actId: act.actId, outcome });
  };
  let summons = false;
  const discardPairing = (actId: string): void => {
    if (Object.hasOwn(world.state.pairing, actId)) actions.push({ machineKey: key, kind: "DiscardPairing", actId });
  };

  if (withdrawn || retireAct) {
    if (latest && latest.state !== "terminal") {
      actions.push({
        machineKey: key, kind: "Retire", taskId: latest.taskId,
        cause: withdrawn ? "entitlement-withdrawn" : "member-act", act: retireAct,
      });
    } else if (pendingUpgrade) {
      actions.push({ machineKey: key, kind: "ClearUpgrade" });
    }
    for (const act of unhandled) {
      if (act.kind === "pairing") discardPairing(act.actId);
      ack(act, act.kind === "retire" ? served : refused(withdrawn ? "not-entitled" : "machine-retiring"));
    }
  } else {
    if (latest?.state === "executing") {
      const { testimony, testimonyAgeSeconds } = machine;
      const election = testimony?.restElection != null && testimonyAgeSeconds !== null &&
        testimonyAgeSeconds <= ELECTION_FRESHNESS_SECONDS;
      const elapsed = latest.executingSince === null ? 0 : world.nowMs - Date.parse(latest.executingSince);
      const lapsed = testimony === null
        ? elapsed > WITNESS_STARTUP_GRACE_SECONDS * 1000
        : policy && !("refused" in policy) && testimonyAgeSeconds !== null &&
          testimonyAgeSeconds > policy[POWER_POLICY_WITNESS_HORIZON];
      if (election || lapsed) {
        actions.push({ machineKey: key, kind: "Suspend", taskId: latest.taskId, basis: election ? "rest-election" : "witness-lapse" });
      }
    }

    let summoned = false;
    const admitted = identity === undefined ? [] : admittedPrincipals(machine, identity);
    for (const act of unhandled) {
      if (!allocation || !policy) {
        discardPairing(act.actId);
        ack(act, refused("not-entitled"));
        continue;
      }
      const coWorker = act.principalId !== identity?.principalId;
      if (coWorker && !admitted.includes(act.principalId)) {
        discardPairing(act.actId);
        ack(act, refused("not-entitled"));
        continue;
      }
      if (coWorker && act.kind !== "pairing") {
        if (act.kind !== "arrival") ack(act, refused("not-entitled"));
        else if (latest?.state === "executing" && machine.testimony?.readiness.state === "ready") ack(act, served);
        else ack(act, refused("machine-awaiting-holder"));
        continue;
      }
      if (act.kind === "pairing") {
        const demand = Object.hasOwn(world.state.pairing, act.actId) ? world.state.pairing[act.actId] : undefined;
        if (demand && world.nowMs - demand.startedAt >= PAIRING_WAIT_SECONDS * 1000) {
          discardPairing(act.actId);
          ack(act, refused("pairing-timeout"));
        } else if (demand && Object.hasOwn(demand, "privateKeyPkcs8B64")) {
          discardPairing(act.actId);
          ack(act, refused("pairing-delivery-interrupted"));
        } else if (latest?.state !== "executing" || machine.testimony?.readiness.state !== "ready" ||
            (demand && demand.laneTaskId !== latest.taskId)) {
          discardPairing(act.actId);
          ack(act, refused(coWorker ? "machine-awaiting-holder" : "machine-not-running"));
        } else if (machine.address) {
          actions.push({ machineKey: key, kind: "Pairing", act, laneTaskId: latest.taskId, address: machine.address });
        }
        continue;
      }
      if (act.kind === "retire") continue;
      const explicitUpgrade = act.kind === "upgrade";
      if (explicitUpgrade && !world.upgradeEnabled) {
        ack(act, refused("upgrade-disabled"));
        continue;
      }
      if (pendingUpgrade && world.upgradeEnabled && !summoned) {
        if (pendingUpgrade.actId !== act.actId) continue;
        const successorAbsent = latest?.reservationKey !== pendingUpgrade.input.reservationKey;
        if (successorAbsent) {
          if (latest?.state !== "terminal") {
            actions.push({
              machineKey: key, kind: "Retire", taskId: pendingUpgrade.predecessor,
              cause: "upgrade", act, successor: pendingUpgrade.input,
            });
          }
          actions.push({
            machineKey: key, kind: "OpenAndDispatch", input: pendingUpgrade.input,
            act, allocation, upgradeFrom: pendingUpgrade.predecessor,
          });
          summons = true;
        }
        summoned = true;
        if (!successorAbsent) ack(act, served);
        continue;
      }
      if (summoned || (latest && latest.state !== "terminal" && !interrupted(latest))) {
        ack(act, explicitUpgrade && !summoned ? refused("machine-not-parked") : served);
        continue;
      }
      if ("refused" in policy) {
        ack(act, refused(policy.refused));
        continue;
      }
      let opens = false;
      if (!latest || latest.state === "terminal") {
        if (explicitUpgrade) {
          ack(act, refused("machine-not-parked"));
          continue;
        }
        const composition = selectedRelease(world, machine, policy);
        if (!composition) {
          ack(act, refused("composition-release-unavailable"));
          continue;
        }
        actions.push({ machineKey: key, kind: "OpenAndDispatch", input: opening(key, latest, policy, composition), act, allocation });
        opens = true;
      } else {
        if (explicitUpgrade && !latest.composition) {
          ack(act, refused("composition-release-unavailable"));
          continue;
        }
        const upgrade = world.upgradeEnabled && (explicitUpgrade || policy.upgrade === "on-wake") &&
          !policy.release && latest.composition && world.composition.releaseId !== latest.composition.releaseId;
        if (upgrade) {
          const input = opening(key, latest, policy, world.composition);
          actions.push(
            { machineKey: key, kind: "Retire", taskId: latest.taskId, cause: "upgrade", act, successor: input },
            { machineKey: key, kind: "OpenAndDispatch", input, act, allocation, upgradeFrom: latest.taskId },
          );
          opens = true;
        } else if (explicitUpgrade) {
          ack(act, served);
          continue;
        } else if (latest.horizonRemainingSeconds !== null && latest.horizonRemainingSeconds > 0) {
          actions.push({ machineKey: key, kind: "Resume", taskId: latest.taskId, act });
        } else {
          actions.push({
            machineKey: key, kind: "RenewAndResume", taskId: latest.taskId, act,
            demand: { kind: DEMAND_KIND_MEMBER_ACT, coordinate: act.actId },
            grantSeconds: policy[POWER_POLICY_SPAN_CEILING],
          });
        }
      }
      summons = true;
      summoned = true;
      if (!opens) ack(act, served);
    }
  }

  for (const act of acts) {
    const remembered = Object.hasOwn(world.state.outcomes, act.actId) ? world.state.outcomes[act.actId] : undefined;
    if (remembered && !remembered.acknowledged) ack(act, remembered.outcome);
  }
  return summons;
}

function appendUnsummoned(actions: Action[], key: string, world: World, machine: MachineView, identity: MachineIdentity): void {
  const previous = world.state.registrations[key];
  if (machine.allocation && (machine.allocation.admittedPrincipalIds !== undefined || previous?.registration.standing === "not-summoned")) {
    actions.push({
      machineKey: key, kind: "Register", registration: {
        version: 1, machineName: machineName(key), organizationId: identity.organizationId, memberPrincipalId: identity.principalId,
        admittedPrincipalIds: admittedPrincipals(machine, identity), standing: "not-summoned", private: null,
      },
    });
  } else if (previous?.registration.standing === "not-summoned" && !previous.removed) {
    actions.push({ machineKey: key, kind: "RemoveRegistration", machineName: previous.registration.machineName });
  }
}

function appendPresence(
  actions: Action[], key: string, world: World, machine: MachineView, identity: MachineIdentity, latest: SpanView, acts: MemberAct[],
  summoned: boolean,
): void {
  if (summoned && latest.state === "terminal") return;
  const projected = summoned && interrupted(latest);
  const testimony = machine.testimony;
  const witnessed = machine.testimonyAgeSeconds !== null && machine.testimonyAgeSeconds <= READY_WITNESS_SECONDS;
  const ready = latest.state === "executing" && testimony?.readiness.state === "ready" && witnessed;
  const standing: Standing = latest.state === "terminal" ? "retired" :
    interrupted(latest) && !projected ? "resting" : ready ? "running" : "waking";
  const name = machineName(key);
  const address = testimony?.readiness.listen ?? machine.lastAddress ?? world.state.lastAddress[key];
  const retirement = world.state.retired[key];
  if (standing === "retired" && retirement?.epoch !== latest.reservationKey) {
    actions.push({ machineKey: key, kind: "ObserveRetired", epoch: latest.reservationKey, since: world.nowMs });
  }
  const expired = standing === "retired" && retirement?.epoch === latest.reservationKey &&
    world.nowMs - retirement.since >= REGISTRATION_RETAIN_SECONDS * 1000;
  if (expired) {
    if (!retirement.removed) actions.push({ machineKey: key, kind: "RemoveRegistration", machineName: name });
  } else if (address) {
    actions.push({
      machineKey: key, kind: "Register", registration: {
        version: 1, machineName: name, organizationId: identity.organizationId, memberPrincipalId: identity.principalId,
        admittedPrincipalIds: admittedPrincipals(machine, identity), standing, private: address,
      },
    });
  }

  const pending = ready && acts.some(act => act.kind === "pairing" && !Object.hasOwn(world.state.outcomes, act.actId));
  const minted = ready && testimony?.pairing.some(pair => pair.outcome === "minted" &&
    pair.expiresAt !== null && Date.parse(pair.expiresAt) > world.nowMs);
  const prior = machine.spans.find(span => span.spanIndex === latest.spanIndex - 1);
  const last = world.state.presence[key];
  const successor = Boolean(prior?.composition && latest.composition && prior.composition.releaseId !== latest.composition.releaseId);
  const firstWake = last?.conductionId !== latest.taskId || last.wakingProgress === "upgrading";
  const upgrading = Boolean(world.state.upgrades[key]) || (successor && firstWake);
  const presence: Presence = {
    conductionId: latest.taskId, machineName: name, machineKey: key, standing,
    brokerAddress: world.brokerAddress ?? (world.brokerMachineDomain ? `https://${name}.${world.brokerMachineDomain}` : ""),
    pairingStanding: pending ? "pending" : minted ? "minted" : "none",
    wakingProgress: standing === "running" ? "ready" : standing === "waking" ?
      (upgrading ? "upgrading" : latest.state === "executing" ? "booting" : "provisioning") : null,
  };
  if (!last || last.conductionId !== presence.conductionId || last.standing !== presence.standing ||
      last.pairingStanding !== presence.pairingStanding || last.wakingProgress !== presence.wakingProgress || last.brokerAddress !== presence.brokerAddress) {
    actions.push({ machineKey: key, kind: "PublishPresence", presence, ...(projected && { projected }) });
  }
}

function appendCodeHost(
  actions: Action[], key: string, machine: MachineView, identity: MachineIdentity, span: SpanView,
): void {
  const { address, testimony } = machine;
  if (span.state !== "executing" || !address || !testimony?.environmentPublicKey) return;
  const admitted = new Set(admittedPrincipals(machine, identity));
  const witnesses = new Map(testimony.codeHost?.map(witness => [witness.principalId, witness]));
  const principals = new Set([identity.principalId, ...witnesses.keys()]);
  for (const pair of testimony.pairing) {
    if (pair.outcome === "minted" && pair.principalId) principals.add(pair.principalId);
  }
  for (const principalId of principals) {
    const holder = principalId === identity.principalId;
    const departed = !admitted.has(principalId) || machine.withdrawn;
    actions.push({
      machineKey: key, kind: "ConveyCodeHost", taskId: span.taskId, address, principalId, holder,
      status: departed ? "departed" : holder && admitted.size === 1 ? "solo" : "shared",
      environmentPublicKey: testimony.environmentPublicKey, witness: witnesses.get(principalId),
      acknowledgements: testimony.acknowledgements,
    });
  }
}

export const COGNITION_ACK_WAIT_MS = 45_000;
export const COGNITION_RECHECK_MS = 15 * 60_000;

function appendCognition(actions: Action[], key: string, world: World, machine: MachineView, span: SpanView): void {
  const { address, testimony } = machine;
  if (span.state !== "executing" || !address || !testimony?.environmentPublicKey || machine.withdrawn ||
      testimony.cognition.instances.length > 0) return;
  const prior = world.state.cognition[span.taskId];
  if (prior) {
    const answered = !prior.refused && testimony.acknowledgements.some(ack => ack.commandId === prior.commandId);
    const quiet = prior.refused || answered ? COGNITION_RECHECK_MS : COGNITION_ACK_WAIT_MS;
    if (world.nowMs - prior.sentAt < quiet) return;
  }
  actions.push({
    machineKey: key, kind: "ConveyCognition", taskId: span.taskId, address,
    environmentPublicKey: testimony.environmentPublicKey, acknowledgements: testimony.acknowledgements,
  });
}

export function commandReceiptKey(taskId: string, commandId: string): string {
  return JSON.stringify([taskId, commandId]);
}

export function decide(world: World): Action[] {
  const actions: Action[] = Object.entries(world.state.pendingUsage).map(([key, pending]) => ({
    machineKey: "", kind: "RecordUsage", key, ...pending,
  }));
  const allocations = new Map(world.allocations.map(allocation => [keyOf(allocation), allocation]));
  const identities = new Map(Object.entries(world.state.machines));
  for (const [key, machine] of Object.entries(world.machines)) {
    const identity = machine.allocation ?? machine.identity;
    if (identity) identities.set(key, identity);
  }
  for (const [key, allocation] of allocations) {
    identities.set(key, { ...allocation, machineReservation: allocation.machineReservation ?? allocation.allocationId });
  }
  const acts = new Map<string, MemberAct[]>();
  const seen = new Set<string>();
  for (const act of world.acts) {
    if (seen.has(act.actId)) continue;
    seen.add(act.actId);
    const key = machineForAct(act, identities);
    if (!key) {
      actions.push({ machineKey: "", kind: "AckAct", actId: act.actId, outcome: refused("not-entitled") });
      continue;
    }
    const existing = acts.get(key) ?? [];
    existing.push(act);
    acts.set(key, existing);
  }

  const keys = new Set([...Object.keys(world.machines), ...allocations.keys(), ...acts.keys()]);
  for (const key of [...keys].sort()) {
    const machineActs = [...(acts.get(key) ?? [])].sort((a, b) => a.at.localeCompare(b.at) || a.actId.localeCompare(b.actId));
    const machine: MachineView = world.machines[key] ?? {
      allocation: allocations.get(key) ?? null, spans: [], address: null, testimony: null,
      testimonyAgeSeconds: null, lastAddress: null,
    };
    const latest = latestSpan(machine.spans);
    const acks: Action[] = [];
    const summoned = appendLifecycle(actions, acks, key, world, machine, machineActs, latest);
    const identity = machine.allocation ?? machine.identity ?? world.state.machines[key] ?? machineActs[0];
    if (latest && identity) appendPresence(actions, key, world, machine, identity, latest, machineActs, summoned);
    actions.push(...acks);
    if (latest && identity) {
      appendCodeHost(actions, key, machine, identity, latest);
      appendCognition(actions, key, world, machine, latest);
    } else if (identity) {
      appendUnsummoned(actions, key, world, machine, identity);
    }

    if (identity) {
      const witnesses = [...(machine.priorWitnesses ?? [])];
      if (latest && machine.testimony) witnesses.push({ span: latest, testimony: machine.testimony });
      for (const { span, testimony } of witnesses) {
        const prev = world.state.attested;
        const { facts, next } = foldUsage(prev, testimony, {
          ...identity, machineTaskSpan: span.taskId, reservationKey: span.reservationKey,
        });
        const byKey = new Map(facts.map(fact => [usageKey(span.reservationKey, fact.instanceId), fact]));
        for (const [sampleKey, sample] of Object.entries(next)) {
          if (prev[sampleKey] !== sample && !Object.hasOwn(world.state.pendingUsage, sampleKey)) {
            actions.push({ machineKey: key, kind: "RecordUsage", key: sampleKey, sample, fact: byKey.get(sampleKey) });
          }
        }
      }
    }
    if (latest?.state === "executing" && machine.address && machine.testimony) {
      const instances = machine.testimony.cognition.instances;
      for (const signal of machine.retireSignals ?? world.retireSignals) {
        if (signal.specification !== "provided_cognition" ||
            !instances.some(instance => instance.providerKey === signal.provider && instance.status !== "retired")) continue;
        const commandId = sha256hex(["retire", signal.provider, signal.withdrawnRevision].join("\0"));
        if (world.state.sentCommands[commandReceiptKey(latest.taskId, commandId)]) continue;
        actions.push({
          machineKey: key, kind: "SendCommand", address: machine.address, taskId: latest.taskId,
          command: { version: SUPERVISOR_PROTOCOL_VERSION, commandId, kind: "retire-provider-instance", providerKey: signal.provider },
        });
      }
    }
  }

  appendSeats(actions, world, identities);
  for (const actId of Object.keys(world.state.pairing).sort()) {
    const demand = world.state.pairing[actId];
    if (!seen.has(actId) && world.nowMs - demand.startedAt >= PAIRING_WAIT_SECONDS * 1000) {
      actions.push({ machineKey: "", kind: "DiscardPairing", actId });
    }
  }
  for (const actId of Object.keys(world.state.pairingCleanup).sort()) {
    actions.push({ machineKey: "", kind: "DrainPairing", actId, cleanup: world.state.pairingCleanup[actId] });
  }
  return actions;
}
