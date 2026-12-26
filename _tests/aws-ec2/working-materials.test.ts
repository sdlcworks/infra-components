import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "bun:test";
import type { AwsEc2Configuration } from "../../task-providers/aws-ec2/schemas";
import { loadGuest, loadLaunch, loadLifecycle } from "./load-aws-ec2";

const { createLaunch } = await loadLaunch();
const { createResume, createRetire } = await loadLifecycle();
const { awsGuestCarriageProgram } = await loadGuest();

const sha256 = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const digest = "a".repeat(64);
const runId = "run-1";
const runPrefix = `task-runs/relationships/${digest}/runs/${sha256(runId)}`;
const materialsPrefix = `${runPrefix}/working-materials/`;
const handle = "opaque-test-handle";
const machineSession = {
  clientId: "machine-run:run-1",
  refreshHandle: handle,
  platformUrl: "https://platform.test.invalid",
  projectName: "checkout",
  branchName: "dev-1",
};
const cognitionFacet = { source: "personal", sourceIdentity: "facet-source", expiresAt: "2026-12-20T00:00:00Z", value: "opaque-test-facet" };
const carriage = {
  version: 1, bucket: "carriage.test.invalid", runPrefix, archiveSha256: digest, treeSha256: digest, runnerSha256: digest, deliverySha256: digest,
  lastEnvironmentSequence: 0, lastCommandSequence: 0,
};
const metadata = {
  "run-digest": sha256(runId), "configuration-digest": digest, "archive-sha256": digest, "tree-sha256": digest, "runner-sha256": digest,
};

function bucket() {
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

const materialsKey = (actIdentity: string) => `${materialsPrefix}${sha256(actIdentity)}.json`;
const materialsOf = (objects: Map<string, { body: Uint8Array }>, actIdentity: string) =>
  JSON.parse(new TextDecoder().decode(objects.get(materialsKey(actIdentity))!.body));

const launchConfiguration = () => ({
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

const launchContext = (materials: { cognitionFacet: unknown; machineSession: unknown }) => ({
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
  runners: { linuxAmd64: { path: "/runners/amd64", sha256: digest }, linuxArm64: { path: "/runners/arm64", sha256: digest }, maximumOutputBytes: 65536 },
}) as any;

async function launch(materials: { cognitionFacet: unknown; machineSession: unknown }, world = bucket(), launched: any[] = []) {
  const ec2 = {
    async send(command: any) {
      world.calls.push(`ec2:${command.constructor.name}`);
      if (command.constructor.name === "RunInstancesCommand") launched.push(command.input);
      throw Object.assign(new Error("refused"), { name: "UnauthorizedOperation", $metadata: { httpStatusCode: 403 } });
    },
  };
  const account = await createLaunch({ ec2, iam: { send: async () => ({}) }, s3: world.s3, now: () => new Date(), sleep: async () => {} } as any)(launchContext(materials));
  return { ...world, account };
}

function resumeWorld() {
  const world = bucket();
  let instanceState = "stopped";
  const runState = {
    version: 1, configurationDigest: digest, clientToken: "token", instanceId: "i-1", rootVolumeId: "vol-root", attachedVolumeId: null,
    attachedVolumeOwnership: null, carriage, launchAssociationDigest: digest, lastProviderState: "stopped",
    pauseWitnessedAt: "2026-12-10T00:00:00Z", commandSequence: 0, supervisorCommandSequence: 0,
  };
  const ec2 = {
    async send(command: any) {
      const name = command.constructor.name;
      world.calls.push(`ec2:${name}`);
      if (name === "StartInstancesCommand") instanceState = "running";
      if (name === "TerminateInstancesCommand") instanceState = "terminated";
      return {
        Reservations: [{ Instances: [{
          InstanceId: "i-1", ClientToken: "token", State: { Name: instanceState }, HibernationOptions: { Configured: true },
          BlockDeviceMappings: [{ Ebs: { VolumeId: "vol-root" } }],
          Tags: [
            { Key: "sdlc:run-digest", Value: sha256(runId) }, { Key: "sdlc:configuration-digest", Value: digest },
            { Key: "sdlc:archive-sha256", Value: digest }, { Key: "sdlc:tree-sha256", Value: digest }, { Key: "sdlc:client-token", Value: "token" },
          ],
        }] }],
      };
    },
  };
  const dependencies = { s3: world.s3, ec2, iam: { send: async () => ({}) }, now: () => new Date("2026-12-11T00:00:00Z"), sleep: async () => {} } as any;
  const context = (actIdentity: string) => ({
    actIdentity, runId, allocationState: null, runState, cognitionFacet, machineSession,
    environmentStatus: { version: 1, lastSequence: 0, entryExited: false, commandAcknowledgements: [] },
    configuration: {
      statusCarriage: { bucket: "carriage.test.invalid", prefix: "task-runs", maximumObjectBytes: 1_000_000 },
      lifecycle: { pauseMode: "hibernate", pausedRetentionSeconds: 3600, cancelGraceMilliseconds: 1000, providerPollMilliseconds: 100, supervisorLane: { mode: "none" } },
      attachedVolume: { mode: "none" },
    },
  }) as any;
  return {
    ...world,
    resume: (actIdentity: string) => createResume(dependencies)(context(actIdentity)),
    retire: (actIdentity: string) => createRetire(dependencies)(context(actIdentity)),
  };
}

test("launch writes working materials before the launch command", async () => {
  const { objects, calls } = await launch({ cognitionFacet, machineSession });
  const written = calls.indexOf(`PutObjectCommand:${materialsKey("launch-act")}`);
  assert.ok(written >= 0);
  assert.ok(written < calls.indexOf("ec2:RunInstancesCommand"));
  assert.deepEqual(materialsOf(objects, "launch-act"), { version: 1, actIdentity: "launch-act", cognitionFacet, machineSession });
});

test("resume writes a fresh act's materials and removes the previous act's", async () => {
  const w = resumeWorld();
  w.objects.set(materialsKey("earlier-act"), { body: new TextEncoder().encode("{}"), metadata });
  const account = await w.resume("resume-act");
  assert.equal(account.outcome.kind, "witnessed");
  assert.deepEqual([...w.objects.keys()].filter((key) => key.startsWith(materialsPrefix)), [materialsKey("resume-act")]);
  assert.deepEqual(materialsOf(w.objects, "resume-act"), { version: 1, actIdentity: "resume-act", cognitionFacet, machineSession });
  assert.ok(w.calls.indexOf(`PutObjectCommand:${materialsKey("resume-act")}`) < w.calls.indexOf("ec2:StartInstancesCommand"));
});

test("no act writes materials into run state, allocation state or status", async () => {
  const launched = await launch({ cognitionFacet, machineSession });
  const resumed = await resumeWorld().resume("resume-act");
  for (const account of [launched.account, resumed]) {
    const serialised = JSON.stringify(account);
    assert.ok(!serialised.includes(handle));
    assert.ok(!serialised.includes(cognitionFacet.value));
  }
});

test("an act without session or facet still writes materials naming neither", async () => {
  const { objects } = await launch({ cognitionFacet: null, machineSession: null });
  assert.deepEqual(materialsOf(objects, "launch-act"), { version: 1, actIdentity: "launch-act", cognitionFacet: null, machineSession: null });
});

test("the guest installs materials owner-only and deletes the object", () => {
  const root = mkdtempSync(join(tmpdir(), "ec2-materials-"));
  try {
    const config = {
      attachedVolume: { mode: "none" },
      statusCarriage: { bucket: "task-evidence" },
      lifecycle: { providerPollMilliseconds: 50 },
      guest: {
        shellPath: "/bin/bash", nodePath: "/usr/bin/node", awsCliPath: join(root, "aws"), tarPath: "/usr/bin/tar",
        workspaceRoot: root, dataMountPath: "/var/lib/sdlc-data", pathDirectories: ["/usr/bin", "/bin"],
      },
    } as AwsEc2Configuration;
    const prefix = "run";
    const store = join(root, "store");
    mkdirSync(join(store, prefix, "working-materials"), { recursive: true });
    mkdirSync(join(store, prefix, "status"), { recursive: true });
    const materials = JSON.stringify({ version: 1, actIdentity: "launch-act", cognitionFacet: null, machineSession });
    writeFileSync(join(store, prefix, "working-materials", `${sha256("launch-act")}.json`), materials);
    writeFileSync(config.guest.awsCliPath, `#!/bin/sh
set -eu
case "$2" in
  list-objects-v2)
    printf '{"Contents":['
    separator=
    for path in "$TEST_STORE/$6"*.json; do
      [ -f "$path" ] || continue
      printf '%s{"Key":"%s%s"}' "$separator" "$6" "$(basename "$path")"
      separator=,
    done
    printf ']}';;
  get-object)
    [ -f "$TEST_STORE/$6" ] || exit 1
    cp "$TEST_STORE/$6" "$7";;
  put-object)
    cat "$8" > "$TEST_STORE/$6";;
  delete-object)
    rm -f "$TEST_STORE/$6";;
esac
`, { mode: 0o700 });
    const runner = `#!/bin/sh
read -r delivery
while [ ! -f "$SDLC_WORKING_MATERIALS_ROOT/working-materials.json" ]; do sleep 0.05; done
echo '${JSON.stringify({ version: 1, run_id: "run", sequence: 1, kind: "entry-exited", reported_at: "2026-12-01T00:00:00.000Z", exit_code: 0, output_kind: "absent" })}'
`;
    writeFileSync(join(root, "task-runner"), runner, { mode: 0o700 });
    writeFileSync(join(root, "carriage.mjs"), awsGuestCarriageProgram(config));
    const archive = join(root, "task.archive");
    execFileSync("tar", ["-czf", archive, "--files-from", "/dev/null"]);
    const delivery = join(root, "delivery.json");
    writeFileSync(delivery, JSON.stringify({
      runId: "run", content: { archiveSha256: sha256(readFileSync(archive)) },
      runnerSha256: sha256(runner), carriage: { bucket: "bucket", runPrefix: prefix, association: {} },
    }));
    const materialsRoot = join(root, "run-sdlc-task");
    const result = spawnSync("node", [join(root, "carriage.mjs")], {
      encoding: "utf8",
      timeout: 10_000,
      env: { ...process.env, SDLC_DELIVERY: delivery, TEST_STORE: store, SDLC_WORKING_MATERIALS_ROOT: materialsRoot },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.ok(!result.stdout.includes(handle) && !result.stderr.includes(handle));
    const installed = join(materialsRoot, "working-materials.json");
    assert.equal(readFileSync(installed, "utf8"), materials);
    assert.equal(statSync(installed).mode & 0o777, 0o600);
    assert.equal(statSync(materialsRoot).mode & 0o777, 0o700);
    assert.equal(statSync(installed).uid, process.getuid!());
    assert.deepEqual(readdirSync(materialsRoot), ["working-materials.json"]);
    assert.equal(existsSync(join(store, prefix, "working-materials", `${sha256("launch-act")}.json`)), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a retried launch of the same act with fresh materials still reaches the launch command", async () => {
  const world = bucket();
  const launched: any[] = [];
  await launch({ cognitionFacet, machineSession }, world, launched);
  const retried = await launch(
    { cognitionFacet: { ...cognitionFacet, expiresAt: "2026-12-21T00:00:00Z" }, machineSession: { ...machineSession, refreshHandle: "opaque-test-handle-renewed" } },
    world,
    launched,
  );
  assert.notEqual((retried.account.outcome as any).name, "aws-object-content-conflict");
  const attempts = new Set(world.calls.flatMap((call, index) => call === "ec2:RunInstancesCommand" ? [index] : []));
  assert.ok(attempts.size >= 2);
  assert.ok(launched.every((input) => input.ClientToken === launched[0].ClientToken));
  assert.equal(materialsOf(world.objects, "launch-act").machineSession.refreshHandle, "opaque-test-handle-renewed");
});

test("retiring the run sweeps every act's working materials", async () => {
  const w = resumeWorld();
  w.objects.set(materialsKey("launch-act"), { body: new TextEncoder().encode("{}"), metadata });
  w.objects.set(materialsKey("resume-act"), { body: new TextEncoder().encode("{}"), metadata });
  const account = await w.retire("retire-act");
  assert.equal(account.outcome.kind, "witnessed");
  assert.deepEqual([...w.objects.keys()].filter((key) => key.startsWith(materialsPrefix)), []);
});

const keyedVolume = {
  mode: "persistent-keyed", deviceName: "/dev/sdf", keyInputPointer: "/machine", deleteOnRetire: false,
  volumeType: "gp3", sizeGiB: 64, iops: null, throughputMiBps: null, encrypted: true, kmsKeyId: null,
};

async function launchSettling(unmappedDescriptions: number, pollMilliseconds = 100, keyed: { exists: boolean; states: string[] } | null = null) {
  const world = bucket();
  let described = 0;
  const describedCount = () => described;
  let tags: Array<{ Key: string; Value: string }> = [];
  const volumeStates = [...(keyed?.states ?? [])];
  const keyedVolumeReading = () => ({
    VolumeId: "vol-keyed", AvailabilityZone: "test-region-1a",
    State: volumeStates.length > 1 ? volumeStates.shift() : volumeStates[0],
  });
  let attached = false;
  const ec2 = {
    async send(command: any) {
      const name = command.constructor.name;
      world.calls.push(`ec2:${name}`);
      if (name === "RunInstancesCommand") {
        tags = command.input.TagSpecifications[0].Tags;
        return { Instances: [{ InstanceId: "i-settling" }] };
      }
      if (name === "DescribeVolumesCommand")
        return { Volumes: command.input.VolumeIds || keyed?.exists ? [keyedVolumeReading()] : [] };
      if (name === "CreateVolumeCommand") return keyedVolumeReading();
      if (name === "AttachVolumeCommand") {
        attached = true;
        return {};
      }
      if (name !== "DescribeInstancesCommand") throw new Error("unexpected ec2 " + name);
      described += 1;
      return {
        Reservations: [{ Instances: [{
          InstanceId: "i-settling", ImageId: "ami-test-invalid", InstanceType: "m6i.large", SubnetId: "subnet-test-invalid",
          IamInstanceProfile: { Arn: "arn:test:invalid:instance-profile/machine" }, HibernationOptions: { Configured: true },
          State: { Name: "pending" }, Tags: tags,
          BlockDeviceMappings: [
            ...(described > unmappedDescriptions ? [{ DeviceName: "/dev/xvda", Ebs: { VolumeId: "vol-settled" } }] : []),
            ...(attached ? [{ DeviceName: keyedVolume.deviceName, Ebs: { VolumeId: "vol-keyed" } }] : []),
          ],
        }] }],
      };
    },
  };
  let clock = Date.parse("2026-12-20T00:00:00Z");
  const slept: number[] = [];
  const sleep = async (milliseconds: number) => { slept.push(milliseconds); clock += milliseconds; };
  const context = launchContext({ cognitionFacet: null, machineSession });
  context.configuration.lifecycle.providerPollMilliseconds = pollMilliseconds;
  if (keyed) {
    context.configuration.attachedVolume = keyedVolume;
    context.inputDocument = { machine: "machine-1" };
  }
  const account = await createLaunch({ ec2, iam: { send: async () => ({}) }, s3: world.s3, now: () => new Date(clock), sleep } as any)(context);
  return { ...world, account, slept, described: describedCount() };
}

test("launch witnesses the instance once its root volume is mapped rather than losing the answer", async () => {
  const { account, objects, calls } = await launchSettling(3);
  assert.deepEqual(account.outcome, { kind: "witnessed" });
  assert.equal(account.runState.instanceId, "i-settling");
  assert.equal(account.runState.rootVolumeId, "vol-settled");
  assert.ok(objects.has(`${runPrefix}/launch-ready.json`));
  assert.equal(calls.filter((call) => call === "ec2:RunInstancesCommand").length, 1);
});

test("launch loses the answer when the root volume never maps within its time bound", async () => {
  const { account, objects, slept } = await launchSettling(Number.POSITIVE_INFINITY);
  assert.equal(account.outcome.kind, "lost-answer");
  assert.ok(!objects.has(`${runPrefix}/launch-ready.json`));
  assert.equal(slept.reduce((total, milliseconds) => total + milliseconds, 0), 30_000);
});

test("a slow provider poll cadence never stretches the root volume wait past its time bound", async () => {
  const { account, slept } = await launchSettling(Number.POSITIVE_INFINITY, 45_000);
  assert.equal(account.outcome.kind, "lost-answer");
  assert.deepEqual(slept, [30_000]);
});

test("launch waits for its own volume that is still being created", async () => {
  const { account, calls } = await launchSettling(0, 100, { exists: true, states: ["creating", "creating", "available"] });
  assert.deepEqual(account.outcome, { kind: "witnessed" });
  assert.equal(account.runState.attachedVolumeId, "vol-keyed");
  assert.equal(calls.includes("ec2:CreateVolumeCommand"), false);
});

test("launch loses the answer when a volume never finishes creating", async () => {
  const { account, slept } = await launchSettling(0, 100, { exists: false, states: ["creating"] });
  assert.equal(account.outcome.kind, "lost-answer");
  assert.equal((account.outcome as any).operation, "CreateVolume");
  assert.equal(slept.reduce((total, milliseconds) => total + milliseconds, 0), 30_000);
});
