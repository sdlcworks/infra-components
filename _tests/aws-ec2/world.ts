import { createHash } from "node:crypto";
import { loadLaunch } from "./load-aws-ec2";

export const sha256 = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
export const digest = "a".repeat(64);
export const runId = "run-1";
export const runPrefix = `task-runs/relationships/${digest}/runs/${sha256(runId)}`;
export const carriage = {
  version: 1, bucket: "carriage.test.invalid", runPrefix, archiveSha256: digest, treeSha256: digest, runnerSha256: digest, deliverySha256: digest,
  lastEnvironmentSequence: 0, lastCommandSequence: 0,
};

export function bucket() {
  const objects = new Map<string, { body: Uint8Array; metadata: Record<string, string> }>();
  const calls: string[] = [];
  const s3 = {
    async send(command: any) {
      const name = command.constructor.name;
      const input = command.input;
      calls.push(`${name}:${input.Key ?? input.Prefix ?? ""}`);
      if (name === "ListObjectsV2Command") {
        const keys = [...objects.keys()].filter((key) => key.startsWith(input.Prefix) && (!input.StartAfter || key > input.StartAfter)).sort();
        return { Contents: keys.map((Key) => ({ Key })), IsTruncated: false };
      }
      if (name === "GetObjectCommand") {
        const object = objects.get(input.Key);
        if (!object) throw Object.assign(new Error("missing"), { name: "NoSuchKey" });
        return { Body: object.body, Metadata: object.metadata };
      }
      if (name === "PutObjectCommand") {
        if (input.IfNoneMatch === "*" && objects.has(input.Key)) throw Object.assign(new Error("exists"), { name: "PreconditionFailed" });
        objects.set(input.Key, { body: input.Body, metadata: input.Metadata });
        return {};
      }
      if (name === "DeleteObjectCommand") {
        objects.delete(input.Key);
        return {};
      }
      throw new Error("unexpected s3 " + name);
    },
  };
  return { objects, calls, s3 };
}

export const launchConfiguration = () => ({
  region: "test-region-1",
  client: { endpoint: { mode: "aws-standard" }, s3AddressingStyle: "virtual" },
  statusCarriage: { bucket: "carriage.test.invalid", prefix: "task-runs", maximumObjectBytes: 1_000_000 },
  machine: {
    imageId: "ami-test-invalid", imageOwnerId: "owner-test-invalid", architecture: "x86_64", instanceType: "base.type",
    subnetId: "subnet-test-invalid", securityGroupIds: ["sg-test-invalid"], instanceProfileArn: "arn:test:invalid:instance-profile/machine",
    keyName: null, purchaseModel: "on-demand", tenancy: "default", capacityReservationPreference: "none",
    cpuCredits: { mode: "not-applicable" }, ebsOptimized: true, associatePublicIpv4Address: false,
    networkPosture: { mode: "unrestricted" }, metadata: { httpEndpoint: "enabled", httpTokens: "required", httpPutResponseHopLimit: 2 },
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
    standard: { instanceType: "m6i.large", ebsOptimized: null, cpuCredits: null, tenancy: null, capacityReservationPreference: null, rootVolume: null },
  },
  defaultMachineClass: "standard",
});

export const launchContext = (materials: { cognitionFacet: unknown; machineSession: unknown }) => ({
  actIdentity: "launch-act",
  runId,
  definition: {
    name: "dev-machine",
    entry: { flakeSelector: "run" },
    schemas: { input: {}, output: {} },
    meta: {
      timeout: { mode: "absent" },
      computeConstraints: { os: "linux", arch: "x86-64", cpu_cores: 2, memory_mib: 4096, disk_gib: 20, egress: "open", ingress: "none", confidential_inputs: false, recovery: "resumable", kind: null },
      confidentialInputPaths: [],
    },
    program: { flakeNix: "", flakeLock: "", entryFiles: [] },
  },
  inputDocument: {},
  configuration: launchConfiguration(),
  credentials: { kind: "static", accessKeyId: "AKIDTESTINVALID", secretAccessKey: "secret-test-invalid", sessionToken: null },
  ...materials,
  allocationState: {
    version: 1, configurationDigest: digest,
    image: { id: "ami-test-invalid", ownerId: "owner-test-invalid", rootDeviceName: "/dev/xvda", architecture: "x86_64" },
    instanceType: { name: "base.type", vcpus: 2, memoryMiB: 8192, hibernationSupported: true, burstCreditsSupported: false },
    network: { subnetId: "subnet-test-invalid", vpcId: "vpc-test-invalid", availabilityZone: "test-region-1a", securityGroupIds: ["sg-test-invalid"], securityGroupVpcId: "vpc-test-invalid" },
    instanceProfileArn: "arn:test:invalid:instance-profile/machine",
    existingVolume: null,
    qualifiedConstraints: { os: "linux", architecture: "x86_64", vcpus: 2, memoryMiB: 8192, workspaceGiB: 56, attachedVolume: false, gpu: false },
  },
  runState: {
    version: 1, configurationDigest: digest, clientToken: digest, instanceId: "", rootVolumeId: "", attachedVolumeId: null,
    attachedVolumeOwnership: "none", carriage, launchAssociationDigest: digest, lastProviderState: "pending",
    pauseWitnessedAt: null, commandSequence: 0, supervisorCommandSequence: 0,
  },
  environmentStatus: { deliveryClaimed: null, entryStarted: null, entryExited: null, commandAcknowledgements: [] },
  provisionStanding: null,
  imageDesignation: null,
  runners: { linuxAmd64: { path: "/runners/amd64", sha256: digest }, linuxArm64: { path: "/runners/arm64", sha256: digest }, maximumOutputBytes: 65536 },
}) as any;

export const keyedVolume = {
  mode: "persistent-keyed", deviceName: "/dev/sdf", keyInputPointer: "/machine", deleteOnRetire: false,
  volumeType: "gp3", sizeGiB: 64, iops: null, throughputMiBps: null, encrypted: true, kmsKeyId: null,
};

type Tag = { Key: string; Value: string };
export type WorldVolume = {
  VolumeId: string;
  State: string;
  AvailabilityZone: string;
  Tags: Tag[];
  Attachments: Array<{ InstanceId: string }>;
};

export const keyDigestOf = (key: string) => sha256(`sdlc-persistent-volume-v1\0${key}`);
export const legacyTags = (key: string, configurationDigest = digest): Tag[] => [
  { Key: "sdlc:persistent-key", Value: keyDigestOf(key) },
  { Key: "sdlc:relationship-digest", Value: configurationDigest },
];
export const reservedTags = (key: string, reservation: string): Tag[] => [
  { Key: "sdlc:persistent-key", Value: keyDigestOf(key) },
  { Key: "sdlc:persistent-reservation", Value: reservation },
];

const providerError = (name: string) => Object.assign(new Error(name), { name, $metadata: { httpStatusCode: 400 } });

const STOP_MILLISECONDS = 17_000;
const START_MILLISECONDS = 6_000;
const TERMINATE_MILLISECONDS = 5_000;
export const stockScope = "f".repeat(64);
export const memberPrefix = (memberId: string, scope = stockScope) => `task-runs/stock/${scope}/members/${memberId}`;

type WorldOptions = {
  pageSize?: number;
  terminationHangs?: boolean;
  fault?: (command: string, input: any) => string | null;
  before?: (command: string, input: any) => void | Promise<void>;
};
export function keyedWorld(options: WorldOptions = {}) {
  const volumes = new Map<string, WorldVolume>();
  const tokens = new Map<string, string>();
  const instances = new Map<string, any>();
  const images = new Map<string, any>();
  const snapshots = new Map<string, { SnapshotId: string; Tags: Tag[] }>();
  const busySnapshots = new Set<string>();
  const calls: string[] = [];
  const store = bucket();
  const runner = new TextEncoder().encode("runner");
  let clock = Date.parse("2026-12-20T00:00:00Z");
  let created = 0;

  const addVolume = (volume: Partial<WorldVolume> & { Tags: Tag[] }): WorldVolume => {
    const VolumeId = volume.VolumeId ?? `vol-${++created}`;
    const added = { State: "available", AvailabilityZone: "test-region-1a", Attachments: [], ...volume, VolumeId };
    volumes.set(VolumeId, added);
    return added;
  };
  const described = (input: any) => {
    if (input.VolumeIds)
      return { Volumes: input.VolumeIds.map((id: string) => {
        const volume = volumes.get(id);
        if (!volume) throw providerError("InvalidVolume.NotFound");
        return { ...volume };
      }) };
    const matching = [...volumes.values()].filter((volume) => (input.Filters ?? []).every((filter: any) =>
      volume.Tags.some((tag) => `tag:${tag.Key}` === filter.Name && filter.Values.includes(tag.Value))));
    const start = Number(input.NextToken ?? 0);
    const end = start + (options.pageSize ?? 1000);
    return { Volumes: matching.slice(start, end).map((volume) => ({ ...volume })), ...(end < matching.length ? { NextToken: String(end) } : {}) };
  };
  const matches = (record: any, filters: any[]) => filters.every(({ Name, Values }) => {
    if (Name === "instance-state-name" || Name === "state") return Values.includes(record.State?.Name ?? record.State);
    if (Name === "tag-key") return record.Tags.some((tag: Tag) => Values.includes(tag.Key));
    if (Name.startsWith("tag:")) return record.Tags.some((tag: Tag) => `tag:${tag.Key}` === Name && Values.includes(tag.Value));
    if (Name === "name") return Values.some((pattern: string) => new RegExp(`^${pattern.replaceAll(".", "\\.").replaceAll("*", ".*")}$`).test(record.Name));
    if (Name === "client-token") return Values.includes(record.ClientToken);
    throw new Error("unexpected filter " + Name);
  });
  const settle = (instance: any) => {
    if (instance.settling && clock >= instance.settling.at) {
      instance.State = { Name: instance.settling.to };
      delete instance.settling;
    }
    return instance;
  };
  const transition = (instance: any, through: string, to: string, milliseconds: number) => {
    instance.State = { Name: through };
    instance.settling = { to, at: clock + milliseconds };
  };
  const standing = (id: string) => {
    const instance = instances.get(id);
    if (!instance) throw providerError("InvalidInstanceID.NotFound");
    return settle(instance);
  };
  const answer = (name: string, input: any): any => {
    if (name === "DescribeInstanceTypesCommand")
      return { InstanceTypes: [{ ProcessorInfo: { SupportedArchitectures: ["x86_64"] }, HibernationSupported: true, VCpuInfo: { DefaultVCpus: 2 }, MemoryInfo: { SizeInMiB: 8192 }, BurstablePerformanceSupported: false }] };
    if (name === "DescribeSubnetsCommand")
      return { Subnets: [{ SubnetId: input.SubnetIds[0], VpcId: "vpc-test-invalid", AvailabilityZone: "test-region-1a" }] };
    if (name === "DescribeSecurityGroupsCommand")
      return { SecurityGroups: input.GroupIds.map((GroupId: string) => ({ GroupId, VpcId: "vpc-test-invalid", IpPermissions: [] })) };
    if (name === "StopInstancesCommand") {
      for (const id of input.InstanceIds) {
        const instance = standing(id);
        if (instance.State.Name === "stopping" || instance.State.Name === "stopped") continue;
        if (instance.State.Name !== "running") throw providerError("IncorrectInstanceState");
        transition(instance, "stopping", "stopped", STOP_MILLISECONDS);
        instance.StateReason = { Code: input.Hibernate ? "Client.UserInitiatedHibernate" : "Client.UserInitiatedShutdown" };
      }
      return {};
    }
    if (name === "StartInstancesCommand") {
      for (const id of input.InstanceIds) {
        const instance = standing(id);
        if (instance.State.Name === "pending" || instance.State.Name === "running") continue;
        if (instance.State.Name !== "stopped") throw providerError("IncorrectInstanceState");
        transition(instance, "pending", "running", START_MILLISECONDS);
        delete instance.StateReason;
      }
      return {};
    }
    if (name === "TerminateInstancesCommand") {
      for (const id of input.InstanceIds) {
        const instance = standing(id);
        if (instance.State.Name === "terminated") continue;
        transition(instance, "shutting-down", "terminated", options.terminationHangs ? Number.POSITIVE_INFINITY : TERMINATE_MILLISECONDS);
      }
      return {};
    }
    if (name === "DescribeImagesCommand") {
      if (input.ImageIds)
        return { Images: input.ImageIds.map((id: string) => {
          const image = images.get(id);
          if (!image) throw providerError("InvalidAMIID.NotFound");
          return image;
        }) };
      return { Images: [...images.values()].filter((image) =>
        (!input.Owners || input.Owners.includes(image.OwnerId) || input.Owners.includes("self")) && matches(image, input.Filters ?? [])) };
    }
    if (name === "CreateImageCommand") {
      if ([...images.values()].some((image) => image.Name === input.Name)) throw providerError("InvalidAMIName.Duplicate");
      const instance = standing(input.InstanceId);
      const ImageId = `ami-${sha256(input.Name).slice(0, 17)}`;
      const SnapshotId = `snap-${ImageId}`;
      const tagsOf = (type: string) => input.TagSpecifications.find(({ ResourceType }: any) => ResourceType === type).Tags;
      snapshots.set(SnapshotId, { SnapshotId, Tags: tagsOf("snapshot") });
      images.set(ImageId, {
        ImageId, Name: input.Name, State: "pending", Architecture: "x86_64", OwnerId: "owner-test-invalid", RootDeviceName: instance.RootDeviceName,
        CreationDate: new Date(clock).toISOString(), Tags: tagsOf("image"),
        BlockDeviceMappings: [{ DeviceName: instance.RootDeviceName, Ebs: { SnapshotId, VolumeSize: 40 } }, { DeviceName: "/dev/sdb", VirtualName: "ephemeral0" }],
      });
      return { ImageId };
    }
    if (name === "DeregisterImageCommand") {
      if (!images.delete(input.ImageId)) throw providerError("InvalidAMIID.NotFound");
      return {};
    }
    if (name === "DescribeSnapshotsCommand")
      return { Snapshots: [...snapshots.values()].filter((snapshot) => matches(snapshot, input.Filters ?? [])) };
    if (name === "DeleteSnapshotCommand") {
      if (!snapshots.has(input.SnapshotId)) throw providerError("InvalidSnapshot.NotFound");
      if (busySnapshots.has(input.SnapshotId)) throw providerError("InvalidSnapshot.InUse");
      snapshots.delete(input.SnapshotId);
      return {};
    }
    if (name === "DescribeVolumesCommand") return described(input);
    if (name === "CreateVolumeCommand") {
      const known = tokens.get(input.ClientToken);
      if (known) return { ...(volumes.get(known) ?? { VolumeId: known, State: "creating" }) };
      const volume = addVolume({ AvailabilityZone: input.AvailabilityZone, Tags: input.TagSpecifications[0].Tags });
      tokens.set(input.ClientToken, volume.VolumeId);
      return { ...volume, State: "creating" };
    }
    if (name === "DeleteVolumeCommand") {
      const volume = volumes.get(input.VolumeId);
      if (!volume) throw providerError("InvalidVolume.NotFound");
      if (volume.Attachments.length > 0) throw providerError("VolumeInUse");
      volumes.delete(input.VolumeId);
      return {};
    }
    if (name === "AttachVolumeCommand") {
      const volume = volumes.get(input.VolumeId)!;
      if (volume.State !== "available") throw providerError("IncorrectState");
      volume.State = "in-use";
      volume.Attachments.push({ InstanceId: input.InstanceId });
      instances.get(input.InstanceId).BlockDeviceMappings.push({ DeviceName: input.Device, Ebs: { VolumeId: input.VolumeId } });
      return {};
    }
    if (name === "RunInstancesCommand") {
      const InstanceId = `i-${input.ClientToken}`;
      if (!instances.has(InstanceId))
        instances.set(InstanceId, {
          InstanceId, ClientToken: input.ClientToken, LaunchTime: new Date(clock).toISOString(), ImageId: input.ImageId, InstanceType: input.InstanceType, SubnetId: input.NetworkInterfaces[0].SubnetId,
          IamInstanceProfile: input.IamInstanceProfile, HibernationOptions: input.HibernationOptions, State: { Name: "running" }, RootDeviceName: input.BlockDeviceMappings[0].DeviceName,
          Tags: input.TagSpecifications[0].Tags,
          BlockDeviceMappings: [{ DeviceName: input.BlockDeviceMappings[0].DeviceName, Ebs: { VolumeId: `root-${InstanceId}` } }],
        });
      return { Instances: [instances.get(InstanceId)] };
    }
    if (name === "DescribeInstancesCommand") {
      const found = input.InstanceIds
        ? input.InstanceIds.map(standing)
        : [...instances.values()].map(settle).filter((instance) => matches(instance, input.Filters ?? []));
      const start = Number(input.NextToken ?? 0);
      const end = start + (input.InstanceIds ? found.length : options.pageSize ?? 1000);
      return { Reservations: found.slice(start, end).map((instance: any) => ({ Instances: [instance] })), ...(end < found.length ? { NextToken: String(end) } : {}) };
    }
    if (name === "CreateTagsCommand" || name === "DeleteTagsCommand") {
      for (const id of input.Resources) {
        const instance = instances.get(id);
        const kept = instance.Tags.filter((tag: Tag) => !input.Tags.some((changed: Tag) => changed.Key === tag.Key));
        instance.Tags = name === "CreateTagsCommand" ? [...kept, ...input.Tags] : kept;
      }
      return {};
    }
    throw new Error("unexpected ec2 " + name);
  };
  const dependencies = {
    ec2: { send: async (command: any) => {
      calls.push(command.constructor.name);
      await options.before?.(command.constructor.name, command.input);
      const fault = options.fault?.(command.constructor.name, command.input);
      if (fault) throw providerError(fault);
      return structuredClone(answer(command.constructor.name, command.input));
    } },
    iam: { send: async () => ({ InstanceProfile: { Arn: "arn:test:invalid:instance-profile/machine" } }) },
    s3: store.s3,
    now: () => new Date(clock),
    sleep: async (milliseconds: number) => { clock += milliseconds; },
    fetchContent: async () => runner,
  } as any;
  const testify = (memberId: string, memberStanding: "prepared" | "faulted" = "prepared") =>
    store.objects.set(`${memberPrefix(memberId)}/testimony.json`, {
      body: new TextEncoder().encode(JSON.stringify({
        version: 1, at: new Date(clock).toISOString(), bootId: "boot-1", standing: memberStanding, fault: memberStanding === "faulted" ? "prewarm-failed" : null,
      })),
      metadata: {},
    });
  const stockContext = (act: string, demand: Record<string, unknown> = {}) => {
    const { definition, configuration, credentials, runners } = context(null, "act", "run-1", "machine-1", { configuration: { attachedVolume: { mode: "none" }, ...(demand.configuration as object ?? {}) } });
    const filling = act === "stock-fill";
    return {
      actIdentity: `${act}-act`, act, scope: stockScope, credentials, runners,
      allocationState: allocationWith(null, false),
      definition: filling || act === "stock-observe" ? definition : null,
      posture: "running", memberId: null, imageDesignation: null, roster: [],
      ...demand, configuration,
    } as any;
  };
  const advance = (milliseconds: number) => { clock += milliseconds; };
  const context = (allocationState: any, actIdentity: string, launchingRun = "run-1", key = "machine-1", composition: Record<string, unknown> = {}) => {
    const base = launchContext({ cognitionFacet: null, machineSession: null });
    return {
      ...base,
      actIdentity,
      runId: launchingRun,
      inputDocument: { machine: key },
      definition: { ...base.definition, program: { flakeNix: "flake", flakeLock: "lock", entryFiles: [] } },
      configuration: {
        ...base.configuration,
        client: { endpoint: { mode: "aws-standard" }, s3AddressingStyle: "virtual-hosted", connectionTimeoutMilliseconds: 1000, requestTimeoutMilliseconds: 1000, maximumAttempts: 1 },
        statusCarriage: { ...base.configuration.statusCarriage, retention: "retain" },
        attachedVolume: keyedVolume,
        ...(composition.configuration as object ?? {}),
      },
      provisionStanding: composition.provisionStanding ?? null,
      imageDesignation: composition.imageDesignation ?? null,
      allocationState,
      runState: null,
      runners: { ...base.runners, linuxAmd64: { path: "/runners/amd64", sha256: sha256(Buffer.from(runner)) } },
    } as any;
  };
  const launchOnce = async (allocationState: any, actIdentity: string, launchingRun?: string, key?: string) => {
    const { createLaunch } = await loadLaunch();
    return createLaunch(dependencies)(context(allocationState, actIdentity, launchingRun, key));
  };
  const conduct = async (allocationState: any, launchingRun = "run-1", key = "machine-1") => {
    const recorded: any[] = [];
    let state = allocationState;
    const maximumActs = 8;
    for (let act = 1; act <= maximumActs; act += 1) {
      const account = await launchOnce(state, `${launchingRun}-act-${act}`, launchingRun, key);
      state = account.allocationState;
      recorded.push(structuredClone(state!.existingVolume));
      if (account.runState !== null || account.outcome.kind !== "witnessed") return { account, recorded, state };
    }
    throw new Error("launch never settled");
  };
  return { volumes, instances, images, snapshots, busySnapshots, calls, testify, advance, stockContext, elapsed: () => clock - Date.parse("2026-12-20T00:00:00Z"), storeCalls: store.calls, objects: store.objects, dependencies, addVolume, context, launchOnce, conduct };
}

export function addWaitingMachine(
  world: ReturnType<typeof keyedWorld>,
  Tags: Array<{ Key?: string; Value?: string }>,
  memberId: string,
  fields: { testified?: boolean; instance?: Record<string, unknown> } = {},
) {
  const InstanceId = `i-${memberId}`;
  const instance: any = {
    InstanceId, ClientToken: sha256(`sdlc-stock-member\0${memberId}`), LaunchTime: "2026-12-19T00:00:00.000Z", ImageId: "ami-test-invalid",
    InstanceType: "base.type", SubnetId: "subnet-test-invalid", IamInstanceProfile: { Arn: "arn:test:invalid:instance-profile/machine" },
    HibernationOptions: { Configured: true }, State: { Name: "running" }, RootDeviceName: "/dev/sda1", Tags,
    BlockDeviceMappings: [{ DeviceName: "/dev/sda1", Ebs: { VolumeId: `root-${InstanceId}` } }],
    ...fields.instance,
  };
  world.instances.set(InstanceId, instance);
  if (fields.testified !== false) world.testify(memberId);
  return instance;
}

export const designation = (imageIdentity: string, witness: Record<string, unknown> = {}) => ({
  placement: "aws-ec2",
  compositionIdentity: "c".repeat(64),
  imageIdentity,
  witness: {
    version: 1, region: "test-region-1", ownerId: "owner-test-invalid", architecture: "x86_64",
    rootDeviceName: "/dev/sda1", rootGiB: 40, snapshotIds: ["snap-1"], ...witness,
  },
});
export const preparedImage = (ImageId: string, fields: Record<string, unknown> = {}) => ({
  ImageId, Name: ImageId, State: "available", Architecture: "x86_64", OwnerId: "owner-test-invalid", RootDeviceName: "/dev/sda1",
  CreationDate: "2026-12-20T00:00:00.000Z", Tags: [], BlockDeviceMappings: [{ DeviceName: "/dev/sda1", Ebs: { SnapshotId: "snap-1", VolumeSize: 40 } }],
  ...fields,
});

export const allocationWith = (existingVolume: unknown, attachedVolume = true) => {
  const { allocationState } = launchContext({ cognitionFacet: null, machineSession: null });
  return { ...allocationState, existingVolume, qualifiedConstraints: { ...allocationState.qualifiedConstraints, attachedVolume } };
};
