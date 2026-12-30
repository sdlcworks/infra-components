import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "bun:test";
import type { AwsEc2Configuration } from "../../task-providers/aws-ec2/schemas";
import { loadGuest, loadPool, loadSchemas } from "./load-aws-ec2";
import { allocationWith, keyedWorld } from "./world";

const { awsPoolCloudInitProgram } = await loadGuest();
const { AwsEc2ConfigurationSchema } = await loadSchemas();
const {
  buildPoolInstanceInput,
  claimPooledInstance,
  poolConfigurationOf,
  poolShape,
  replenishPool,
  EXPEDIENT_POOL_DEFAULT,
  POOL_TAG_DIGEST,
  POOL_TAG_MVP,
  POOL_TAG_SLOT,
} = await loadPool();

const reservoir = { minReady: 2, maxReady: 4, prewarm: true, readinessStaleSeconds: 120, assignmentPollSeconds: 2 };
const sha256 = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const hex64 = "a".repeat(64);

const configuration = () => ({
  statusCarriage: { bucket: "task-evidence", prefix: "tasks", maximumObjectBytes: 1048576 },
  attachedVolume: {
    mode: "persistent-keyed",
    deviceName: "/dev/xvdb",
    volumeType: "gp3",
    sizeGiB: 60,
    iops: null,
    throughputMiBps: null,
    encrypted: true,
    kmsKeyId: null,
    keyInputPointer: "/machine_key",
    deleteOnRetire: false,
  },
  machine: {
    imageId: "ami-1234",
    instanceType: "t3.large",
    subnetId: "subnet-1",
    securityGroupIds: ["sg-1"],
    instanceProfileArn: "arn:aws:iam::1:instance-profile/machines",
    keyName: null,
    tenancy: "default",
    capacityReservationPreference: "none",
    cpuCredits: { mode: "standard" },
    ebsOptimized: true,
    associatePublicIpv4Address: false,
    metadata: { httpEndpoint: "enabled", httpTokens: "required", httpPutResponseHopLimit: 2 },
  },
  rootVolume: { volumeType: "gp3", sizeGiB: 40, iops: null, throughputMiBps: null, encrypted: true, kmsKeyId: null, deleteOnTermination: true },
  guest: {
    shellPath: "/bin/bash",
    nodePath: "/usr/bin/node",
    awsCliPath: "/usr/bin/aws",
    tarPath: "/usr/bin/tar",
    workspaceRoot: "/var/lib/sdlc-task",
    dataMountPath: "/var/lib/sdlc-data",
    pathDirectories: ["/usr/bin", "/bin"],
  },
}) as unknown as AwsEc2Configuration;

const allocation = () => ({
  version: 1,
  configurationDigest: hex64,
  image: { id: "ami-1234", ownerId: "1", rootDeviceName: "/dev/xvda", architecture: "x86_64" },
  instanceType: { name: "t3.large", vcpus: 2, memoryMiB: 8192, hibernationSupported: true, burstCreditsSupported: true },
  network: { subnetId: "subnet-1", vpcId: "vpc-1", availabilityZone: "eu-west-1a", securityGroupIds: ["sg-1"], securityGroupVpcId: "vpc-1" },
  instanceProfileArn: "arn:aws:iam::1:instance-profile/machines",
  existingVolume: null,
  qualifiedConstraints: { os: "linux", architecture: "x86_64", vcpus: 2, memoryMiB: 8192, workspaceGiB: 40, attachedVolume: true, gpu: false },
}) as any;

const carriage = () => ({
  version: 1,
  bucket: "task-evidence",
  runPrefix: "tasks/relationships/" + hex64 + "/runs/" + sha256("run-1"),
  archiveSha256: sha256("archive"),
  treeSha256: sha256("tree"),
  runnerSha256: sha256("runner"),
  deliverySha256: sha256("delivery"),
  lastEnvironmentSequence: 0,
  lastCommandSequence: 0,
}) as any;

function poolInstance(slotToken: string, overrides: Record<string, unknown> = {}) {
  return {
    InstanceId: "i-" + slotToken.slice(0, 8),
    ClientToken: sha256(`sdlc-task-ec2-pool-v1\0${slotToken}`),
    ImageId: "ami-1234",
    InstanceType: "t3.large",
    SubnetId: "subnet-1",
    IamInstanceProfile: { Arn: "arn:aws:iam::1:instance-profile/machines" },
    HibernationOptions: { Configured: true },
    State: { Name: "running" },
    LaunchTime: "2026-12-17T10:00:00Z",
    BlockDeviceMappings: [{ DeviceName: "/dev/xvda", Ebs: { VolumeId: "vol-" + slotToken.slice(0, 8) } }],
    Tags: [
      { Key: POOL_TAG_DIGEST, Value: "set-below" },
      { Key: POOL_TAG_SLOT, Value: slotToken },
    ],
    ...overrides,
  };
}

function fakes(now: string, instances: any[], objects: Map<string, { bytes: Uint8Array; metadata: Record<string, string> }>) {
  const ec2Calls: { name: string; input: any }[] = [];
  const s3Calls: { name: string; input: any }[] = [];
  const dependencies = {
    now: () => new Date(now),
    sleep: async () => {},
    fetchContent: async () => new TextEncoder().encode("runner"),
    ec2: {
      send: async (command: any) => {
        const name = command.constructor.name;
        ec2Calls.push({ name, input: command.input });
        if (name === "DescribeInstancesCommand") {
          const filters: any[] = command.input.Filters ?? [];
          const matching = instances.filter((instance) => filters.every((filter: any) => {
            if (filter.Name === "instance-state-name") return filter.Values.includes(instance.State.Name);
            if (filter.Name === "tag-key") return (instance.Tags ?? []).some((tag: any) => tag.Key === filter.Values[0]);
            if (filter.Name.startsWith("tag:")) {
              const key = filter.Name.slice(4);
              return (instance.Tags ?? []).some((tag: any) => tag.Key === key && filter.Values.includes(tag.Value));
            }
            return true;
          }));
          return { Reservations: matching.length ? [{ Instances: matching }] : [] };
        }
        return {};
      },
    },
    iam: { send: async () => ({}) },
    s3: {
      send: async (command: any) => {
        const name = command.constructor.name;
        s3Calls.push({ name, input: command.input });
        const key = command.input.Key as string;
        if (name === "PutObjectCommand") {
          if (objects.has(key)) {
            const error = new Error("PreconditionFailed");
            (error as any).name = "PreconditionFailed";
            throw error;
          }
          objects.set(key, { bytes: new Uint8Array(command.input.Body), metadata: command.input.Metadata ?? {} });
          return {};
        }
        if (name === "GetObjectCommand") {
          const existing = objects.get(key);
          if (!existing) {
            const error = new Error("NoSuchKey");
            (error as any).name = "NoSuchKey";
            throw error;
          }
          return {
            Metadata: existing.metadata,
            Body: { transformToByteArray: async () => existing.bytes },
          };
        }
        return {};
      },
    },
  } as any;
  return { dependencies, ec2Calls, s3Calls };
}

function context(config: AwsEc2Configuration) {
  return {
    runId: "run-1",
    configuration: config,
    allocationState: allocation(),
    runState: null,
    inputDocument: { machine_key: "key-1" },
  } as any;
}

test("the pool bootstrap is sound shell and defers every run-scoped value to the assignment", () => {
  const config = configuration();
  const script = awsPoolCloudInitProgram(config, {
    contentPrefix: "tasks/pools/" + hex64 + "/content",
    slotPrefix: "tasks/pools/" + hex64 + "/slots/" + hex64,
    archiveSha256: sha256("archive"),
    runnerSha256: sha256("runner"),
    flakeSelector: "entries.x86_64-linux.supervisor",
    prewarm: true,
    assignmentPollSeconds: 2,
  });
  const bootstrap = script.match(/cat > \/usr\/local\/lib\/sdlc-guest-bootstrap\.sh <<'([^']+)'\n([\s\S]*?)\n\1\n/)?.[2];
  assert.ok(bootstrap);
  assert.ok(bootstrap.includes("ready.json"));
  assert.ok(bootstrap.includes("assignment.json"));
  assert.ok(bootstrap.includes("launch-ready.json"));
  assert.ok(bootstrap.includes("runPrefix"));
  assert.ok(!bootstrap.includes("__ARCHIVE_SHA256__"));
  assert.ok(bootstrap.includes("nix --extra-experimental-features"));
  assert.match(script, /systemctl daemon-reload && systemctl enable --now sdlc-guest.service\n$/);
  for (const shell of [script, bootstrap]) execFileSync("bash", ["-n"], { input: shell });
});

test("a claim is one conditional write: the winner takes the slot, a raced slot is skipped", async () => {
  const config = configuration();
  const shape = poolShape(config, allocation(), carriage());
  const taken = sha256("slot-taken");
  const open = sha256("slot-open");
  const slots = [poolInstance(taken), poolInstance(open)].map((instance) => ({
    ...instance,
    Tags: instance.Tags.map((tag: any) => tag.Key === POOL_TAG_DIGEST ? { ...tag, Value: shape.digest } : tag),
  }));
  const objects = new Map<string, { bytes: Uint8Array; metadata: Record<string, string> }>();
  const ready = (slot: string, prewarmed: boolean) => objects.set(
    `tasks/pools/${shape.digest}/slots/${slot}/ready.json`,
    { bytes: new TextEncoder().encode(JSON.stringify({ at: "2026-12-17T11:59:30Z", prewarmed })), metadata: {} },
  );
  ready(taken, true);
  ready(open, true);
  objects.set(`tasks/pools/${shape.digest}/slots/${taken}/assignment.json`, {
    bytes: new TextEncoder().encode("someone-else"),
    metadata: {},
  });
  const { dependencies, ec2Calls } = fakes("2026-12-17T12:00:00Z", slots, objects);
  const claimed = await claimPooledInstance(dependencies, context(config), reservoir, shape, carriage());
  assert.ok(claimed);
  assert.equal(claimed.instanceId, "i-" + open.slice(0, 8));
  assert.equal(claimed.clientToken, sha256(`sdlc-task-ec2-pool-v1\0${open}`));
  assert.equal(claimed.rootVolumeId, "vol-" + open.slice(0, 8));
  const created = ec2Calls.find((call) => call.name === "CreateTagsCommand");
  assert.ok(created);
  const tags = Object.fromEntries(created.input.Tags.map((tag: any) => [tag.Key, tag.Value]));
  assert.equal(tags["sdlc:run-digest"], sha256("run-1"));
  assert.equal(tags["sdlc:client-token"], claimed.clientToken);
  assert.equal(tags[POOL_TAG_MVP], "px763-claimed");
  const removed = ec2Calls.find((call) => call.name === "DeleteTagsCommand");
  assert.ok(removed);
  assert.equal(removed.input.Tags[0].Key, POOL_TAG_SLOT);
  assert.ok(objects.has(`tasks/pools/${shape.digest}/slots/${open}/assignment.json`));
});

test("a stale slot is never claimed and an empty pool yields null", async () => {
  const config = configuration();
  const shape = poolShape(config, allocation(), carriage());
  const stale = sha256("slot-stale");
  const slots = [poolInstance(stale)].map((instance) => ({
    ...instance,
    Tags: instance.Tags.map((tag: any) => tag.Key === POOL_TAG_DIGEST ? { ...tag, Value: shape.digest } : tag),
  }));
  const objects = new Map<string, { bytes: Uint8Array; metadata: Record<string, string> }>();
  objects.set(`tasks/pools/${shape.digest}/slots/${stale}/ready.json`, {
    bytes: new TextEncoder().encode(JSON.stringify({ at: "2026-12-17T11:00:00Z", prewarmed: true })),
    metadata: {},
  });
  const { dependencies } = fakes("2026-12-17T12:00:00Z", slots, objects);
  const claimed = await claimPooledInstance(dependencies, context(config), reservoir, shape, carriage());
  assert.equal(claimed, null);
});

test("replenishment tops the reservoir up to the threshold and retires slots gone silent", async () => {
  const config = configuration();
  const shape = poolShape(config, allocation(), carriage());
  const silent = sha256("slot-silent");
  const slots = [poolInstance(silent, { LaunchTime: "2026-12-17T10:00:00Z" })].map((instance) => ({
    ...instance,
    Tags: instance.Tags.map((tag: any) => tag.Key === POOL_TAG_DIGEST ? { ...tag, Value: shape.digest } : tag),
  }));
  const objects = new Map<string, { bytes: Uint8Array; metadata: Record<string, string> }>();
  const { dependencies, ec2Calls } = fakes("2026-12-17T12:00:00Z", slots, objects);
  await replenishPool(dependencies, context(config), config, reservoir, shape, {
    archive: new TextEncoder().encode("pool-archive"),
    runner: new TextEncoder().encode("runner"),
    flakeSelector: "entries.x86_64-linux.supervisor",
  });
  const terminated = ec2Calls.find((call) => call.name === "TerminateInstancesCommand");
  assert.ok(terminated);
  assert.deepEqual(terminated.input.InstanceIds, ["i-" + silent.slice(0, 8)]);
  const launches = ec2Calls.filter((call) => call.name === "RunInstancesCommand");
  assert.equal(launches.length, 2);
  for (const launch of launches) {
    const tags = Object.fromEntries(launch.input.TagSpecifications[0].Tags.map((tag: any) => [tag.Key, tag.Value]));
    assert.equal(tags[POOL_TAG_DIGEST], shape.digest);
    assert.ok(/^[0-9a-f]{64}$/.test(tags[POOL_TAG_SLOT]));
    assert.equal(tags[POOL_TAG_MVP], "px763");
    assert.equal(launch.input.HibernationOptions.Configured, true);
  }
  assert.ok(objects.has(`tasks/pools/${shape.digest}/content/task/archive`));
});

test("a denied pool-slot tag removal does not lose the claim", async () => {
  const config = configuration();
  const shape = poolShape(config, allocation(), carriage());
  const open = sha256("slot-open");
  const slots = [poolInstance(open)].map((instance) => ({
    ...instance,
    Tags: instance.Tags.map((tag: any) => tag.Key === POOL_TAG_DIGEST ? { ...tag, Value: shape.digest } : tag),
  }));
  const objects = new Map<string, { bytes: Uint8Array; metadata: Record<string, string> }>();
  objects.set(`tasks/pools/${shape.digest}/slots/${open}/ready.json`, {
    bytes: new TextEncoder().encode(JSON.stringify({ at: "2026-12-17T11:59:30Z", prewarmed: true })),
    metadata: {},
  });
  const { dependencies, ec2Calls } = fakes("2026-12-17T12:00:00Z", slots, objects);
  const send = dependencies.ec2.send;
  dependencies.ec2.send = async (command: any) => {
    if (command.constructor.name === "DeleteTagsCommand") {
      ec2Calls.push({ name: "DeleteTagsCommand", input: command.input });
      const error = new Error("UnauthorizedOperation");
      (error as any).name = "UnauthorizedOperation";
      throw error;
    }
    return send(command);
  };
  const claimed = await claimPooledInstance(dependencies, context(config), reservoir, shape, carriage());
  assert.ok(claimed);
  assert.equal(claimed.instanceId, "i-" + open.slice(0, 8));
  assert.ok(ec2Calls.some((call) => call.name === "CreateTagsCommand"));
  assert.ok(objects.has(`tasks/pools/${shape.digest}/slots/${open}/assignment.json`));
});

test("replenishment ignores claimed slots and trims the reservoir to its ceiling", async () => {
  const config = configuration();
  const shape = poolShape(config, allocation(), carriage());
  const claimedToken = sha256("slot-claimed");
  const idleTokens = Array.from({ length: 6 }, (_, index) => sha256(`slot-idle-${index}`));
  const slots = [
    poolInstance(claimedToken, { LaunchTime: "2026-12-17T09:00:00Z" }),
    ...idleTokens.map((token, index) =>
      poolInstance(token, { LaunchTime: `2026-12-17T11:0${index}:00Z` })),
  ].map((instance) => ({
    ...instance,
    Tags: instance.Tags.map((tag: any) => tag.Key === POOL_TAG_DIGEST ? { ...tag, Value: shape.digest } : tag),
  }));
  const objects = new Map<string, { bytes: Uint8Array; metadata: Record<string, string> }>();
  objects.set(`tasks/pools/${shape.digest}/slots/${claimedToken}/assignment.json`, {
    bytes: new TextEncoder().encode("claimed"),
    metadata: {},
  });
  for (const token of idleTokens) {
    objects.set(`tasks/pools/${shape.digest}/slots/${token}/ready.json`, {
      bytes: new TextEncoder().encode(JSON.stringify({ at: "2026-12-17T11:59:30Z", prewarmed: true })),
      metadata: {},
    });
  }
  const { dependencies, ec2Calls } = fakes("2026-12-17T12:00:00Z", slots, objects);
  await replenishPool(dependencies, context(config), config, reservoir, shape, {
    archive: new TextEncoder().encode("pool-archive"),
    runner: new TextEncoder().encode("runner"),
    flakeSelector: "entries.x86_64-linux.supervisor",
  });
  assert.equal(ec2Calls.filter((call) => call.name === "RunInstancesCommand").length, 0);
  const terminated = ec2Calls.find((call) => call.name === "TerminateInstancesCommand");
  assert.ok(terminated);
  assert.equal(terminated.input.InstanceIds.length, 2);
  for (const instanceId of terminated.input.InstanceIds) {
    assert.ok([idleTokens[4], idleTokens[5]].some((token) => instanceId === "i-" + token.slice(0, 8)));
    assert.notEqual(instanceId, "i-" + claimedToken.slice(0, 8));
  }
});

test("a pooled instance launch input stays inside the pinned machine shape", () => {
  const config = configuration();
  const shape = poolShape(config, allocation(), carriage());
  const slotToken = sha256("slot-shape");
  const input = buildPoolInstanceInput(config, allocation(), reservoir, shape, slotToken, "entries.x86_64-linux.supervisor");
  assert.equal(input.ImageId, "ami-1234");
  assert.equal(input.InstanceType, "t3.large");
  assert.equal(input.ClientToken, sha256(`sdlc-task-ec2-pool-v1\0${slotToken}`));
  assert.equal(input.HibernationOptions?.Configured, true);
  assert.equal(input.BlockDeviceMappings?.length, 1);
  assert.ok(!JSON.stringify(input.TagSpecifications).includes("sdlc:run-digest"));
});

test("every relationship keeps one waiting machine, except one whose volume is made per run", () => {
  const config = configuration();
  assert.deepEqual(poolConfigurationOf(config), EXPEDIENT_POOL_DEFAULT);
  assert.equal(EXPEDIENT_POOL_DEFAULT.minReady, 1);
  assert.equal(EXPEDIENT_POOL_DEFAULT.maxReady, 1);
  assert.equal(poolConfigurationOf({ ...config, attachedVolume: { mode: "create-per-run" } } as any), null);
});

test("the pool is not a configuration key, so standing configurations keep their published shape", () => {
  assert.ok(!Object.hasOwn(AwsEc2ConfigurationSchema.shape, "pool"));
});

const ready = { mode: "keyed", volumes: {} };
const waitingTag = (instance: any) => instance.Tags.find((tag: any) => tag.Key === POOL_TAG_MVP)?.Value;

function heartbeat(world: ReturnType<typeof keyedWorld>) {
  for (const instance of world.instances.values()) {
    const tags = Object.fromEntries(instance.Tags.map((tag: any) => [tag.Key, tag.Value]));
    if (!tags[POOL_TAG_SLOT]) continue;
    world.objects.set(`task-runs/pools/${tags[POOL_TAG_DIGEST]}/slots/${tags[POOL_TAG_SLOT]}/ready.json`, {
      body: new TextEncoder().encode(JSON.stringify({ at: world.dependencies.now().toISOString(), prewarmed: true })), metadata: {},
    });
  }
}

test("a second ask claims the machine the first left waiting, and exactly one waits after each", async () => {
  const world = keyedWorld();
  const first = await world.conduct(allocationWith(ready), "run-1", "machine-1");
  assert.deepEqual(first.account.outcome, { kind: "witnessed" });
  const waiting = [...world.instances.values()].filter((instance) => waitingTag(instance) === "px763");
  assert.equal(waiting.length, 1);
  assert.notEqual(waiting[0].InstanceId, first.account.runState!.instanceId);
  assert.ok(!waiting[0].Tags.some((tag: any) => tag.Key === "sdlc:run-digest"));

  heartbeat(world);
  const second = await world.conduct(first.state, "run-2", "machine-2");
  assert.deepEqual(second.account.outcome, { kind: "witnessed" });
  assert.equal(second.account.runState!.instanceId, waiting[0].InstanceId);
  assert.equal(waitingTag(world.instances.get(waiting[0].InstanceId)), "px763-claimed");
  assert.equal([...world.instances.values()].filter((instance) => waitingTag(instance) === "px763").length, 1);
});

test("a launch repeated after its own fresh machine never claims a second", async () => {
  const world = keyedWorld();
  const first = await world.conduct(allocationWith(ready), "run-1", "machine-1");
  heartbeat(world);
  const volume = world.volumes.get(first.account.runState!.attachedVolumeId!)!;
  volume.State = "available";
  const repeated = await world.conduct(first.state, "run-1", "machine-1");
  assert.equal(repeated.account.runState!.instanceId, first.account.runState!.instanceId);
  assert.equal([...world.instances.values()].filter((instance) => waitingTag(instance) === "px763").length, 1);
});

test("a claim repeated returns the same machine", async () => {
  const world = keyedWorld();
  const first = await world.conduct(allocationWith(ready), "run-1", "machine-1");
  heartbeat(world);
  const second = await world.conduct(first.state, "run-2", "machine-2");
  heartbeat(world);
  world.volumes.get(second.account.runState!.attachedVolumeId!)!.State = "available";
  const repeated = await world.conduct(second.state, "run-2", "machine-2");
  assert.equal(repeated.account.runState!.instanceId, second.account.runState!.instanceId);
});

test("a failing reservoir never fails the ask", async () => {
  const world = keyedWorld({ fault: (command, input) =>
    command === "RunInstancesCommand" && input.TagSpecifications[0].Tags.some((tag: any) => tag.Key === POOL_TAG_SLOT)
      ? "InsufficientInstanceCapacity" : null });
  const { account } = await world.conduct(allocationWith(ready));
  assert.deepEqual(account.outcome, { kind: "witnessed" });
  assert.equal(world.instances.size, 1);
});

for (const [failing, fault] of [
  ["tagging the spare", (command: string) => command === "CreateTagsCommand" ? "UnauthorizedOperation" : null],
  ["looking for a spare", (command: string, input: any) => command === "DescribeInstancesCommand" && input.Filters ? "UnauthorizedOperation" : null],
] as const) {
  test(`an ask whose claim fails at ${failing} launches fresh and succeeds`, async () => {
    let broken = false;
    const world = keyedWorld({ fault: (command, input) => broken ? fault(command, input) : null });
    const first = await world.conduct(allocationWith(ready), "run-1", "machine-1");
    const [spare] = [...world.instances.values()].filter((instance) => waitingTag(instance) === "px763");
    heartbeat(world);
    broken = true;
    const second = await world.conduct(first.state, "run-2", "machine-2");
    assert.deepEqual(second.account.outcome, { kind: "witnessed" });
    const taken = world.instances.get(second.account.runState!.instanceId);
    assert.notEqual(taken.InstanceId, spare.InstanceId);
    assert.ok(!taken.Tags.some((tag: any) => tag.Key === POOL_TAG_DIGEST));
    assert.equal(waitingTag(spare), "px763");
  });
}

test("an ask whose pool storage is denied launches fresh and succeeds", async () => {
  const world = keyedWorld();
  const first = await world.conduct(allocationWith(ready), "run-1", "machine-1");
  const send = world.dependencies.s3.send;
  world.dependencies.s3.send = async (command: any) => {
    if (command.input.Key?.includes("/pools/")) throw Object.assign(new Error("denied"), { name: "AccessDenied" });
    return send(command);
  };
  const second = await world.conduct(first.state, "run-2", "machine-2");
  assert.deepEqual(second.account.outcome, { kind: "witnessed" });
});

test("a spare whose run launched another machine powers off without running the task", () => {
  const root = mkdtempSync(join(tmpdir(), "ec2-pool-"));
  try {
    const program = (name: string, body: string) => {
      writeFileSync(join(root, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
      return join(root, name);
    };
    program("systemctl", `echo "$1" >> ${root}/log`);
    const base = configuration();
    const config = {
      ...base,
      attachedVolume: { mode: "none" },
      guest: { ...base.guest, workspaceRoot: root, nodePath: program("node", `case "$1" in -e) printf %s "$LAUNCHED";; *) echo carriage >> ${root}/log;; esac`), pathDirectories: [root, "/usr/bin", "/bin"] },
    } as AwsEc2Configuration;
    const script = awsPoolCloudInitProgram(config, {
      contentPrefix: "content", slotPrefix: "slot", archiveSha256: hex64, runnerSha256: hex64, flakeSelector: "run", prewarm: false, assignmentPollSeconds: 2,
    });
    const tail = script.slice(script.indexOf("launched=$("), script.indexOf("\nSDLC_GUEST_BOOTSTRAP\n"));
    const run = (launched: string) => {
      writeFileSync(join(root, "log"), "");
      writeFileSync(join(root, "task-runner"), "");
      execFileSync("bash", ["-c", `set -euo pipefail\n${tail}`], { env: { PATH: `${root}:/usr/bin:/bin`, LAUNCHED: launched } });
      return readFileSync(join(root, "log"), "utf8");
    };
    assert.equal(run("other"), "poweroff\n");
    assert.equal(run("own"), "carriage\n");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
