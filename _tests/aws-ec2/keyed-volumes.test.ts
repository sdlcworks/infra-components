import assert from "node:assert/strict";
import { test } from "bun:test";
import { loadIndex, loadKeyedVolumes, loadProvision, loadSchemas } from "./load-aws-ec2";
import { allocationWith, digest, keyDigestOf, keyedWorld, legacyTags, reservedTags } from "./world";

const { surveyKeyedVolumes } = await loadKeyedVolumes();
const { AwsEc2AllocationStateSchema } = await loadSchemas();
const { createAwsEc2Provider } = await loadIndex();
const { createProvisionAllocations } = await loadProvision();

const key = keyDigestOf("machine-1");
const nothingRecorded = () => allocationWith({ mode: "keyed", volumes: {} });

test("a keyed launch records its volume before attaching it", async () => {
  const world = keyedWorld();
  const reserved = await world.launchOnce(nothingRecorded(), "act-reserve");
  const entry = (reserved.allocationState!.existingVolume as any).volumes[key];
  assert.deepEqual(reserved.outcome, { kind: "witnessed" });
  assert.deepEqual(reserved.providerTestimony, { kind: "silent" });
  assert.equal(reserved.runState, null);
  assert.equal(entry.provenance, "reserved");
  assert.equal(entry.volumeId, null);
  assert.equal(world.volumes.size, 0);

  const { account, recorded } = await world.conduct(reserved.allocationState);
  const [volume] = [...world.volumes.values()];
  const identified = { mode: "keyed", volumes: { [key]: { ...entry, volumeId: volume!.VolumeId } } };
  assert.deepEqual(recorded, [identified, identified]);
  assert.deepEqual(account.outcome, { kind: "witnessed" });
  assert.equal(account.runState!.attachedVolumeId, volume!.VolumeId);
  assert.equal(account.runState!.attachedVolumeOwnership, "keyed");
  assert.equal(world.volumes.size, 1);
});

test("a launch repeated after a lost creation answer yields one volume", async () => {
  const world = keyedWorld();
  const reserved = await world.launchOnce(nothingRecorded(), "act-reserve");
  await world.launchOnce(reserved.allocationState, "act-create");
  const repeated = await world.launchOnce(reserved.allocationState, "act-create");
  assert.deepEqual([...world.volumes.keys()], [(repeated.allocationState!.existingVolume as any).volumes[key].volumeId]);
});

test("two runs reserving one key converge on one volume", async () => {
  const world = keyedWorld();
  const reserved = await world.launchOnce(nothingRecorded(), "act-reserve", "run-1");
  const first = await world.conduct(reserved.allocationState, "run-1");
  const second = await world.conduct(reserved.allocationState, "run-2");
  assert.deepEqual(first.account.outcome, { kind: "witnessed" });
  assert.equal((second.account.outcome as any).name, "ec2-persistent-volume-in-use");
  assert.equal(world.volumes.size, 1);
  assert.deepEqual(second.state, first.state);
});

test("allocation state recorded before footprints still launches", async () => {
  const world = keyedWorld();
  const legacy = world.addVolume({ Tags: legacyTags("machine-1") });
  const { account, recorded } = await world.conduct(allocationWith(null));
  assert.deepEqual(recorded[0], { mode: "keyed", volumes: { [key]: { provenance: "surveyed", volumeId: legacy.VolumeId } } });
  assert.equal(account.runState!.attachedVolumeId, legacy.VolumeId);
  assert.equal(world.volumes.size, 1);
});

test("a survey reads every page", async () => {
  const world = keyedWorld({ pageSize: 1 });
  const names = ["machine-1", "machine-2", "machine-3"];
  const expected = names.map((name) => [keyDigestOf(name), { provenance: "surveyed", volumeId: world.addVolume({ Tags: legacyTags(name) }).VolumeId }]);
  world.addVolume({ Tags: legacyTags("machine-4", "b".repeat(64)) });
  assert.deepEqual(await surveyKeyedVolumes(world.dependencies, digest), Object.fromEntries(expected));
});

test("two legacy volumes for one key are ambiguous", async () => {
  const world = keyedWorld();
  world.addVolume({ Tags: legacyTags("machine-1") });
  world.addVolume({ Tags: legacyTags("machine-1") });
  const account = await world.launchOnce(allocationWith(null), "act");
  assert.equal((account.outcome as any).name, "ec2-persistent-volume-ambiguous");
  assert.equal(account.allocationState!.existingVolume, null);
});

test("a recorded volume deleted by hand is replaced under a new reservation", async () => {
  const world = keyedWorld();
  const lost = { provenance: "reserved", reservation: "b".repeat(64), volumeId: "vol-deleted" };
  const { account, recorded } = await world.conduct(allocationWith({ mode: "keyed", volumes: { [key]: lost } }));
  assert.deepEqual(recorded[0], { mode: "keyed", volumes: {} });
  const replacement = (account.allocationState!.existingVolume as any).volumes[key];
  assert.notEqual(replacement.reservation, lost.reservation);
  assert.notEqual(replacement.volumeId, lost.volumeId);
  assert.equal(account.runState!.attachedVolumeId, replacement.volumeId);
});

test("a volume of another branch with the same configuration is not adopted", async () => {
  const world = keyedWorld();
  const other = world.addVolume({ Tags: reservedTags("machine-1", "b".repeat(64)) });
  const { account } = await world.conduct(nothingRecorded());
  assert.notEqual(account.runState!.attachedVolumeId, other.VolumeId);
  assert.equal(world.volumes.size, 2);
  assert.equal(world.volumes.get(other.VolumeId)!.State, "available");
});

test("a new volume carries no tag another branch's survey would adopt", async () => {
  const world = keyedWorld();
  await world.conduct(nothingRecorded());
  assert.deepEqual(await surveyKeyedVolumes(world.dependencies, digest), {});
});

test("a volume in another zone is refused", async () => {
  const world = keyedWorld();
  const elsewhere = world.addVolume({ AvailabilityZone: "test-region-1b", Tags: legacyTags("machine-1") });
  const account = await world.launchOnce(allocationWith({ mode: "keyed", volumes: { [key]: { provenance: "surveyed", volumeId: elsewhere.VolumeId } } }), "act");
  assert.equal((account.outcome as any).name, "ec2-persistent-volume-zone-mismatch");
});

test("fresh provisioning records an empty footprint and reprovisioning keeps the recorded one", async () => {
  const world = keyedWorld();
  const answers: Record<string, unknown> = {
    DescribeImagesCommand: { Images: [{ ImageId: "ami-test-invalid", OwnerId: "owner-test-invalid", State: "available", ImageType: "machine", VirtualizationType: "hvm", RootDeviceType: "ebs", Architecture: "x86_64", RootDeviceName: "/dev/xvda", BlockDeviceMappings: [{ DeviceName: "/dev/xvda", Ebs: {} }] }] },
    DescribeInstanceTypesCommand: { InstanceTypes: [{ ProcessorInfo: { SupportedArchitectures: ["x86_64"] }, HibernationSupported: true, VCpuInfo: { DefaultVCpus: 2 }, MemoryInfo: { SizeInMiB: 8192 } }] },
    DescribeSubnetsCommand: { Subnets: [{ SubnetId: "subnet-test-invalid", VpcId: "vpc-test-invalid", AvailabilityZone: "test-region-1a" }] },
    DescribeSecurityGroupsCommand: { SecurityGroups: [{ GroupId: "sg-test-invalid", VpcId: "vpc-test-invalid" }] },
    GetInstanceProfileCommand: { InstanceProfile: { Arn: "arn:test:invalid:instance-profile/machine" } },
  };
  const client = { send: async (command: any) => answers[command.constructor.name] };
  const provision = createProvisionAllocations({ ...world.dependencies, ec2: client, iam: client });
  const fresh = await provision(world.context(null, "act"));
  assert.deepEqual(fresh.outcome, { kind: "witnessed" });
  assert.deepEqual(fresh.allocationState!.existingVolume, { mode: "keyed", volumes: {} });
  const held = { mode: "keyed", volumes: { [key]: { provenance: "surveyed", volumeId: "vol-held" } } };
  assert.deepEqual((await provision(world.context(allocationWith(held), "act"))).allocationState!.existingVolume, held);
  assert.equal((await provision(world.context(allocationWith(null), "act"))).allocationState!.existingVolume, null);
});

test("every recorded shape is portable", () => {
  for (const recorded of [
    null,
    { volumeId: "vol-external", availabilityZone: "test-region-1a", state: "available" },
    { mode: "keyed", volumes: { [key]: { provenance: "reserved", reservation: digest, volumeId: null }, [digest]: { provenance: "surveyed", volumeId: "vol-1" } } },
  ])
    assert.deepEqual(AwsEc2AllocationStateSchema.parse(allocationWith(recorded)).existingVolume, recorded as any);
  assert.throws(() => AwsEc2AllocationStateSchema.parse(allocationWith({ mode: "keyed", volumes: { plain: { provenance: "surveyed", volumeId: "vol-1" } } })));
  assert.equal(createAwsEc2Provider({} as any).kind, "task-provider");
});
