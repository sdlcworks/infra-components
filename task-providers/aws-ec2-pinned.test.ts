// sdlc:claim node:infra
import assert from "node:assert/strict";
import { test } from "node:test";
import { pinnedEc2Configuration } from "./aws-ec2/pinned.ts";
import type { AwsEc2Configuration } from "./aws-ec2/schemas";

const configuration = (): AwsEc2Configuration => ({
  region: "us-east-1",
  client: {
    endpoint: { mode: "aws-standard" },
    s3AddressingStyle: "virtual-hosted",
    connectionTimeoutMilliseconds: 1000,
    requestTimeoutMilliseconds: 5000,
    maximumAttempts: 2,
  },
  statusCarriage: { bucket: "task-evidence", prefix: "task-runs", maximumObjectBytes: 16_777_216, retention: "retain" },
  machine: {
    imageId: "ami-0123456789abcdef0",
    imageOwnerId: "123456789012",
    architecture: "x86_64",
    instanceType: "m6i.large",
    subnetId: "subnet-0123456789abcdef0",
    securityGroupIds: ["sg-0123456789abcdef0"],
    instanceProfileArn: "arn:aws:iam::123456789012:instance-profile/task",
    keyName: null,
    purchaseModel: "on-demand",
    tenancy: "default",
    capacityReservationPreference: "none",
    cpuCredits: { mode: "not-applicable" },
    ebsOptimized: true,
    associatePublicIpv4Address: false,
    networkPosture: { mode: "unrestricted" },
    metadata: { httpEndpoint: "enabled", httpTokens: "required", httpPutResponseHopLimit: 1 },
  },
  rootVolume: { volumeType: "gp3", sizeGiB: 32, iops: null, throughputMiBps: null, encrypted: true, kmsKeyId: null, deleteOnTermination: true },
  attachedVolume: { mode: "none" },
  lifecycle: {
    pauseMode: "hibernate",
    pausedRetentionSeconds: 3600,
    cancelGraceMilliseconds: 10000,
    providerPollMilliseconds: 100,
    supervisorLane: { mode: "none" },
  },
  guest: {
    shellPath: "/bin/bash",
    nodePath: "/usr/bin/node",
    awsCliPath: "/usr/bin/aws",
    tarPath: "/usr/bin/tar",
    workspaceRoot: "/var/lib/sdlc-task",
    dataMountPath: "/var/lib/sdlc-data",
    pathDirectories: ["/usr/bin", "/bin"],
  },
});

test("an input document without pin fields leaves the binding configuration untouched", () => {
  const bound = configuration();
  for (const document of [{ machine_key: "m" }, {}, null, undefined, "opaque", { machine: {} }, { machine: { class: "standard" } }, { realization_config: null }]) {
    const resolution = pinnedEc2Configuration(bound, document);
    assert.equal(resolution.kind, "configured");
    assert.equal(resolution.kind === "configured" && resolution.configuration, bound);
  }
});

test("a pinned realization_config overlays the launch shape and preserves every unpinned field", () => {
  const bound = configuration();
  const resolution = pinnedEc2Configuration(bound, {
    machine_key: "m",
    machine: { class: "performance", region: "us-east-1" },
    realization_config: { instanceType: "m7i.xlarge", ebsOptimized: false, cpuCredits: { mode: "unlimited" }, rootVolume: { sizeGiB: 128 } },
  });
  assert.equal(resolution.kind, "configured");
  if (resolution.kind !== "configured") return;
  assert.deepEqual(resolution.configuration, {
    ...bound,
    machine: { ...bound.machine, instanceType: "m7i.xlarge", ebsOptimized: false, cpuCredits: { mode: "unlimited" } },
    rootVolume: { ...bound.rootVolume, sizeGiB: 128 },
  });
});

test("a field outside the aws-ec2 realization_config vocabulary refuses namedly", () => {
  for (const overlay of [{ gpuCount: 1 }, { machine: { instanceType: "m7i.xlarge" } }, { rootVolume: { encrypted: false } }, "m7i.xlarge"]) {
    const resolution = pinnedEc2Configuration(configuration(), { realization_config: overlay });
    assert.equal(resolution.kind, "refusal");
    assert.equal(resolution.kind === "refusal" && resolution.name, "ec2-realization-config-invalid");
  }
});

test("an overlay that breaks the merged root-volume shape refuses namedly", () => {
  const resolution = pinnedEc2Configuration(configuration(), { realization_config: { rootVolume: { volumeType: "io1" } } });
  assert.equal(resolution.kind, "refusal");
  if (resolution.kind !== "refusal") return;
  assert.equal(resolution.name, "ec2-realization-config-invalid");
  assert.deepEqual(resolution.detail, { issues: ["ec2-provisioned-iops-required"] });
});

test("a pinned region the binding cannot realize refuses namedly and a matching one proceeds", () => {
  const bound = configuration();
  const refused = pinnedEc2Configuration(bound, { machine: { class: "standard", region: "eu-west-1" } });
  assert.deepEqual(refused, { kind: "refusal", name: "ec2-region-unrealizable", detail: { pinned: "eu-west-1", bound: "us-east-1" } });
  const matching = pinnedEc2Configuration(bound, { machine: { region: "us-east-1" } });
  assert.equal(matching.kind, "configured");
  assert.equal(matching.kind === "configured" && matching.configuration, bound);
});
