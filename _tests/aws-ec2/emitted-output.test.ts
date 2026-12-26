import { expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AwsEc2Configuration } from "../../task-providers/aws-ec2/schemas";
import { loadGuest, loadLifecycle } from "./load-aws-ec2";

const { awsGuestCarriageProgram } = await loadGuest();
const { createObserve } = await loadLifecycle();

const sha256 = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const digest = "a".repeat(64);
const runId = "run";
const runPrefix = `task-runs/relationships/config-digest/runs/${sha256(runId)}`;

const fakeAws = `#!/bin/sh
set -eu
case "$2" in
  list-objects-v2)
    printf '{"Contents":['
    separator=
    for path in "$TEST_ROOT/$6"*.json; do
      [ -f "$path" ] || continue
      printf '%s{"Key":"%s%s"}' "$separator" "$6" "$(basename "$path")"
      separator=,
    done
    printf ']}';;
  get-object)
    cp "$TEST_ROOT/$6" "$7";;
  put-object)
    mkdir -p "$(dirname "$TEST_ROOT/$6")"
    set -C
    cat "$8" > "$TEST_ROOT/$6";;
esac
`;

function carry(frames: Array<Record<string, unknown>>) {
  const root = mkdtempSync(join(tmpdir(), "ec2-emitted-"));
  const configuration = {
    attachedVolume: { mode: "none" },
    statusCarriage: { bucket: "task-evidence" },
    lifecycle: { providerPollMilliseconds: 100 },
    guest: {
      shellPath: "/bin/bash",
      nodePath: "/usr/bin/node",
      awsCliPath: join(root, "aws"),
      tarPath: "/usr/bin/tar",
      workspaceRoot: root,
      dataMountPath: "/var/lib/sdlc-data",
      pathDirectories: ["/usr/bin", "/bin"],
    },
  } as AwsEc2Configuration;
  mkdirSync(join(root, runPrefix, "status"), { recursive: true });
  writeFileSync(configuration.guest.awsCliPath, fakeAws, { mode: 0o700 });
  const lines = frames
    .map((frame, index) => JSON.stringify({ version: 1, run_id: runId, sequence: index + 1, reported_at: "2026-12-01T00:00:00.000Z", ...frame }))
    .map((line) => `echo '${line}'`)
    .join("\n");
  const runner = `#!/bin/sh\nread -r delivery\n${lines}\n`;
  writeFileSync(join(root, "task-runner"), runner, { mode: 0o700 });
  writeFileSync(join(root, "carriage.mjs"), awsGuestCarriageProgram(configuration));
  const archive = join(root, "task.archive");
  execFileSync("tar", ["-czf", archive, "--files-from", "/dev/null"]);
  const delivery = join(root, "delivery.json");
  writeFileSync(delivery, JSON.stringify({
    runId, content: { archiveSha256: sha256(readFileSync(archive)) },
    runnerSha256: sha256(runner), carriage: { bucket: "task-evidence", runPrefix, association: {} },
  }));
  const result = spawnSync("node", [join(root, "carriage.mjs")], {
    encoding: "utf8",
    timeout: 10_000,
    env: { ...process.env, SDLC_DELIVERY: delivery, TEST_ROOT: root },
  });
  const statusDir = join(root, runPrefix, "status");
  const statuses = readdirSync(statusDir).sort().map((name) => readFileSync(join(statusDir, name), "utf8"));
  rmSync(root, { recursive: true, force: true });
  return { result, statuses };
}

function observeWorld(statuses: string[]) {
  const metadata = {
    "run-digest": sha256(runId), "configuration-digest": "config-digest", "archive-sha256": digest, "tree-sha256": digest, "runner-sha256": digest,
  };
  const objects = new Map(statuses.map((body, index) => [
    `${runPrefix}/status/${String(index + 1).padStart(20, "0")}.json`,
    { body: new TextEncoder().encode(body), metadata },
  ]));
  const s3 = {
    async send(command: any) {
      const name = command.constructor.name;
      const input = command.input;
      if (name === "ListObjectsV2Command") {
        const keys = [...objects.keys()].filter((key) => key.startsWith(input.Prefix)).sort();
        return { Contents: keys.map((Key) => ({ Key })), IsTruncated: false };
      }
      if (name === "GetObjectCommand") {
        const object = objects.get(input.Key);
        if (!object) throw Object.assign(new Error("missing"), { name: "NoSuchKey" });
        return { Body: object.body, Metadata: object.metadata };
      }
      throw new Error("unexpected s3 " + name);
    },
  };
  const ec2 = {
    async send() {
      return {
        Reservations: [{ Instances: [{
          InstanceId: "i-1", ClientToken: "token", State: { Name: "running" }, HibernationOptions: { Configured: true },
          BlockDeviceMappings: [{ Ebs: { VolumeId: "vol-root" } }],
          Tags: [
            { Key: "sdlc:run-digest", Value: sha256(runId) }, { Key: "sdlc:configuration-digest", Value: "config-digest" },
            { Key: "sdlc:archive-sha256", Value: digest }, { Key: "sdlc:tree-sha256", Value: digest }, { Key: "sdlc:client-token", Value: "token" },
          ],
        }] }],
      };
    },
  };
  const carriage = {
    version: 1, bucket: "task-evidence", runPrefix, archiveSha256: digest, treeSha256: digest, runnerSha256: digest, deliverySha256: digest,
    lastEnvironmentSequence: 0, lastCommandSequence: 0,
  };
  const context = {
    actIdentity: "observe-act", runId, allocationState: null,
    runState: {
      version: 1, configurationDigest: "config-digest", clientToken: "token", instanceId: "i-1", rootVolumeId: "vol-root", attachedVolumeId: null,
      attachedVolumeOwnership: "none", carriage, launchAssociationDigest: digest, lastProviderState: "running",
      pauseWitnessedAt: null, commandSequence: 0, supervisorCommandSequence: 0,
    },
    environmentStatus: { deliveryClaimed: null, entryStarted: null, entryExited: null, commandAcknowledgements: [] },
    configuration: {
      lifecycle: {
        pauseMode: "hibernate", pausedRetentionSeconds: 3600, cancelGraceMilliseconds: 1000, providerPollMilliseconds: 100,
        supervisorLane: { mode: "none" },
      },
      attachedVolume: { mode: "none" },
    },
  } as any;
  const dependencies = { s3, ec2, iam: { send: async () => ({}) }, now: () => new Date("2026-12-01T00:00:00Z"), sleep: async () => {} } as any;
  return { context, dependencies };
}

test("an output the entry emits is surfaced by observe", async () => {
  const { result, statuses } = carry([
    { kind: "delivery-claimed" },
    { kind: "entry-started" },
    { kind: "output-emitted", output_kind: "document", output_document: { attach: "x" } },
  ]);
  expect(result.status).toBe(0);
  const latest = JSON.parse(statuses.at(-1)!);
  expect(latest.emittedOutput).toEqual({ document: { attach: "x" } });
  const world = observeWorld(statuses);
  const account = await createObserve(world.dependencies)(world.context);
  expect(account.outcome.kind).toBe("witnessed");
  expect(account.environmentStatus.emittedOutput).toEqual({ document: { attach: "x" } });
});

test("an unknown runner frame kind is still refused", () => {
  const { result } = carry([{ kind: "delivery-claimed" }, { kind: "entry-wandered" }]);
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain("task-runner-status-kind-unknown");
});
