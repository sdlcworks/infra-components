// sdlc:claim node:infra
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { registerHooks } from "node:module";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const packageRoot = pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), "..", ".js", "package.json")).href;
registerHooks({
  resolve(specifier, context, next) {
    if (/^\.\.?\//.test(specifier) && !/\.[cm]?[jt]s$/.test(specifier)) return next(specifier + ".ts", context);
    try {
      return next(specifier, context);
    } catch (error) {
      if (/^[@a-z]/.test(specifier) && !specifier.startsWith("node:")) return next(specifier, { ...context, parentURL: packageRoot });
      throw error;
    }
  },
});

const { createResume, createPause } = await import("./aws-ec2/lifecycle.ts");
const { REALIZATION_SLOT_SCAN_BOUND } = await import("./aws-ec2/supervisor-lane.ts");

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

function world(state: "stopped" | "running", counter: number) {
  const objects = new Map<string, { body: Uint8Array; metadata: Record<string, string> }>();
  let instanceState: string = state;
  let clock = Date.parse("2026-12-11T00:00:00Z");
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
      if (name === "StartInstancesCommand") instanceState = "running";
      if (name === "StopInstancesCommand") {
        instanceState = "stopped";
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
      lifecycle: {
        pauseMode: "hibernate", pausedRetentionSeconds: 3600, cancelGraceMilliseconds: 1000, providerPollMilliseconds: 100,
        supervisorLane: { mode: "supervisor-lane", ackTimeoutMilliseconds: 1000 },
      },
      attachedVolume: { mode: "none" },
    },
  }) as any;
  const command = (commandId: string, kind: string) =>
    canonical({ commandId, kind, ...(kind === "resume" ? {} : { graceMilliseconds: 1000 }), version: 1 });
  return { objects, put, slot, context, dependencies, command };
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
