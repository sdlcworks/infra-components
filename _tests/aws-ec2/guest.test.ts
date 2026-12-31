import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "bun:test";
import type { AwsEc2Configuration } from "../../task-providers/aws-ec2/schemas";
import { loadGuest } from "./load-aws-ec2";

const { awsCloudInitProgram, awsGuestCarriageProgram } = await loadGuest();

const sha256 = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const configuration = () => ({
  attachedVolume: { mode: "none" },
  statusCarriage: { bucket: "task-evidence" },
  lifecycle: { providerPollMilliseconds: 100 },
  guest: {
    shellPath: "/bin/bash",
    nodePath: "/usr/bin/node",
    awsCliPath: "/usr/bin/aws",
    tarPath: "/usr/bin/tar",
    workspaceRoot: "/var/lib/sdlc-task",
    dataMountPath: "/var/lib/sdlc-data",
    pathDirectories: ["/usr/bin", "/bin"],
  },
}) as AwsEc2Configuration;

test("EC2 user-data installs and enables a boot-persistent service for the guest bootstrap", () => {
  const config = configuration();
  const prefix = "task-runs/relationships/config/runs/example";
  const script = awsCloudInitProgram(config, prefix, "e".repeat(64));
  const bootstrap = script.match(/cat > \/usr\/local\/lib\/sdlc-guest-bootstrap\.sh <<'([^']+)'\n([\s\S]*?)\n\1\n/)?.[2];
  assert.ok(bootstrap);
  assert.ok(bootstrap.includes("e".repeat(64)));
  for (const path of ["task/archive", "runner/task-runner", "guest/carriage.mjs", "delivery.json", "launch-ready.json"]) {
    assert.ok(bootstrap.includes(`s3://'${config.statusCarriage.bucket}'/'${prefix}'/${path} `), path);
  }
  assert.ok(script.includes("cat > /etc/systemd/system/sdlc-guest.service <<"));
  assert.match(script, /\[Unit\]\n[^]*?\nStartLimitIntervalSec=0\n/);
  assert.match(script, /\[Service\]\nType=simple\nRestart=on-failure\nRestartSec=10\nExecStart="\/bin\/bash" \/usr\/local\/lib\/sdlc-guest-bootstrap\.sh\n/);
  assert.match(script, /\[Install\]\nWantedBy=multi-user.target\n/);
  assert.match(script, /\nsystemctl daemon-reload && systemctl enable --now sdlc-guest.service\n$/);
  for (const shell of [script, bootstrap]) execFileSync("bash", ["-n"], { input: shell });
});

test("a restarted EC2 carriage keeps the delivery claim and appends to the status sequence", () => {
  const root = mkdtempSync(join(tmpdir(), "ec2-carriage-"));
  try {
    const config = configuration();
    config.guest.workspaceRoot = root;
    config.guest.awsCliPath = join(root, "aws");
    const prefix = "run";
    const statusDir = join(root, prefix, "status");
    mkdirSync(statusDir, { recursive: true });
    writeFileSync(config.guest.awsCliPath, `#!/bin/sh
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
      set -C
      cat "$8" > "$TEST_ROOT/$6"
      printf '%s\\n' "$6" >> "$TEST_ROOT/puts";;
  esac
  `, { mode: 0o700 });
    const claim = "2026-12-01T00:00:00.000Z";
    const restarted = "2026-12-01T00:01:00.000Z";
    const frame = (sequence: number, kind: string, reported_at: string, extra = {}) => JSON.stringify({
      version: 1, run_id: "run", sequence, kind, reported_at, ...extra,
    });
    const runner = `#!/bin/sh
  read -r delivery
  if [ "$TEST_ATTEMPT" = first ]; then
    echo '${frame(1, "delivery-claimed", claim)}'
    exit 1
  fi
  echo '${frame(1, "delivery-claimed", restarted)}'
  echo '${frame(2, "entry-started", restarted)}'
  echo '${frame(3, "entry-exited", restarted, { exit_code: 0, output_kind: "absent" })}'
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

    const run = (attempt: string) => spawnSync("node", [join(root, "carriage.mjs")], {
      encoding: "utf8",
      timeout: 10_000,
      env: { ...process.env, SDLC_DELIVERY: delivery, TEST_ROOT: root, TEST_ATTEMPT: attempt },
    });
    const first = run("first");
    assert.equal(first.status, 1, first.stderr);
    assert.match(first.stderr, /task-runner-failed:1/);
    const second = run("second");
    assert.equal(second.status, 0, second.stderr);
    const third = run("first");
    assert.equal(third.status, 0, third.stderr);
    const final = JSON.parse(readFileSync(join(statusDir, "00000000000000000003.json"), "utf8"));
    assert.equal(final.deliveryClaimed.at, claim);
    assert.equal(final.entryStarted.at, restarted);
    assert.equal(final.entryExited.exitEvidence.code, 0);
    assert.equal(readFileSync(join(root, "puts"), "utf8").trim().split("\n").length, 3);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
