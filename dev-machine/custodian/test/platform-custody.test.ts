// sdlc:claim node:dev-machine-custodian
import assert from "node:assert/strict";
import { test } from "node:test";
import { parseEnvelope } from "../../../ade-compositions/t3-code/supervisor/protocol.ts";
import { sealPairing } from "../../../ade-compositions/t3-code/supervisor/pairing/seal.ts";
import { createPlatformPorts, platformConfig } from "../src/adapters/platform.ts";
import { CONFIDENTIAL_INPUT_COGNITION } from "../src/constants.ts";
import { converge, readWorld } from "../src/converge.ts";
import { runCustodian } from "../src/main.ts";
import type { CognitionUsageFact, MemberAct, OpenAndDispatchInput, Presence } from "../src/model.ts";
import { machineKey, machineName, reservationKey, sha256hex } from "../src/names.ts";
import { PortRefusal, PortTransportFault } from "../src/ports.ts";
import { act, fakes, pairingRecipient, testimony, world } from "./fakes.ts";
import { fakePlatform, publishedComposition, rejection, success } from "./platform-server.ts";

const projectId = "project-1";
const organizationId = "customer-1";
const principalId = "member-1";
const at = "2026-12-01T09:00:00Z";
const devEnvironment = "env-1";
const scopedReservation = "machine:customer-1:env-1";
const packageName = "composition-package-t3-code";
const identity = { organizationId, devEnvironment, projectId, principalId, machineReservation: scopedReservation };
const key = machineKey(organizationId, devEnvironment);
const memberAct: MemberAct = { ...identity, kind: "arrival", actId: "act-1", sessionRef: "session-private", at };
const allocationPolicy = {
  realization: "aws-ec2/aws-ec2", composition_package: packageName, composition_version_policy: "hold",
  span_ceiling_seconds: 7200,
  recovery_grade: "disk-only", rest_horizon_seconds: 900, dormancy_retention_seconds: 86400, cognition_bindings: [],
};
const entitlementPath = "/organizations/customer-1/dev-environment/entitlement?component_name=machine";
const entitlement = {
  organization_id: organizationId, component_name: "machine", revision_witness: "rev-2",
  policy: allocationPolicy,
};
const entitlementRead = {
  method: "GET", path: entitlementPath,
  response: success({ ...entitlement, dev_environments: [{
    dev_environment: devEnvironment, project_id: projectId, project_name: "origin", branch_name: "dev",
    parent_branch_name: "main", holder_principal_id: principalId, machine_reservation: scopedReservation,
    standing: "allocated", configuration: { cognition_standing: "provided" },
    establishment: { act_id: "est-1", kind: "member", actor_principal_id: principalId, established_at: at },
  }] }),
};
const input: OpenAndDispatchInput = {
  reservationKey: reservationKey(key, 1), continuationOf: null, recoveryGrade: "resumable",
  composition: {
    releaseId: packageName + ":v1", definitionPath: "t3-code", snapshotDigest: "a".repeat(64),
    snapshotLocator: "https://artifacts.invalid/package.tar", closureIdentity: "closure",
  },
  inputAssignment: { machine_key: key, rest_horizon_seconds: 900 },
  confidentialInputNames: [CONFIDENTIAL_INPUT_COGNITION],
};
const recordedPin = { package: packageName, version: "v1", archive_sha256: "a".repeat(64) };
const recordedComposition = {
  ...input.composition, definitionPath: "", snapshotLocator: "", closureIdentity: "",
};

function portsFor(url: string) {
  return createPlatformPorts(platformConfig({
    CUSTODIAN_PLATFORM_URL: url, CUSTODIAN_PLATFORM_API_SECRET: "operator-test",
    CUSTODIAN_ORGANIZATION_ID: organizationId, CUSTODIAN_OFFERING_COMPONENT: "machine",
    CUSTODIAN_COMPOSITION_PACKAGE: packageName, CUSTODIAN_WITNESS_HORIZON_SECONDS: "90",
  }));
}

function conduction(id: string, status: string, extra: object = {}) {
  return {
    conduction_id: id, machine_reservation: scopedReservation, run_status: status,
    allocation_state: { effective: true, provisioned: status !== "opened" }, demands: [], ...extra,
  };
}

function read(selector: object, data?: unknown) {
  return {
    method: "POST", path: "/tasks/conduction-read", body: { organization_id: organizationId, ...selector },
    response: success(data),
  };
}

function demand(id: string, requestId: string, kind: string, evidence: object = {}) {
  return {
    method: "POST", path: "/tasks/conduction-demand",
    body: { organization_id: organizationId, conduction_id: id, request_id: requestId, kind, ...evidence },
    response: success({ id: "demand-" + requestId, request_id: requestId, kind, created_at: at }),
  };
}

test("opens one conduction with exact allocation, published pin and witnessed act coordinates", async t => {
  const opening = {
    method: "POST", path: "/tasks/conduction-open",
    body: {
      request_id: "act-1", organization_id: "customer-1",
      machine: { offering_component: "machine", holder_principal: "member-1", dev_environment: "env-1" },
      anchor: { project: "origin", branch: "dev" },
      composition: { reference: "composition-package-t3-code:v1", digest: "a".repeat(64) },
      provider_relationship: "machine", allocation_evidence: { revision_witness: "rev-2" },
      summoning_act: { actor_principal: "member-1", kind: "arrival", observed_instant: at },
      input_document: { machine_key: key, rest_horizon_seconds: 900 },
      lifecycle: { span_ceiling_seconds: 7200, recovery_grade: "disk-only" },
    },
    response: success({ conduction_id: "span-1", machine_reservation: scopedReservation, disposition: "opened" }),
  };
  const origin = await fakePlatform(t, [
    entitlementRead, opening, read({ conduction_id: "span-1" }, conduction("span-1", "opened")),
    { ...opening, response: success({
      conduction_id: "span-1", machine_reservation: scopedReservation, disposition: "conduction-exists",
    }) },
    read({ conduction_id: "span-1" }, conduction("span-1", "running", { composition: recordedPin })),
  ]);
  const ports = portsFor(origin);
  const [allocation] = await ports.entitlement.approvedAllocations();
  const span = await ports.tasks.openAndDispatch(input, { allocation, act: memberAct });
  assert.deepEqual(span, {
    taskId: "span-1", reservationKey: input.reservationKey, spanIndex: 1, state: "reserved",
    composition: input.composition, terminalClass: null, restingSince: null, executingSince: null,
  });
  const existing = await ports.tasks.openAndDispatch(input, { allocation, act: memberAct });
  assert.equal(existing.state, "executing");
  assert.deepEqual(existing.composition, recordedComposition);
  await assert.rejects(ports.tasks.openAndDispatch({
    ...input, inputAssignment: { [CONFIDENTIAL_INPUT_COGNITION]: "must-not-leave-process" },
  }, { allocation, act: memberAct }), { name: "PortRefusal", kind: "input-refused" });
});

test("reads material-free custody by reservation and follows the recorded predecessor", async t => {
  const created = { id: "resume-last", request_id: "start-1", kind: "resume", created_at: at };
  const origin = await fakePlatform(t, [
    read({ machine_reservation: scopedReservation }, conduction("span-2", "running", {
      composition: recordedPin,
      continuation_of: "span-1", environment_status: { started_at: "2026-12-01T08:30:00Z" },
      demands: [{ ...created, settled_at: "2026-12-01T09:01:00Z", settlement: "running" }],
    })),
    read({ conduction_id: "span-1" }, conduction("span-1", "cancelled", {
      composition: { ...recordedPin, version: "v0", archive_sha256: "b".repeat(64) },
    })),
    { ...read({ machine_reservation: scopedReservation }), status: 400, response: rejection("conduction-absent") },
    { ...read({ machine_reservation: scopedReservation }), status: 400, response: rejection("provided-path-absent") },
  ]);
  const { tasks } = portsFor(origin);
  const spans = await tasks.listSpans(key, identity);
  assert.deepEqual(spans.map(({ taskId, state, terminalClass, spanIndex, executingSince }) =>
    ({ taskId, state, terminalClass, spanIndex, executingSince })), [
    { taskId: "span-1", state: "terminal", terminalClass: "cancelled", spanIndex: 1, executingSince: null },
    { taskId: "span-2", state: "executing", terminalClass: null, spanIndex: 2, executingSince: "2026-12-01T09:01:00Z" },
  ]);
  assert.deepEqual(spans.map(span => span.composition), [
    { ...recordedComposition, releaseId: packageName + ":v0", snapshotDigest: "b".repeat(64) },
    recordedComposition,
  ]);
  assert.ok(spans.every(span => span.restingSince === null));
  assert.deepEqual(await tasks.listSpans(key, identity), []);
  await assert.rejects(tasks.listSpans(key, identity), { name: "PortRefusal", kind: "provided-path-absent" });
});

test("reads a legacy span without a recorded composition pin", async t => {
  const origin = await fakePlatform(t, [
    read({ machine_reservation: scopedReservation }, conduction("span-1", "running")),
  ]);
  const [span] = await portsFor(origin).tasks.listSpans(key, identity);
  assert.equal(span.composition, null);
});

test("a paused span with an unsettled resume demand reads as in transition, not at rest", async t => {
  const pending = { id: "resume-open", request_id: "start-1", kind: "resume", created_at: at };
  const settled = { ...pending, settled_at: at, settlement: "running" };
  const origin = await fakePlatform(t, [
    read({ machine_reservation: scopedReservation }, conduction("span-1", "paused", { demands: [pending] })),
    read({ machine_reservation: scopedReservation }, conduction("span-1", "paused", { demands: [settled] })),
  ]);
  const { tasks } = portsFor(origin);
  assert.deepEqual((await tasks.listSpans(key, identity)).map(span => span.state), ["dispatched"]);
  assert.deepEqual((await tasks.listSpans(key, identity)).map(span => span.state), ["suspended"]);
});

test("records pause, witnessed resume and named cancellation through conduction demands", async t => {
  const priorResume = {
    id: "resume-last", request_id: "last-wake", kind: "resume", created_at: at, settled_at: at, settlement: "running",
  };
  const startAct: MemberAct = { ...memberAct, kind: "start", actId: "start-1" };
  const resume = demand("span-2", "start-1", "resume", {
    summoning_act: { actor_principal: "member-1", kind: "start", observed_instant: at },
  });
  const paused = read({ conduction_id: "span-2" }, conduction("span-2", "paused"));
  const origin = await fakePlatform(t, [
    read({ conduction_id: "span-2" }, conduction("span-2", "running", { demands: [priorResume] })),
    demand("span-2", "5ecdaf105f232f3157ae10ccdd3abea410eecd27142627f0d824197a74b70813", "pause"),
    paused, resume,
    paused, demand("span-2", "retire-1", "cancel", { conclusion: { cause: "member-retire", evidence_reference: "retire-1" } }),
    paused, demand("span-2", "upgrade-1", "cancel", { conclusion: { cause: "span-upgrade", evidence_reference: "upgrade-1" } }),
    paused, { ...resume, status: 400, response: rejection("kind-inadmissible-in-state") },
    paused,
  ]);
  const { tasks } = portsFor(origin);
  await tasks.suspend("span-2", "rest-election");
  await tasks.resume("span-2", startAct);
  await tasks.retire("span-2", "member-act", { ...memberAct, actId: "retire-1", kind: "retire" });
  await tasks.retire("span-2", "upgrade", { ...memberAct, actId: "upgrade-1", kind: "upgrade" });
  await assert.rejects(tasks.resume("span-2", startAct), {
    name: "PortRefusal", kind: "kind-inadmissible-in-state", retryable: false,
  });
  await assert.rejects(tasks.resume("span-2"), { name: "PortRefusal", kind: "evidence-absent" });
  await assert.rejects(tasks.resume("span-2", { ...startAct, devEnvironment: "somebody-elses-env" }), {
    name: "PortRefusal", kind: "conduction-coordinate-mismatch",
  });
});

test("cancels an expired dormancy with a stable evidence reference", async t => {
  const restingSince = "2026-12-01T09:05:00Z";
  const pause = { id: "pause-1", request_id: "rest-1", kind: "pause", created_at: at, settled_at: restingSince, settlement: "paused" };
  const evidenceReference = JSON.stringify({ machine_reservation: scopedReservation, resting_since: restingSince });
  const requestId = sha256hex(JSON.stringify(["cancel", "span-2", evidenceReference]));
  const origin = await fakePlatform(t, [
    read({ conduction_id: "span-2" }, conduction("span-2", "paused", { demands: [pause] })),
    demand("span-2", requestId, "cancel", {
      conclusion: { cause: "dormancy-expiry", evidence_reference: evidenceReference },
    }),
    read({ conduction_id: "span-2" }, conduction("span-2", "cancelled")),
    read({ conduction_id: "span-2" }, conduction("span-2", "paused")),
  ]);
  const { tasks } = portsFor(origin);
  await tasks.retire("span-2", "dormancy-expiry");
  await tasks.retire("span-2", "dormancy-expiry");
  await tasks.retire("span-2", "dormancy-expiry");
});

const offeringPath = "/organizations/customer-1/dev-environment/offerings/machine";
const pendingPath = offeringPath + "/member-acts/pending";

test("reads pending acts and acknowledges served and refused outcomes on their scoped paths", async t => {
  const pending = { method: "GET", path: pendingPath };
  const refused = { kind: "refused", name: "not-entitled" } as const;
  const incomplete = { kind: "refused", name: "policy-incomplete-rest_horizon_seconds" } as const;
  const origin = await fakePlatform(t, [
    { ...pending, response: success({ acts: [memberAct], conductions: [] }) },
    {
      method: "POST", path: offeringPath + "/member-acts/act-1/acknowledge",
      body: { kind: "served" }, response: success({ kind: "served" }),
    },
    {
      method: "POST", path: offeringPath + "/member-acts/act-2/acknowledge",
      body: refused, response: success(refused),
    },
    {
      method: "POST", path: offeringPath + "/member-acts/act-2/acknowledge", body: { kind: "served" },
      status: 400, response: rejection("member-act-conflict"),
    },
    {
      method: "POST", path: offeringPath + "/member-acts/act-3/acknowledge",
      body: incomplete, response: success(incomplete),
    },
    { ...pending, response: success({ acts: [], conductions: [] }) },
  ]);
  const { acts } = portsFor(origin);
  assert.deepEqual(await acts.pending(), [memberAct]);
  await acts.acknowledge("act-1", { kind: "served" });
  await acts.acknowledge("act-2", refused);
  await assert.rejects(acts.acknowledge("act-2", { kind: "served" }), {
    name: "PortRefusal", kind: "member-act-conflict", retryable: false,
  });
  await acts.acknowledge("act-3", { kind: "refused", name: "policy-incomplete:rest_horizon_seconds" });
  assert.deepEqual(await acts.pending(), []);
});

const runAddressPath = offeringPath + "/conductions/span-1/run-address";
const withdrawalPath = offeringPath + "/custody-withdrawal";
const presencePath = offeringPath + "/presence";
const pairingPath = offeringPath + "/pairing/deliver";
const usagePath = offeringPath + "/cognition-usage/attest";
const address = { bucket: "carrier", runPrefix: "machine/run" };
const presence: Presence = {
  conductionId: "span-1", devEnvironment, machineName: machineName(key), machineKey: key, standing: "running",
  brokerAddress: "https://machines.example", pairingStanding: "pending", wakingProgress: "ready",
};
const fact: CognitionUsageFact = {
  organizationId, projectId, provider: { specification: "provided_cognition", provider: "xai" },
  modelGroup: null, modelIdentity: null, machineTaskSpan: "span-1", memberPrincipalId: principalId,
  instanceId: "provided-xai", witness: "ade-resident-supervisor", observedAt: at, watermark: 7,
  factors: { requests: 2, tokens: { input: 42, output: 0, cache: 10 } },
};
const usage = {
  method: "POST", path: usagePath, body: fact,
  response: success({ fact_id: "provided-cognition/recorded" }),
};
const retireSignal = { specification: "provided_cognition", provider: "xai", withdrawnRevision: "rev-2" };
const withdrawal = {
  method: "GET", path: withdrawalPath, response: success({ conductions: [
    {
      conduction_id: "old-span", machine_reservation: scopedReservation, principal_id: principalId,
      effective: true, provisioned: true, revision_witness: "rev-1",
      retire_signals: [{ ...retireSignal, withdrawnRevision: "rev-1" }],
    },
    {
      conduction_id: "span-1", machine_reservation: scopedReservation, principal_id: principalId,
      effective: true, provisioned: true, revision_witness: "rev-2", retire_signals: [retireSignal],
    },
  ] }),
};

test("uses recorded lane addresses and maps missing carriage separately from named read refusals", async t => {
  const origin = await fakePlatform(t, [
    { method: "GET", path: runAddressPath, response: success({ address: null }) },
    { method: "GET", path: runAddressPath, status: 400, response: rejection("conduction-absent") },
    { method: "GET", path: withdrawalPath, status: 503, response: rejection("platform_unavailable") },
    withdrawal,
  ]);
  const { runAddresses, custody } = portsFor(origin);
  assert.equal(await runAddresses.laneAddress("span-1"), null);
  await assert.rejects(runAddresses.laneAddress("span-1"), { name: "PortRefusal", kind: "conduction-absent" });
  await assert.rejects(custody.retireSignals(identity, "span-1"), {
    name: "PortTransportFault", status: 503, retryable: true,
  });
  assert.deepEqual(await custody.retireSignals(identity, "unseated-span"), []);
});

test("replays an identical usage fact and surfaces conflicting changes for the same watermark", async t => {
  const conflicting = { ...fact, factors: { ...fact.factors, requests: 3 } };
  const origin = await fakePlatform(t, [
    usage, usage,
    { ...usage, body: conflicting, status: 400, response: rejection("attestation-conflict") },
    { method: "POST", path: presencePath, body: presence, status: 400, response: rejection("presence-stale") },
  ]);
  const ports = portsFor(origin);
  await ports.usage.attest(fact);
  await ports.usage.attest(fact);
  await assert.rejects(ports.usage.attest(conflicting), { name: "PortRefusal", kind: "attestation-conflict" });
  await assert.rejects(ports.presence.publish(presence), { name: "PortRefusal", kind: "presence-stale" });
});

test("completes the first convergence tick and acknowledges pairing only after delivery", async t => {
  const { designated } = await publishedComposition(t);
  const pairingAct = {
    ...memberAct, kind: "pairing", actId: "pair-act", sessionRef: "pair-act",
    recipientPublicKey: pairingRecipient.publicKey,
  };
  const commandId = sha256hex(pairingAct.sessionRef);
  const expiresAt = "2026-12-01T09:30:00Z";
  const sealed = sealPairing("https://pairing.example/secret", pairingAct.recipientPublicKey, commandId);
  const envelope = parseEnvelope(JSON.parse(Buffer.from(sealed).toString("utf8")), commandId);
  const delivery = { sessionRef: pairingAct.sessionRef, conductionId: "span-1", envelope, expiresAt };
  const outcome = { kind: "served" } as const;
  const tickReads = [
    [
      entitlementRead,
      { method: "GET", path: pendingPath, response: success({ acts: [pairingAct], conductions: [] }) },
      { method: "GET", path: "/releases/composition-package-t3-code/designation", response: success(designated) },
      { method: "GET", path: offeringPath + "/seats/pending", response: success({ seats: [] }) },
    ],
    [read({ machine_reservation: scopedReservation }, conduction("span-1", "running"))],
    [withdrawal, { method: "GET", path: runAddressPath, response: success({ address }) }],
  ];
  const origin = await fakePlatform(t, [
    ...tickReads.map(batch => [...batch]),
    { method: "POST", path: presencePath, body: presence, response: success(presence) },
    usage,
    ...tickReads.map(batch => [...batch]),
    { method: "POST", path: pairingPath, body: delivery, response: success({}) },
    {
      method: "POST", path: offeringPath + "/member-acts/pair-act/acknowledge",
      body: outcome, response: success(outcome),
    },
    {
      method: "POST", path: pairingPath, body: { ...delivery, conductionId: "foreign-span" },
      status: 400, response: rejection("pairing-delivery-conflict"),
    },
  ]);
  const fixture = fakes(world({ nowMs: Date.parse(at) }));
  let witness = testimony({
    sequence: 7, reportedAt: at,
    cognition: { observability: "per-instance", instances: [{
      providerKey: "xai", instanceId: "provided-xai", status: "configured", detail: null,
      consumption: { requests: 2, tokens: { input: 42, output: 0, cache: 10 }, since: at },
    }] },
  });
  fixture.ports.lane.readTestimony = async received => {
    assert.deepEqual(received, address);
    return witness;
  };
  const ports = { ...fixture.ports, ...portsFor(origin) };
  const reports: string[] = [];
  const report = (event: string) => reports.push(event);
  const options = { brokerAddress: presence.brokerAddress };
  await converge(ports, await readWorld(ports, options), report);
  const first = await ports.state.read();
  assert.deepEqual(first.outcomes, {});
  assert.equal(first.pairing[pairingAct.actId].sent, true);
  assert.deepEqual(first.presence, { [key]: presence });
  assert.deepEqual(first.attested, {
    [reservationKey(key, 1) + "|provided-xai"]: { watermark: 7, requests: 2, tokens: fact.factors.tokens },
  });
  assert.deepEqual(fixture.registrations.map(registration => registration.machineName), [presence.machineName]);
  assert.deepEqual(fixture.commands, [
    {
      version: 1, kind: "pairing-mint", commandId, principalId: pairingAct.principalId, recipientPublicKey: pairingAct.recipientPublicKey,
      ttlSeconds: 1800, label: "sdlc-pair-act",
    },
    {
      version: 1, kind: "retire-provider-instance", providerKey: "xai",
      commandId: sha256hex("retire\0xai\0rev-2"),
    },
  ]);
  assert.deepEqual(reports, []);

  fixture.pairing.set(commandId, sealed);
  witness = { ...witness, pairing: [{ commandId, outcome: "minted", at, expiresAt, detail: null }] };
  await converge(ports, await readWorld(ports, options), report);
  const second = await ports.state.read();
  assert.deepEqual(second.outcomes, { "pair-act": { outcome, acknowledged: true } });
  assert.deepEqual(second.pairing, {});
  assert.equal(fixture.pairing.size, 0);
  assert.deepEqual(reports, []);
  await assert.rejects(ports.pairing.deliver({ ...delivery, conductionId: "foreign-span" }), {
    name: "PortRefusal", kind: "pairing-delivery-conflict",
  });
});

test("acknowledges a named lifecycle refusal without replaying the refused operation", async () => {
  const arrival = act("arrival");
  const view = world({ acts: [arrival] });
  const { ports, acknowledgements } = fakes(view);
  let attempts = 0;
  ports.tasks.openAndDispatch = async () => {
    attempts++;
    throw new PortRefusal("allocation-absent");
  };
  await converge(ports, view);
  await converge(ports, view);
  assert.equal(attempts, 1);
  assert.deepEqual(acknowledgements, [{ actId: arrival.actId, outcome: { kind: "refused", name: "allocation-absent" } }]);
});

test("distinguishes an unrepeatable read refusal from a retryable tick fault", async () => {
  const { ports } = fakes(world());
  const reports: string[] = [];
  ports.acts.pending = async () => { throw new PortRefusal("operator-identity-required"); };
  await assert.rejects(runCustodian(ports, { report: event => reports.push(event) }), {
    kind: "operator-identity-required",
  });
  assert.equal(reports.length, 0);
  const controller = new AbortController();
  ports.acts.pending = async () => { throw new PortTransportFault(503); };
  await runCustodian(ports, {
    signal: controller.signal,
    report(event) { reports.push(event); controller.abort(); },
  });
  assert.deepEqual(reports, ["custodian-tick-retry"]);
});
