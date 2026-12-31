import { expect, test } from "bun:test";
import { loadLaunch, loadMachineClass, loadProvision } from "./load-aws-ec2";
import { bucket } from "./world";

const { createLaunch } = await loadLaunch();
const { createProvisionAllocations } = await loadProvision();
const { MACHINE_CLASS_UNKNOWN } = await loadMachineClass();

const digest = "a".repeat(64);

const overlay = (fields: Record<string, unknown>) => ({
  instanceType: null, ebsOptimized: null, cpuCredits: null, tenancy: null, capacityReservationPreference: null, rootVolume: null,
  ...fields,
});

const configuration = () => ({
  region: "test-region-1",
  client: { endpoint: { mode: "aws-standard" }, s3AddressingStyle: "virtual" },
  statusCarriage: { bucket: "carriage.test.invalid", prefix: "task-runs", maximumObjectBytes: 1_000_000 },
  machine: {
    imageId: "ami-test-invalid",
    imageOwnerId: "owner-test-invalid",
    architecture: "x86_64",
    instanceType: "base.type",
    subnetId: "subnet-test-invalid",
    securityGroupIds: ["sg-test-invalid"],
    instanceProfileArn: "arn:test:invalid:instance-profile/machine",
    keyName: null,
    purchaseModel: "on-demand",
    tenancy: "default",
    capacityReservationPreference: "none",
    cpuCredits: { mode: "not-applicable" },
    ebsOptimized: true,
    associatePublicIpv4Address: false,
    networkPosture: { mode: "unrestricted" },
    metadata: { httpEndpoint: "enabled", httpTokens: "required", httpPutResponseHopLimit: 2 },
  },
  rootVolume: { volumeType: "gp3", sizeGiB: 64, iops: null, throughputMiBps: null, encrypted: true, kmsKeyId: null, deleteOnTermination: true },
  attachedVolume: { mode: "none" },
  lifecycle: {
    pauseMode: "hibernate", pausedRetentionSeconds: 3600, cancelGraceMilliseconds: 1000, providerPollMilliseconds: 100,
    supervisorLane: { mode: "none" },
  },
  guest: {
    shellPath: "/bin/bash", nodePath: "/usr/bin/node", awsCliPath: "/usr/bin/aws", tarPath: "/usr/bin/tar",
    workspaceRoot: "/var/lib/sdlc-task", dataMountPath: "/var/lib/sdlc-data", pathDirectories: ["/usr/bin"],
  },
  machineClasses: {
    standard: overlay({ instanceType: "m6i.large" }),
    compact: overlay({ instanceType: "t3.medium", cpuCredits: { mode: "standard" } }),
  },
  defaultMachineClass: "compact",
});

const constraints = (kind: string | null) => ({
  os: "linux", arch: "x86-64", cpu_cores: 2, memory_mib: 4096, disk_gib: 20, egress: "open", ingress: "none",
  confidential_inputs: false, recovery: "resumable", kind,
});

const context = (computeConstraints: Record<string, unknown>, inputDocument: unknown = {}) => ({
  actIdentity: "launch-act",
  runId: "run-1",
  definition: {
    name: "dev-machine",
    entry: { flakeSelector: "run" },
    schemas: { input: {}, output: {} },
    meta: { timeout: { mode: "absent" }, computeConstraints, confidentialInputPaths: [] },
    program: { flakeNix: "", flakeLock: "", entryFiles: [] },
  },
  inputDocument,
  configuration: configuration(),
  credentials: { kind: "static", accessKeyId: "AKIDTESTINVALID", secretAccessKey: "secret-test-invalid", sessionToken: null },
  allocationState: {
    version: 1,
    configurationDigest: digest,
    image: { id: "ami-test-invalid", ownerId: "owner-test-invalid", rootDeviceName: "/dev/xvda", architecture: "x86_64" },
    instanceType: { name: "base.type", vcpus: 2, memoryMiB: 8192, hibernationSupported: true, burstCreditsSupported: false },
    network: { subnetId: "subnet-test-invalid", vpcId: "vpc-test-invalid", availabilityZone: "test-region-1a", securityGroupIds: ["sg-test-invalid"], securityGroupVpcId: "vpc-test-invalid" },
    instanceProfileArn: "arn:test:invalid:instance-profile/machine",
    existingVolume: null,
    qualifiedConstraints: { os: "linux", architecture: "x86_64", vcpus: 2, memoryMiB: 8192, workspaceGiB: 56, attachedVolume: false, gpu: false },
  },
  runState: {
    version: 1, configurationDigest: digest, clientToken: digest, instanceId: "", rootVolumeId: "", attachedVolumeId: null,
    attachedVolumeOwnership: "none",
    carriage: {
      version: 1, bucket: "carriage.test.invalid", runPrefix: `task-runs/relationships/${digest}/runs/${digest}`,
      archiveSha256: digest, treeSha256: digest, runnerSha256: digest, deliverySha256: digest,
      lastEnvironmentSequence: 0, lastCommandSequence: 0,
    },
    launchAssociationDigest: digest, lastProviderState: "pending", pauseWitnessedAt: null, commandSequence: 0, supervisorCommandSequence: 0,
  },
  environmentStatus: { deliveryClaimed: null, entryStarted: null, entryExited: null, commandAcknowledgements: [] },
  provisionStanding: null,
  imageDesignation: null,
  runners: {
    linuxAmd64: { path: "/runners/amd64", sha256: digest },
    linuxArm64: { path: "/runners/arm64", sha256: digest },
    maximumOutputBytes: 65536,
  },
}) as any;

async function launchRequest(computeConstraints: Record<string, unknown>, inputDocument: unknown = {}) {
  const requests: any[] = [];
  const ec2 = {
    async send(command: any) {
      if (command.constructor.name === "RunInstancesCommand") {
        requests.push(command.input);
        throw Object.assign(new Error("refused"), { name: "UnauthorizedOperation", $metadata: { httpStatusCode: 403 } });
      }
      if (command.constructor.name === "DescribeInstancesCommand") return { Reservations: [] };
      throw new Error("unexpected ec2 " + command.constructor.name);
    },
  };
  const dependencies = { ec2, iam: { send: async () => ({}) }, s3: bucket().s3, now: () => new Date(), sleep: async () => {} } as any;
  await createLaunch(dependencies)(context(computeConstraints, inputDocument));
  expect(requests.length).toBeGreaterThan(0);
  return requests[0];
}

async function launchedInstanceType(computeConstraints: Record<string, unknown>, inputDocument: unknown = {}) {
  return (await launchRequest(computeConstraints, inputDocument)).InstanceType;
}

test("an elected kind overlays its class onto the provisioned machine", async () => {
  expect(await launchedInstanceType(constraints("standard"))).toBe("m6i.large");
});

test("a null kind takes the default class", async () => {
  expect(await launchedInstanceType(constraints(null))).toBe("t3.medium");
});

test("a null overlay field keeps the base value", async () => {
  const request = await launchRequest(constraints("standard"));
  expect(request.InstanceType).toBe("m6i.large");
  expect(request.EbsOptimized).toBe(true);
  expect(request.Placement).toEqual({ Tenancy: "default" });
  expect(request.CapacityReservationSpecification).toEqual({ CapacityReservationPreference: "none" });
  expect(request.CreditSpecification).toBeUndefined();
  expect(request.BlockDeviceMappings[0].Ebs).toEqual({ VolumeType: "gp3", VolumeSize: 64, Encrypted: true, DeleteOnTermination: true });
});

test("an unknown kind refuses provisioning by name", async () => {
  const dependencies = {
    ec2: { send: async () => { throw new Error("provisioning must not reach the account"); } },
    iam: { send: async () => { throw new Error("provisioning must not reach the account"); } },
    s3: { send: async () => ({}) },
    now: () => new Date(),
    sleep: async () => {},
  } as any;
  const account = await createProvisionAllocations(dependencies)({ ...context(constraints("colossal")), allocationState: null, runState: null });
  expect(account.outcome.kind).toBe("refusal");
  expect((account.outcome as any).name).toBe(MACHINE_CLASS_UNKNOWN);
});

test("input document cannot choose placement", async () => {
  expect(await launchedInstanceType(constraints("standard"), { realization_config: { instanceType: "x1e.32xlarge" } })).toBe("m6i.large");
});
