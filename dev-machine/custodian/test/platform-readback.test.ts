// sdlc:claim node:dev-machine-custodian
import assert from "node:assert/strict";
import { test } from "node:test";
import { generateEnvironmentKey } from "../../../ade-compositions/t3-code/supervisor/pairing/seal.ts";
import { platformOffering } from "../src/adapters/platform-offering.ts";
import { CODE_HOST_STANDING_PROBE_MS } from "../src/code-host.ts";
import { converge } from "../src/converge.ts";
import { sha256hex } from "../src/names.ts";
import { fakes, key, now, span, testimony, world } from "./fakes.ts";
import { PlatformHttp } from "../src/adapters/platform-http.ts";
import { platformComposition, platformEntitlement } from "../src/adapters/platform-readback.ts";
import { PortRefusal, PortTransportFault } from "../src/ports.ts";
import { fakePlatform, publishedComposition, rejection, success } from "./platform-server.ts";

const scope = {
  organizationId: "customer-1", componentName: "dev machine", witnessHorizonSeconds: 90,
};
const entitlementPath = "/organizations/customer-1/dev-environment/entitlement?component_name=dev+machine";
const policy = {
  realization: "aws-ec2/aws-ec2", composition_package: "composition-package-t3-code",
  composition_version_policy: "current",
  span_ceiling_seconds: 7200, recovery_grade: "disk-only", rest_horizon_seconds: 900,
  dormancy_retention_seconds: 86400, cognition_bindings: [], allocation_mode: "personal-persistent",
};
const entitlement = {
  organization_id: "customer-1", component_name: "dev machine", revision_witness: "revision-2",
  policy,
  dev_environments: [
    {
      dev_environment: "env-1", project_id: "project-id", project_name: "origin", branch_name: "dev",
      parent_branch_name: "main", holder_principal_id: "holder", machine_reservation: "machine:customer-1:env-1",
      standing: "allocated", configuration: { cognition_standing: "provided" },
      establishment: { act_id: "act-1", kind: "member", actor_principal_id: "holder", established_at: "2026-12-14T10:00:00Z" },
    },
    {
      dev_environment: "env-2", project_id: "project-id", project_name: "origin", branch_name: "dev-2",
      parent_branch_name: "main", holder_principal_id: "other", machine_reservation: "machine:customer-1:env-2",
      standing: "preparing",
      establishment: { act_id: "act-2", kind: "genesis", actor_principal_id: "other", established_at: "2026-12-14T10:00:00Z" },
    },
  ],
};
const entitlementRead = { method: "GET", path: entitlementPath, response: success(entitlement) };

test("seats allocated dev environments from the operator entitlement read", async t => {
  const origin = await fakePlatform(t, [entitlementRead]);
  const { reader } = platformEntitlement(new PlatformHttp(origin, "operator-test"), scope);
  const allocations = await reader.approvedAllocations();
  assert.equal(allocations.length, 1);
  const [approved] = allocations;
  assert.equal(approved.principalId, "holder");
  assert.equal(approved.devEnvironment, "env-1");
  assert.equal(approved.projectId, "project-id");
  assert.equal(approved.projectName, "origin");
  assert.equal(approved.branchName, "dev");
  assert.equal(approved.allocationId, "machine:customer-1:env-1");
  assert.equal(approved.machineReservation, "machine:customer-1:env-1");
  assert.equal(approved.offering.revisionWitness, "revision-2");
  assert.deepEqual(approved.configuration.power_policy, {
    span_ceiling_seconds: 7200, rest_horizon_seconds: 900, dormancy_retention_seconds: 86400, witness_horizon_seconds: 90,
  });
  assert.deepEqual(await reader.withdrawnPrincipals(), []);
});

test("maps named domain and identity refusals once and classifies actual transport faults as retryable", async t => {
  const request = { method: "GET", path: entitlementPath };
  const origin = await fakePlatform(t, [
    { ...request, status: 503, response: rejection("operator-service-undesignated") },
    { ...request, status: 403, response: rejection("identity_untrusted") },
    { ...request, status: 503, response: rejection("platform_unavailable") },
    { ...request, disconnect: true },
    entitlementRead,
  ]);
  const { reader } = platformEntitlement(new PlatformHttp(origin, "operator-test"), scope);
  await assert.rejects(reader.approvedAllocations(), { name: "PortRefusal", kind: "operator-service-undesignated", retryable: false });
  await assert.rejects(reader.approvedAllocations(), { name: "PortRefusal", kind: "identity_untrusted", retryable: false });
  await assert.rejects(reader.approvedAllocations(), { name: "PortTransportFault", status: 503, retryable: true });
  await assert.rejects(reader.approvedAllocations(), PortTransportFault);
  assert.equal((await reader.approvedAllocations()).length, 1);
});

test("refuses an allocated environment without evidence or with a foreign reservation", async t => {
  const [allocated] = entitlement.dev_environments;
  const origin = await fakePlatform(t, [
    { ...entitlementRead, response: success({ ...entitlement, dev_environments: [{
      ...allocated, configuration: undefined,
    }] }) },
    { ...entitlementRead, response: success({ ...entitlement, dev_environments: [{
      ...allocated, machine_reservation: "machine:customer-1:other-env",
    }] }) },
  ]);
  const { reader } = platformEntitlement(new PlatformHttp(origin, "operator-test"), scope);
  await assert.rejects(reader.approvedAllocations(), { name: "PortRefusal", kind: "entitlement-allocation-incomplete" });
  await assert.rejects(reader.approvedAllocations(), { name: "PortRefusal", kind: "entitlement-reservation-invalid" });
});

test("resolves a designation and verifies its TAR meaning without forwarding the operator project secret", async t => {
  const { designated, seen } = await publishedComposition(t);
  const { package: packageName, composition: { uri, archive_sha256: digest } } = designated;
  const path = "/releases/composition-package-t3-code/designation";
  const origin = await fakePlatform(t, [
    { method: "GET", path, response: success(designated) },
    { method: "GET", path, response: success(designated) },
    { method: "GET", path, response: success({
      ...designated, composition: { ...designated.composition, archive_sha256: "0".repeat(64) },
    }) },
    { method: "GET", path, status: 400, response: rejection("undesignated") },
  ]);
  const source = platformComposition(new PlatformHttp(origin, "operator-test"), packageName);
  const release = {
    releaseId: "composition-package-t3-code:release-1", snapshotDigest: digest, snapshotLocator: uri,
    definitionPath: "t3-code", closureIdentity: "closure-1",
  };
  assert.deepEqual(await source.current(), release);
  assert.deepEqual(await source.current(), release);
  await assert.rejects(source.current(), { name: "PortRefusal", kind: "composition-unresolvable" });
  await assert.rejects(source.current(), (error: unknown) => error instanceof PortRefusal && error.kind === "undesignated");
  assert.deepEqual(seen, [["GET", "/artifact.tar", undefined, undefined], ["GET", "/artifact.tar", undefined, undefined]]);
});

test("relays sealed credentials unchanged, supersedes on renewal and retires on withdrawal", async t => {
  const environment = generateEnvironmentKey();
  const address = "/organizations/customer-1/dev-environment/offerings/dev%20machine/conductions/task-1/code-host-facet";
  const firstId = sha256hex(JSON.stringify(["code-host", "task-1", "principal", now, null]));
  const secondId = sha256hex(JSON.stringify(["code-host", "task-1", "principal", now + 1000, firstId]));
  const thirdId = sha256hex(JSON.stringify(["code-host", "task-1", "principal", now + 1000 + CODE_HOST_STANDING_PROBE_MS, secondId]));
  const expiresAt = new Date(now + 1000).toISOString();
  const renewedUntil = new Date(now + 3_600_000).toISOString();
  const envelope = (commandId: string) => ({
    version: 1, commandId, ephemeralPublicKey: generateEnvironmentKey().publicKey,
    nonce: Buffer.alloc(12, 1).toString("base64"), ciphertext: Buffer.alloc(30, 2).toString("base64"),
    tag: Buffer.alloc(16, 3).toString("base64"),
  });
  const first = envelope(firstId);
  const renewed = envelope(secondId);
  const request = (commandId: string, extra = {}) => ({
    method: "POST", path: address, body: { environmentPublicKey: environment.publicKey, commandId, ...extra },
  });
  const origin = await fakePlatform(t, [
    { ...request(firstId), response: success({ sealed: first, expiresAt }) },
    { ...request(secondId, { observedExpiredAt: expiresAt }), response: success({ sealed: renewed, expiresAt: renewedUntil }) },
    { ...request(thirdId), status: 409, response: rejection("connection-absent") },
  ]);
  const view = world({}, {
    spans: [span("executing")], testimony: testimony({ environmentPublicKey: environment.publicKey }),
  });
  const fixture = fakes(view);
  fixture.ports.codeHost = platformOffering(new PlatformHttp(origin, "operator-test"), scope).codeHost;
  const tick = () => converge(fixture.ports, view, assert.fail);
  const machine = view.machines[key];
  await tick();
  assert.deepEqual(fixture.commands[0], {
    version: 1, commandId: firstId, kind: "member-code-host-facet", principalId: "principal",
    defaultForMachineUser: true, sealed: first,
  });
  view.nowMs += 1000;
  machine.testimony = testimony({
    environmentPublicKey: environment.publicKey,
    codeHost: [{ principalId: "principal", status: "expired", commandId: firstId, expiresAt }],
  });
  await tick();
  assert.deepEqual(fixture.commands[1], { ...fixture.commands[0], commandId: secondId, sealed: renewed });
  machine.testimony = testimony({
    environmentPublicKey: environment.publicKey,
    codeHost: [{ principalId: "principal", status: "configured", commandId: secondId, expiresAt: renewedUntil }],
  });
  for (let minute = 1; minute <= 4; minute += 1) {
    view.nowMs += 60_000;
    await tick();
  }
  assert.equal(fixture.commands.length, 2);
  view.nowMs = now + 1000 + CODE_HOST_STANDING_PROBE_MS;
  await tick();
  assert.deepEqual(fixture.commands[2], {
    version: 1, commandId: thirdId, kind: "retire-code-host-facet", principalId: "principal",
  });
  const persisted = JSON.stringify(await fixture.ports.state.read());
  assert(!persisted.includes("ciphertext"));
  assert(!persisted.includes(first.ephemeralPublicKey));
  assert(!persisted.includes(renewed.ephemeralPublicKey));
});

test("fetches a co-worker facet after their pairing and retires it when admission is removed", async t => {
  const environmentPublicKey = generateEnvironmentKey().publicKey;
  const path = "/organizations/customer-1/dev-environment/offerings/dev%20machine/conductions/task-1/code-host-facet";
  const view = world({}, { spans: [span("executing")], testimony: testimony({ environmentPublicKey }) });
  const current = view.allocations[0];
  current.admittedPrincipalIds = ["principal", "worker"];
  const commandId = (principal: string, at: number) => sha256hex(JSON.stringify(["code-host", "task-1", principal, at, null]));
  const workerCommand = commandId("worker", now + 1000);
  const sealed = {
    version: 1, commandId: workerCommand, ephemeralPublicKey: generateEnvironmentKey().publicKey,
    nonce: Buffer.alloc(12, 1).toString("base64"), ciphertext: Buffer.alloc(20, 2).toString("base64"),
    tag: Buffer.alloc(16, 3).toString("base64"),
  };
  const expiresAt = new Date(now + 30_000).toISOString();
  const holder = (time: number) => ({
    method: "POST", path, body: { commandId: commandId("principal", time), environmentPublicKey },
    status: 409, response: rejection("connection-absent"),
  });
  const origin = await fakePlatform(t, [
    holder(now),
    holder(now + 1000),
    { method: "POST", path, body: { commandId: workerCommand, environmentPublicKey, principalId: "worker" },
      response: success({ sealed, expiresAt }) },
    holder(now + 2000),
  ]);
  const fixture = fakes(view);
  fixture.ports.codeHost = platformOffering(new PlatformHttp(origin, "operator-test"), scope).codeHost;
  const tick = () => converge(fixture.ports, view, assert.fail);
  await tick();
  assert.equal(fixture.commands.length, 0);
  view.nowMs += 1000;
  view.machines[key].testimony = testimony({
    environmentPublicKey, pairing: [{
      commandId: "worker-pair", principalId: "worker", outcome: "minted", at: new Date(now).toISOString(), expiresAt, detail: null,
    }],
  });
  await tick();
  assert.deepEqual(fixture.commands[0], {
    version: 1, kind: "member-code-host-facet", commandId: workerCommand, principalId: "worker", sealed,
  });
  current.admittedPrincipalIds = ["principal"];
  view.nowMs += 1000;
  await tick();
  assert.equal(fixture.commands[1]?.kind, "retire-code-host-facet");
});
