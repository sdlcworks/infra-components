import assert from "node:assert/strict";
import { DescribeInstancesCommand } from "@aws-sdk/client-ec2";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "bun:test";
import { loadAwsCommon, loadClient, loadLaunch, loadLifecycle, loadSupervisorLane } from "./load-aws-ec2";
import { allocationWith, designation, keyedWorld, preparedImage } from "./world";

const { createObserve, createCancel, createResume, createPause, createRetire } = await loadLifecycle();
const { classifyAwsError } = await loadAwsCommon();
const { createAwsEc2Clients } = await loadClient();
const { REALIZATION_SLOT_SCAN_BOUND } = await loadSupervisorLane();

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
const digest = "a".repeat(64);
const runId = "run-1";
const runPrefix = `task-runs/relationships/config-digest/runs/${sha256(runId)}`;
const carriage = {
  version: 1, bucket: "carriage", runPrefix, archiveSha256: digest, treeSha256: digest, runnerSha256: digest, deliverySha256: digest,
  lastEnvironmentSequence: 0, lastCommandSequence: 0,
} as const;
const metadata = {
  "run-digest": sha256(runId), "configuration-digest": "config-digest", "archive-sha256": digest, "tree-sha256": digest, "runner-sha256": digest,
};
const slot = (sequence: number) => `${runPrefix}/supervisor/commands/realization/${String(sequence).padStart(20, "0")}.json`;
const canonical = (value: Record<string, unknown>) =>
  JSON.stringify(Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b))));

function world(state: "stopped" | "running", counter: number, settles = true) {
  const objects = new Map<string, { body: Uint8Array; metadata: Record<string, string> }>();
  let instanceState: string = state;
  const startedAt = Date.parse("2026-12-11T00:00:00Z");
  let clock = startedAt;
  const ec2Commands: string[] = [];
  const put = (key: string, body: string) => objects.set(key, { body: new TextEncoder().encode(body), metadata });
  const acknowledgeLatest = () => {
    const keys = [...objects.keys()].filter((key) => key.includes("/supervisor/commands/realization/")).sort();
    const acknowledgements = keys.flatMap((key) => {
      try {
        const command = JSON.parse(new TextDecoder().decode(objects.get(key)!.body));
        return [{ commandId: command.commandId, lane: "realization", kind: command.kind, acknowledgedAt: new Date(clock).toISOString(), outcome: "accepted", detail: null }];
      } catch {
        return [];
      }
    });
    put(`${runPrefix}/supervisor/testimony.json`, JSON.stringify({ version: 1, sequence: keys.length, acknowledgements }));
  };
  const s3 = {
    async send(command: any) {
      const name = command.constructor.name;
      const input = command.input;
      if (name === "ListObjectsV2Command") {
        const keys = [...objects.keys()].filter((key) => key.startsWith(input.Prefix) && (!input.StartAfter || key > input.StartAfter)).sort();
        const limit = input.MaxKeys ?? 1000;
        return { Contents: keys.slice(0, limit).map((Key) => ({ Key })), IsTruncated: keys.length > limit };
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
  const runState = {
    version: 1, configurationDigest: "config-digest", clientToken: "token", instanceId: "i-1", rootVolumeId: "vol-root", attachedVolumeId: null,
    attachedVolumeOwnership: null, carriage, launchAssociationDigest: digest, lastProviderState: state,
    pauseWitnessedAt: state === "stopped" ? "2026-12-10T00:00:00Z" : null, commandSequence: 0, supervisorCommandSequence: counter,
  };
  const ec2 = {
    async send(command: any) {
      const name = command.constructor.name;
      ec2Commands.push(name);
      if (name === "StartInstancesCommand") instanceState = settles ? "running" : "pending";
      if (name === "TerminateInstancesCommand") instanceState = settles ? "terminated" : "shutting-down";
      if (name === "StopInstancesCommand") {
        instanceState = settles ? "stopped" : "stopping";
        return { StoppingInstances: [{ InstanceId: "i-1" }] };
      }
      return {
        Reservations: [{ Instances: [{
          InstanceId: "i-1", ClientToken: "token", State: { Name: instanceState }, HibernationOptions: { Configured: true },
          BlockDeviceMappings: [{ Ebs: { VolumeId: "vol-root" } }],
          Tags: [
            { Key: "sdlc:run-digest", Value: sha256(runId) }, { Key: "sdlc:configuration-digest", Value: "config-digest" },
            { Key: "sdlc:archive-sha256", Value: digest }, { Key: "sdlc:tree-sha256", Value: digest }, { Key: "sdlc:client-token", Value: "token" },
          ],
        }] }],
      };
    },
  };
  const dependencies = {
    s3, ec2, iam: { send: async () => ({}) },
    now: () => new Date(clock),
    sleep: async (milliseconds: number) => {
      clock += milliseconds;
      acknowledgeLatest();
    },
  } as any;
  const context = (actIdentity: string) => ({
    actIdentity, runId, allocationState: null, runState,
    environmentStatus: { version: 1, lastSequence: 0, entryExited: false, commandAcknowledgements: [] },
    configuration: {
      statusCarriage: { bucket: "carriage", prefix: "task-runs", maximumObjectBytes: 1_000_000 },
      lifecycle: {
        pauseMode: "hibernate", pausedRetentionSeconds: 3600, cancelGraceMilliseconds: 1000, providerPollMilliseconds: 100,
        supervisorLane: { mode: "supervisor-lane", ackTimeoutMilliseconds: 1000 },
      },
      attachedVolume: { mode: "none" },
    },
  }) as any;
  const command = (commandId: string, kind: string) =>
    canonical({ commandId, kind, ...(kind === "resume" ? {} : { graceMilliseconds: 1000 }), version: 1 });
  return {
    objects, put, slot, context, dependencies, command, ec2Commands,
    setInstanceState: (next: string) => { instanceState = next; },
    elapsed: () => clock - startedAt,
    keysUnder: (prefix: string) => [...objects.keys()].filter((key) => key.startsWith(`${runPrefix}/${prefix}`)),
  };
}

const ackedSequence = (account: any) => account.runState?.supervisorCommandSequence;

test("resume advances past a consumed pause the platform counter never recorded", async () => {
  const w = world("stopped", 14);
  w.put(slot(15), w.command("lost-pause", "pause"));
  const account = await createResume(w.dependencies)(w.context("resume-act"));
  assert.equal(account.outcome.kind, "witnessed");
  assert.equal(ackedSequence(account), 16);
  const written = JSON.parse(new TextDecoder().decode(w.objects.get(slot(16))!.body));
  assert.equal(written.kind, "resume");
  assert.equal(written.commandId, sha256("resume\0resume-act"));
  assert.ok(account.environmentStatus.commandAcknowledgements.some((ack: any) => ack.commandId === written.commandId));
});

test("resume adopts a same-kind command a lost act already wrote", async () => {
  const w = world("stopped", 14);
  w.put(slot(15), w.command("earlier-resume", "resume"));
  const account = await createResume(w.dependencies)(w.context("resume-act"));
  assert.equal(account.outcome.kind, "witnessed");
  assert.equal(ackedSequence(account), 15);
  assert.equal(w.objects.has(slot(16)), false);
});

test("a retried act finds its own command wherever it landed", async () => {
  const w = world("running", 14);
  w.put(slot(15), w.command("lost-resume", "resume"));
  w.put(slot(16), w.command(sha256("pause\0pause-act"), "pause"));
  w.put(slot(17), w.command("later-resume", "resume"));
  const account = await createPause(w.dependencies)(w.context("pause-act"));
  assert.equal(account.outcome.kind, "witnessed");
  assert.equal(ackedSequence(account), 16);
  assert.equal(w.objects.has(slot(18)), false);
});

test("a gap or a corrupt occupant is stepped over, never adopted", async () => {
  const w = world("stopped", 14);
  w.put(slot(17), "{not json");
  const account = await createResume(w.dependencies)(w.context("resume-act"));
  assert.equal(account.outcome.kind, "witnessed");
  assert.equal(ackedSequence(account), 18);
});

test("an unbounded run of unrecorded slots is refused by name", async () => {
  const w = world("stopped", 0);
  for (let sequence = 1; sequence <= REALIZATION_SLOT_SCAN_BOUND + 1; sequence += 1) w.put(slot(sequence), w.command(`c${sequence}`, "pause"));
  const account = await createResume(w.dependencies)(w.context("resume-act"));
  assert.equal(account.outcome.kind, "refusal");
  assert.equal(account.outcome.name, "ec2-supervisor-command-slots-unbounded");
});

test("an accurate counter writes the next slot", async () => {
  const w = world("stopped", 15);
  w.put(slot(15), w.command("consumed-pause", "pause"));
  const account = await createResume(w.dependencies)(w.context("resume-act"));
  assert.equal(ackedSequence(account), 16);
});

for (const state of ["stopping", "shutting-down"]) {
  test(`observe answers pending while the instance is ${state}`, async () => {
    const w = world("running", 14);
    w.setInstanceState(state);
    const account: any = await createObserve(w.dependencies)(w.context("observe-act"));
    assert.deepEqual(account.outcome, { kind: "witnessed" });
    assert.equal(account.providerTestimony.standing, "pending");
    assert.equal(account.runState.lastProviderState, state);
  });
}

test("a pause that outlasts its wait answers pending and the next act finishes it", async () => {
  const w = world("running", 14, false);
  const first: any = await createPause(w.dependencies)(w.context("pause-act"));
  assert.deepEqual(first.outcome, { kind: "witnessed" });
  assert.equal(first.providerTestimony.standing, "pending");
  assert.equal(first.runState.lastProviderState, "stopping");
  assert.equal(first.runState.pauseWitnessedAt, null);
  assert.equal(ackedSequence(first), 15);
  assert.ok(w.elapsed() <= 31_000);
  const announced = w.keysUnder("supervisor/commands/");
  w.setInstanceState("stopped");
  const second: any = await createPause(w.dependencies)({ ...w.context("pause-act-2"), runState: first.runState });
  assert.deepEqual(second.outcome, { kind: "witnessed" });
  assert.equal(second.providerTestimony.standing, "paused");
  assert.deepEqual(w.keysUnder("supervisor/commands/"), announced);
});

test("a resume that outlasts its wait answers pending and the next act finishes it", async () => {
  const w = world("stopped", 14, false);
  const context = w.context("resume-act");
  const first: any = await createResume(w.dependencies)(context);
  assert.deepEqual(first.outcome, { kind: "witnessed" });
  assert.equal(first.providerTestimony.standing, "pending");
  assert.equal(first.runState.lastProviderState, "pending");
  assert.equal(first.runState.pauseWitnessedAt, context.runState.pauseWitnessedAt);
  assert.ok(w.elapsed() <= 31_000);
  w.setInstanceState("running");
  const second: any = await createResume(w.dependencies)({ ...w.context("resume-act-2"), runState: first.runState });
  assert.deepEqual(second.outcome, { kind: "witnessed" });
  assert.equal(second.providerTestimony.standing, "live");
  assert.equal(second.runState.pauseWitnessedAt, null);
  assert.equal(w.ec2Commands.filter((name) => name === "StartInstancesCommand").length, 1);
});

test("a cancel that outlasts its wait is finished without a second cancel command", async () => {
  const w = world("running", 14, false);
  const first: any = await createCancel(w.dependencies)(w.context("cancel-act"));
  assert.deepEqual(first.outcome, { kind: "witnessed" });
  assert.equal(first.providerTestimony.standing, "pending");
  assert.equal(first.runState.lastProviderState, "shutting-down");
  assert.equal(first.runState.commandSequence, 1);
  assert.equal(first.runState.carriage.lastCommandSequence, 1);
  const repeated: any = await createCancel(w.dependencies)({ ...w.context("cancel-act-2"), runState: first.runState });
  assert.equal(repeated.providerTestimony.standing, "pending");
  w.setInstanceState("terminated");
  const last: any = await createCancel(w.dependencies)({ ...w.context("cancel-act-3"), runState: repeated.runState });
  assert.deepEqual(last.outcome, { kind: "witnessed" });
  assert.equal(last.providerTestimony.standing, "terminal");
  assert.equal(w.keysUnder("commands/").length, 1);
});

test("a retire that outlasts its wait removes nothing yet", async () => {
  const w = world("running", 14, false);
  w.setInstanceState("shutting-down");
  const materials = `${runPrefix}/working-materials/launch-act.json`;
  w.put(materials, "{}");
  const context = w.context("retire-act");
  context.configuration.attachedVolume = { mode: "create-per-run", deleteOnRetire: true };
  context.runState = { ...context.runState, attachedVolumeId: "vol-run", attachedVolumeOwnership: "run" };
  const account: any = await createRetire(w.dependencies)(context);
  assert.deepEqual(account.outcome, { kind: "witnessed" });
  assert.equal(account.providerTestimony.standing, "pending");
  assert.equal(account.runState.lastProviderState, "shutting-down");
  assert.ok(w.objects.has(materials));
  assert.equal(w.ec2Commands.includes("DeleteVolumeCommand"), false);
});

test("an unanswered request ends at the configured request timeout", async () => {
  const server = createServer(() => {});
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const { ec2 } = createAwsEc2Clients(
      {
        region: "test-region-1",
        client: {
          endpoint: { mode: "custom", url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/` },
          s3AddressingStyle: "path", connectionTimeoutMilliseconds: 1000, requestTimeoutMilliseconds: 200, maximumAttempts: 1,
        },
      } as any,
      { kind: "static", accessKeyId: "AKIDTESTINVALID", secretAccessKey: "secret-test-invalid", sessionToken: null },
    );
    const startedAt = Date.now();
    const error = await ec2.send(new DescribeInstancesCommand({})).then(() => null, (reason: unknown) => reason);
    assert.ok(Date.now() - startedAt < 2000);
    assert.equal(classifyAwsError("DescribeInstances", "read", error).kind, "lost-answer");
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test("a machine born from the designated image is in scope", async () => {
  const w = keyedWorld();
  w.images.set("ami-prepared", preparedImage("ami-prepared"));
  const context = w.context(allocationWith(null, false), "launch-act", "run-1", "machine-1", {
    imageDesignation: designation("ami-prepared"),
    configuration: { attachedVolume: { mode: "none" }, machineClasses: { standard: { instanceType: null, ebsOptimized: null, cpuCredits: null, tenancy: null, capacityReservationPreference: null, rootVolume: null } } },
  });
  const { createLaunch } = await loadLaunch();
  const launched = await createLaunch(w.dependencies)(context);
  assert.notEqual([...w.instances.values()][0].ImageId, context.allocationState.image.id);
  const observed = await createObserve(w.dependencies)({ ...context, imageDesignation: null, runState: launched.runState });
  assert.deepEqual(observed.outcome, { kind: "witnessed" });
  assert.equal((observed.providerTestimony as any).standing, "live");
});
