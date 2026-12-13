// sdlc:claim node:dev-machine-custodian
import assert from "node:assert/strict";
import test from "node:test";
import { readPolicy } from "../../dev-machine/custodian/src/policy.ts";
import type { CompositionSource, EntitlementReader } from "../../dev-machine/custodian/src/ports.ts";
import { createCompositionSource, deriveConductionOpen } from "./conduction-open.ts";
import {
  createEntitlementReader, resolveAnchor, seatMachineAllocation, type EntitlementReadback, type FoundingReceipt,
} from "./entitlement-reader.ts";
import defaultConfiguration from "./default-configuration.json" with { type: "json" };
import offering from "./index.ts";
import { offeringConfigurationSchema, parseMemberAllocation, resolveCognitionBindings } from "./schemas.ts";

const requiredConfiguration = {
  realization: "publisher/aws-ec2",
  composition_package: "composition-package-t3-code",
  span_ceiling_seconds: 7200,
  rest_horizon_seconds: 900,
  dormancy_retention_seconds: 86400,
};

test("publishes the T3 Code offering as a declaration-only organization integration", () => {
  assert.equal(offering.kind, "organization-integration");
  assert.deepEqual(offering.realizations, {});
  assert.equal(offering.opts.configurationSchema, offeringConfigurationSchema);
  assert.deepEqual(offeringConfigurationSchema.parse(defaultConfiguration), {
    ...requiredConfiguration,
    realization: "aws-ec2",
    composition_version_policy: "current",
    recovery_grade: "resumable",
    cognition_bindings: [],
  });
  assert.deepEqual(offering.opts.memberAllocationSchema.parse({}), { cognition_standing: "provided" });
  const { configuration, member_allocation: member } = offering.getPortableSchemas().schemas;
  assert.deepEqual(configuration.required, Object.keys(requiredConfiguration));
  assert.deepEqual(member.required, []);
});

test("defaults optional policy and refuses fields outside the launch contract", () => {
  assert.deepEqual(offeringConfigurationSchema.parse(requiredConfiguration), {
    ...requiredConfiguration, composition_version_policy: "current", recovery_grade: "resumable", cognition_bindings: [],
  });
  for (const extra of [
    { provider_binding: "compute" },
    { provider_relationship: "compute" },
    { request_offered: true },
    { recovery_grade: "restartable" },
    { span_ceiling_seconds: 1.5 },
    { anchor: { project: "founder" } },
  ]) {
    assert.equal(offeringConfigurationSchema.safeParse({ ...requiredConfiguration, ...extra }).success, false);
  }
  assert.equal(offering.opts.memberAllocationSchema.safeParse({ size: "large" }).success, false);
});

test("allows a member to narrow cognition and refuses names outside the offering", () => {
  const policy = offeringConfigurationSchema.parse({
    ...requiredConfiguration,
    cognition_bindings: [{ binding: "reasoning" }, { binding: "coding" }],
  });
  assert.deepEqual(parseMemberAllocation({ cognition_bindings: ["coding"], worktopic_ref: "PX-42" }, policy), {
    cognition_standing: "provided", cognition_bindings: ["coding"], worktopic_ref: "PX-42",
  });
  assert.throws(() => parseMemberAllocation({ cognition_bindings: ["unoffered"] }, policy),
    { message: "cognition-binding-outside-offering" });
});

test("defaults cognition groups to provider labels and drops dereferenced bindings", () => {
  const policy = offeringConfigurationSchema.parse({
    ...requiredConfiguration,
    cognition_bindings: [{ binding: "reasoning" }, { binding: "coding", group: "code" }, { binding: "removed" }],
  });
  assert.deepEqual(resolveCognitionBindings(policy, new Map([
    ["reasoning", "provider-a"], ["coding", "provider-b"],
  ])), [
    { binding: "reasoning", group: "provider-a" },
    { binding: "coding", group: "code" },
  ]);
});

const readback: EntitlementReadback = {
  organizationId: "company",
  revisionWitness: "revision-7",
  approved: [{
    member: "member",
    offering: {
      name: "engineering-machine",
      binding: "compute",
      configuration: {
        ...requiredConfiguration,
        anchor: { project: "ledger-project", branch: "trunk" },
        composition_version_policy: "hold",
        recovery_grade: "disk-only",
      },
    },
    configuration: { cognition_standing: "none", worktopic_ref: "PX-42" },
  }],
  revokedPrincipals: ["was-approved", "member"],
};

const noReceipts = async () => { throw new Error("founding receipts were read"); };
const receipt: FoundingReceipt = {
  key: "receipt-b",
  succeeded: true,
  foundedAt: "2026-10-01T12:00:00.123456789Z",
  project: "first-project",
  mainBranch: "main",
};

test("uses an explicit anchor without reading founding receipts", async () => {
  const anchor = { project: "chosen", branch: "trunk" };
  assert.deepEqual(await resolveAnchor("company", anchor, noReceipts), anchor);
});

test("derives the earliest successful founding anchor by instant then receipt key", async () => {
  assert.deepEqual(await resolveAnchor("company", undefined, async organizationId => {
    assert.equal(organizationId, "company");
    return [
      { ...receipt, key: "receipt-0", project: "later", foundedAt: "2026-10-01T12:00:00.123456790Z" },
      receipt,
      { ...receipt, key: "receipt-a", project: "tied-first", foundedAt: "2026-10-01T13:00:00.123456789+01:00" },
      { ...receipt, project: "failed", foundedAt: "2026-09-01T10:00:00Z", succeeded: false },
    ];
  }), { project: "tied-first", branch: "main" });
});

test("refuses missing, ambiguous, and unusable earliest founding anchors by name", async () => {
  for (const receipts of [
    [],
    [receipt, receipt, { ...receipt, project: "conflicting" }],
    [{ ...receipt, foundedAt: "1" }],
    [{ ...receipt, mainBranch: null }, { ...receipt, foundedAt: "2026-10-02T12:00:00Z" }],
  ]) {
    await assert.rejects(resolveAnchor("company", undefined, async () => receipts), { message: "anchor-underivable" });
  }
});

test("seats approved readback in E4 and reads only observed revocations in scope", async () => {
  const reader = createEntitlementReader({
    readEntitlements: async organizationId => {
      const documents = [readback, {
        organizationId: "other", revisionWitness: "revision-2", approved: [], revokedPrincipals: ["other-revoked"],
      }];
      return documents.filter(document => organizationId === undefined || document.organizationId === organizationId);
    },
    readFoundingReceipts: noReceipts,
    projectIdFor: async (organizationId, project) => {
      assert.equal(organizationId, "company");
      assert.equal(project, "ledger-project");
      return "project-id";
    },
    witnessHorizonSeconds: 60,
  });
  const [allocation] = await reader.approvedAllocations();
  assert.equal(allocation.offering.revisionWitness, "revision-7");
  assert.equal(allocation.organizationId, "company");
  assert.equal(allocation.principalId, "member");
  assert.equal(allocation.projectId, "project-id");
  assert.equal(allocation.projectName, "ledger-project");
  assert.equal(allocation.branchName, "trunk");
  assert.equal(allocation.allocationId, "machine:company:member:PX-42");
  assert.deepEqual(readPolicy(allocation.configuration), {
    span_ceiling_seconds: 7200, rest_horizon_seconds: 900, dormancy_retention_seconds: 86400,
    witness_horizon_seconds: 60, release: undefined, upgrade: "hold",
  });
  const port: EntitlementReader = reader;
  assert.deepEqual(await port.withdrawnPrincipals(), ["was-approved", "other-revoked"]);
  assert.deepEqual(await reader.withdrawnPrincipals({ ...allocation, principalId: "was-approved" }), ["was-approved"]);
  assert.deepEqual(await reader.withdrawnPrincipals({ ...allocation, principalId: "other-revoked" }), []);
  assert.deepEqual(await reader.withdrawnPrincipals(allocation), []);
});

const designation = {
  version: "v2",
  archive_sha256: "a".repeat(64),
  uri: "s3://artifacts/t3-code-v2",
  definitionPath: "ade-compositions/t3-code",
  closureIdentity: "closure-v2",
};
const liveDesignation = async (packageName: string) => {
  assert.equal(packageName, "composition-package-t3-code");
  return designation;
};
const compositionSource = createCompositionSource(defaultConfiguration.composition_package, liveDesignation);
const opening = {
  requestId: "req-123",
  inputDocument: { machine_key: "machine-key", rest_horizon_seconds: 900 },
  summoningAct: { actor_principal: "member", kind: "arrival", observed_instant: "2026-10-04T10:00:00Z" },
} as const;

test("derives all opening coordinates from approval and the component relationship", async () => {
  const seat = await seatMachineAllocation(readback, readback.approved[0], noReceipts);
  assert.equal(seat.providerBinding, "compute");
  assert.equal(seat.configuration.realization, "publisher/aws-ec2");
  assert.deepEqual(await deriveConductionOpen(seat, opening, compositionSource), {
    reservationIdentity: "machine:company:member:PX-42",
    payload: {
      request_id: "req-123",
      organization_id: "company",
      machine: { offering_component: "engineering-machine", holder_principal: "member", worktopic_ref: "PX-42" },
      anchor: { project: "ledger-project", branch: "trunk" },
      composition: { reference: "composition-package-t3-code:v2", digest: "a".repeat(64) },
      provider_relationship: "engineering-machine",
      allocation_evidence: { revision_witness: "revision-7" },
      lifecycle: { span_ceiling_seconds: 7200, recovery_grade: "disk-only" },
      input_document: opening.inputDocument,
      summoning_act: opening.summoningAct,
    },
  });
});

test("holds a predecessor pin on a successor and resolves live when the policy is current", async () => {
  const seat = await seatMachineAllocation({
    organizationId: "company", revisionWitness: "revision-8",
  }, {
    ...readback.approved[0],
    configuration: {},
  }, noReceipts);
  const continuation = {
    taskId: "span-1",
    composition: {
      releaseId: "composition-package-t3-code:v1", snapshotDigest: "b".repeat(64),
      snapshotLocator: "s3://artifacts/t3-code-v1", definitionPath: designation.definitionPath,
      closureIdentity: "closure-v1",
    },
  };
  const held = await deriveConductionOpen(seat, { ...opening, continuation }, {
    async current() { throw new Error("live designation was read for a held pin"); },
  });
  assert.equal(held.reservationIdentity, "machine:company:member");
  assert.deepEqual(held.payload.machine, { offering_component: "engineering-machine", holder_principal: "member" });
  assert.deepEqual(held.payload.composition, { reference: "composition-package-t3-code:v1", digest: "b".repeat(64) });
  assert.equal(held.payload.lifecycle.continuation_of, "span-1");

  const current = await deriveConductionOpen({
    ...seat, configuration: { ...seat.configuration, composition_version_policy: "current", recovery_grade: "resumable" },
  }, { ...opening, continuation }, compositionSource);
  assert.deepEqual(current.payload.composition, { reference: "composition-package-t3-code:v2", digest: "a".repeat(64) });
  assert.deepEqual(current.payload.lifecycle, { span_ceiling_seconds: 7200, recovery_grade: "resumable", continuation_of: "span-1" });
});

test("feeds E4 the live designation's immutable artifact and refuses unresolved pins", async () => {
  const source: CompositionSource = compositionSource;
  assert.deepEqual(await source.current(), {
    releaseId: "composition-package-t3-code:v2",
    snapshotDigest: "a".repeat(64),
    snapshotLocator: "s3://artifacts/t3-code-v2",
    definitionPath: "ade-compositions/t3-code",
    closureIdentity: "closure-v2",
  });
  for (const unavailable of [null, { ...designation, archive_sha256: "" }]) {
    await assert.rejects(createCompositionSource("composition-package-t3-code", async () => unavailable).current(),
      { message: "composition-unresolvable" });
  }
});

test("refuses a confidential cognition facet in ordinary opening inputs", async () => {
  const seat = await seatMachineAllocation(readback, readback.approved[0], noReceipts);
  await assert.rejects(deriveConductionOpen(seat, {
    ...opening, inputDocument: { ...opening.inputDocument, PROVIDED_COGNITION_FACET: "confidential" },
  }, compositionSource), { message: "input-refused" });
});
