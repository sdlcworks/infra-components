import assert from "node:assert/strict";
import { test } from "bun:test";
import { loadIndex, loadRetireAllocations } from "./load-aws-ec2";
import { allocationWith, digest, keyDigestOf, keyedWorld, legacyTags, reservedTags } from "./world";

const { createRetireAllocations } = await loadRetireAllocations();
const { createAwsEc2Provider } = await loadIndex();

const otherDigest = "b".repeat(64);
const [first, second] = [keyDigestOf("machine-1"), keyDigestOf("machine-2")].sort() as [string, string];
const nameOf = (keyDigest: string) => (keyDigest === keyDigestOf("machine-1") ? "machine-1" : "machine-2");
const credentials = { accessKeyId: "test", secretAccessKey: "test", sessionToken: null };
const keyed = (volumes: Record<string, unknown>) => allocationWith({ mode: "keyed", volumes });
const recordedKeys = (account: any) => Object.keys(account.allocationState.existingVolume.volumes);

type World = ReturnType<typeof keyedWorld>;
const reservedVolume = (world: World, keyDigest: string, reservation: string, volume: Record<string, unknown> = {}) => {
  const { VolumeId } = world.addVolume({ Tags: reservedTags(nameOf(keyDigest), reservation), ...volume });
  return { provenance: "reserved", reservation, volumeId: VolumeId };
};
const retire = (world: World, allocationState: any) =>
  createRetireAllocations(() => world.dependencies)({
    actIdentity: "act-retire",
    configuration: world.context(null, "act").configuration,
    credentials,
    allocationState,
  } as any);

test("recorded volumes are retired and the record emptied", async () => {
  const world = keyedWorld();
  const one = reservedVolume(world, first, digest);
  const two = reservedVolume(world, second, otherDigest);
  const account = await retire(world, keyed({ [second]: two, [first]: one }));
  assert.deepEqual(account.outcome, { kind: "witnessed" });
  assert.deepEqual(account.retired, [
    { keyDigest: first, volumeId: one.volumeId, standing: "deleted" },
    { keyDigest: second, volumeId: two.volumeId, standing: "deleted" },
  ]);
  assert.deepEqual(account.remaining, []);
  assert.deepEqual(recordedKeys(account), []);
  assert.equal(world.volumes.size, 0);

  const again = await retire(world, account.allocationState);
  assert.deepEqual(again, { ...account, retired: [] });
});

test("nothing recorded asks nothing of the provider", async () => {
  const configuration = keyedWorld().context(null, "act").configuration;
  const external = { volumeId: "vol-external", availabilityZone: "test-region-1a", state: "available" };
  const shapes: Array<[any, any]> = [
    [null, configuration],
    [allocationWith(external), { ...configuration, attachedVolume: { mode: "existing" } }],
    [keyed({}), configuration],
    [allocationWith(null, false), { ...configuration, attachedVolume: { mode: "none" } }],
  ];
  const retireAllocations = createRetireAllocations(() => { throw new Error("connected"); });
  for (const [allocationState, relationship] of shapes)
    assert.deepEqual(await retireAllocations({ actIdentity: "act-retire", configuration: relationship, credentials: null, allocationState }), {
      version: 1, actIdentity: "act-retire", allocationState, retired: [], remaining: [], outcome: { kind: "witnessed" },
    });
});

test("a reservation whose volume id was never recorded is still retired", async () => {
  const world = keyedWorld();
  const { volumeId } = reservedVolume(world, first, digest);
  const account = await retire(world, keyed({
    [first]: { provenance: "reserved", reservation: digest, volumeId: null },
    [second]: { provenance: "reserved", reservation: otherDigest, volumeId: null },
  }));
  assert.deepEqual(account.retired, [
    { keyDigest: first, volumeId, standing: "deleted" },
    { keyDigest: second, volumeId: null, standing: "absent" },
  ]);
  assert.deepEqual(recordedKeys(account), []);
  assert.equal(world.volumes.size, 0);
});

test("a volume deleted by hand counts as absent", async () => {
  const account = await retire(keyedWorld(), keyed({
    [first]: { provenance: "reserved", reservation: digest, volumeId: "vol-gone" },
    [second]: { provenance: "surveyed", volumeId: "vol-gone-too" },
  }));
  assert.deepEqual(account.retired, [
    { keyDigest: first, volumeId: "vol-gone", standing: "absent" },
    { keyDigest: second, volumeId: "vol-gone-too", standing: "absent" },
  ]);
  assert.deepEqual(account.remaining, []);
  assert.deepEqual(recordedKeys(account), []);
});

test("an attached volume is named and left attached", async () => {
  const world = keyedWorld();
  const attachments = [{ InstanceId: "i-running" }];
  const attached = reservedVolume(world, first, digest, { State: "in-use", Attachments: attachments });
  const detached = reservedVolume(world, second, otherDigest);
  const account = await retire(world, keyed({ [first]: attached, [second]: detached }));
  assert.deepEqual(account.outcome, { kind: "witnessed" });
  assert.deepEqual(account.remaining, [{ keyDigest: first, volumeId: attached.volumeId, reason: "not-detached", state: "in-use" }]);
  assert.deepEqual(recordedKeys(account), [first]);
  assert.deepEqual([...world.volumes.keys()], [attached.volumeId]);
  assert.deepEqual(world.volumes.get(attached.volumeId)!.Attachments, attachments);
});

test("a volume attached between reading and deleting is named", async () => {
  const world = keyedWorld({ fault: (command) => (command === "DeleteVolumeCommand" ? "VolumeInUse" : null) });
  const recorded = reservedVolume(world, first, digest);
  const account = await retire(world, keyed({ [first]: recorded }));
  assert.deepEqual(account.outcome, { kind: "witnessed" });
  assert.deepEqual(account.remaining, [{ keyDigest: first, volumeId: recorded.volumeId, reason: "not-detached", state: "in-use" }]);
});

test("a volume whose ownership is unproven is named and never deleted", async () => {
  const world = keyedWorld();
  const mismatched = { ...reservedVolume(world, first, otherDigest), reservation: digest };
  const legacy = world.addVolume({ Tags: legacyTags(nameOf(second)) });
  const account = await retire(world, keyed({ [first]: mismatched, [second]: { provenance: "surveyed", volumeId: legacy.VolumeId } }));
  assert.deepEqual(account.remaining, [
    { keyDigest: first, volumeId: mismatched.volumeId, reason: "ownership-unproven" },
    { keyDigest: second, volumeId: legacy.VolumeId, reason: "ownership-unproven" },
  ]);
  assert.deepEqual(account.retired, []);
  assert.equal(world.volumes.size, 2);
});

test("a survey at retirement names volumes no record held", async () => {
  const world = keyedWorld();
  const legacy = world.addVolume({ Tags: legacyTags("machine-1") });
  const account = await retire(world, allocationWith(null));
  const key = keyDigestOf("machine-1");
  assert.deepEqual(account.allocationState!.existingVolume, { mode: "keyed", volumes: { [key]: { provenance: "surveyed", volumeId: legacy.VolumeId } } });
  assert.deepEqual(account.remaining, [{ keyDigest: key, volumeId: legacy.VolumeId, reason: "ownership-unproven" }]);
  assert.equal(world.volumes.size, 1);
});

test("an external volume is never touched", async () => {
  const world = keyedWorld();
  const external = world.addVolume({ Tags: legacyTags("machine-1") });
  const state = allocationWith({ volumeId: external.VolumeId, availabilityZone: external.AvailabilityZone, state: "available" });
  const account = await retire(world, state);
  assert.deepEqual(account.allocationState, state as any);
  assert.deepEqual([account.retired, account.remaining], [[], []]);
  assert.equal(world.volumes.size, 1);
});

test("a fault midway keeps what was retired", async () => {
  let deletions = 0;
  const world = keyedWorld({ fault: (command) => (command === "DeleteVolumeCommand" && ++deletions === 2 ? "RequestLimitExceeded" : null) });
  const one = reservedVolume(world, first, digest);
  const two = reservedVolume(world, second, otherDigest);
  const account = await retire(world, keyed({ [first]: one, [second]: two }));
  assert.notEqual(account.outcome.kind, "witnessed");
  assert.deepEqual(account.retired, [{ keyDigest: first, volumeId: one.volumeId, standing: "deleted" }]);
  assert.equal(account.remaining, null);
  assert.deepEqual(recordedKeys(account), [second]);

  const completed = await retire(world, account.allocationState);
  assert.deepEqual(completed.outcome, { kind: "witnessed" });
  assert.deepEqual(recordedKeys(completed), []);
  assert.equal(world.volumes.size, 0);
});

test("a deletion still visible at the deadline is a lost answer", async () => {
  const world = keyedWorld();
  const recorded = reservedVolume(world, first, digest, { State: "deleting" });
  const account = await retire(world, keyed({ [first]: recorded }));
  assert.equal(account.outcome.kind, "lost-answer");
  assert.equal((account.outcome as any).operation, "DeleteVolume");
  assert.equal(account.remaining, null);
  assert.deepEqual(recordedKeys(account), [first]);
});

test("recorded extent without credentials is refused by name", async () => {
  const world = keyedWorld();
  const recorded = reservedVolume(world, first, digest);
  const retireAllocations = createRetireAllocations(() => { throw new Error("connected"); });
  const { configuration } = world.context(null, "act");
  for (const allocationState of [keyed({ [first]: recorded }), allocationWith(null)] as any[]) {
    const account = await retireAllocations({ actIdentity: "act-retire", configuration, credentials: null, allocationState });
    assert.equal((account.outcome as any).name, "ec2-credentials-required");
    assert.deepEqual(account.allocationState, allocationState);
    assert.equal(account.remaining, null);
  }
});

test("the provider declares allocation retirement", () => {
  assert.deepEqual(createAwsEc2Provider({} as any).getPortableMetadata().supportedActs, [
    "provision-allocations", "launch", "observe", "pause", "resume", "cancel", "retire", "retire-allocations",
  ]);
});
