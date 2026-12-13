// sdlc:claim node:dev-machine-custodian
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

const source = fileURLToPath(new URL("../", import.meta.url));
const revision = /^const revision = (\d+);$/m.exec(readFileSync(join(source, "scripts/build-composition.ts"), "utf8"))![1];
const programFiles = [
  "claude-pin.json",
  "flake.lock",
  "flake.nix",
  "opencode-pin.json",
  "supervisor/activity/harness.ts",
  "supervisor/activity/idleness.ts",
  "supervisor/activity/terminal.ts",
  "supervisor/channel/lane.ts",
  "supervisor/channel/s3-lane.ts",
  "supervisor/code-host/credentials.ts",
  "supervisor/code-host/helper.ts",
  "supervisor/cognition/consumption.ts",
  "supervisor/cognition/env-seeder.ts",
  "supervisor/cognition/seed.ts",
  "supervisor/commands.ts",
  "supervisor/config.ts",
  "supervisor/main.ts",
  "supervisor/package.json",
  "supervisor/pairing/mint.ts",
  "supervisor/pairing/seal.ts",
  "supervisor/protocol.ts",
  "supervisor/relay/callback.ts",
  "supervisor/seat/branch.ts",
  "supervisor/seat/keeper.ts",
  "supervisor/seat/materialize.ts",
  "supervisor/seat/register.ts",
  "supervisor/seat/state.ts",
  "supervisor/t3/orchestration.ts",
  "supervisor/t3/policy.ts",
  "supervisor/t3/service.ts",
  "supervisor/testimony.ts",
  "t3-pin.json",
];
const programDirectories = [
  "supervisor",
  "supervisor/activity",
  "supervisor/channel",
  "supervisor/code-host",
  "supervisor/cognition",
  "supervisor/pairing",
  "supervisor/relay",
  "supervisor/seat",
  "supervisor/t3",
];

function sha256(bytes: Buffer | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "t3-composition-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const checkout = join(root, "checkout");
  cpSync(source, checkout, { recursive: true });
  return { root, checkout, script: join(checkout, "scripts/build-composition.ts") };
}

function verifyTar(bytes: Buffer, manifest: string) {
  const listing = execFileSync("tar", ["--list", "--verbose", "--numeric-owner", "--full-time", "--utc", "--file=-"], {
    input: bytes,
    encoding: "utf8",
    env: { PATH: process.env.PATH, LC_ALL: "C" },
  });
  const paths = listing.trimEnd().split("\n").map(line => {
    const match = /^([d-]r[w-][x-]r-[x-]r-[x-]) 0\/0\s+\d+ 1970-01-01 00:00:00 (.+)$/.exec(line);
    assert.ok(match, line);
    const path = match[2];
    assert.equal(match[1], path.endsWith("/") ? "drwxr-xr-x" : "-rw-r--r--");
    return path.replace(/\/$/, "");
  });
  assert.deepEqual(paths, [...programFiles, ...programDirectories, manifest].sort());
}

function recomputeTree(root: string): string {
  const entries = [...programFiles, ...programDirectories].sort().map(path => {
    const absolute = join(root, path);
    const info = statSync(absolute);
    return {
      path,
      type: info.isDirectory() ? "directory" : "file",
      mode: info.isDirectory() || (info.mode & 0o111) !== 0 ? 493 : 420,
      content_sha256: info.isDirectory() ? null : sha256(readFileSync(absolute)),
      link_target: null,
    };
  });
  return sha256(JSON.stringify({ version: 1, entries }));
}

test("builds byte-identical archives with the declared program and a runner-verifiable tree digest", t => {
  const { root, checkout, script } = fixture(t);
  const pin = JSON.parse(readFileSync(join(checkout, "t3-pin.json"), "utf8")) as { version: string };
  const build = (destination: string, env: NodeJS.ProcessEnv = process.env) => {
    const stdout = execFileSync(process.execPath, ["--experimental-strip-types", script, "--out", join(root, destination)], {
      encoding: "utf8", env,
    });
    const result = JSON.parse(stdout) as {
      archive_path: string; archive_sha256: string;
      platform_archive_path: string; platform_archive_sha256: string;
    };
    const expected = join(root, destination, "t3-code-" + pin.version + "-r" + revision + ".tar");
    assert.equal(result.platform_archive_path, expected);
    assert.equal(result.archive_path, expected + ".gz");
    const gzip = readFileSync(result.archive_path);
    const tar = readFileSync(result.platform_archive_path);
    assert.equal(result.archive_sha256, sha256(gzip));
    assert.equal(result.platform_archive_sha256, sha256(tar));
    return { gzip, tar };
  };
  const first = build("first");

  const entry = join(checkout, "supervisor/main.ts");
  utimesSync(entry, new Date(1_000_000), new Date(2_000_000));
  chmodSync(entry, 0o600);
  for (const extra of [
    "supervisor/.git/config",
    "supervisor/activity/.hidden.ts",
    "supervisor/node_modules/example/index.ts",
    "supervisor/test/helper.ts",
    "supervisor/activity/extra.test.ts",
  ]) {
    const path = join(checkout, extra);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "excluded\n");
  }
  const second = build("second", { ...process.env, TZ: "Pacific/Auckland", TAR_OPTIONS: "--invalid-option" });
  assert.deepEqual(first.gzip, second.gzip);
  assert.deepEqual(first.tar, second.tar);

  assert.deepEqual([...first.gzip.subarray(4, 8)], [0, 0, 0, 0]);
  assert.equal(first.gzip[9], 255);
  const tar = gunzipSync(first.gzip);
  verifyTar(tar, "composition-manifest.json");
  verifyTar(first.tar, ".sdlc-task-meaning.json");
  const unpack = (destination: string, archive: Buffer) => {
    const directory = join(root, destination);
    mkdirSync(directory);
    execFileSync("tar", ["--extract", "--file=-", "--directory", directory], { input: archive });
    return directory;
  };
  const unpacked = unpack("unpacked", tar);
  const platform = unpack("platform", first.tar);
  const manifest = {
    name: "t3-code",
    version: pin.version + "-r" + revision,
    tree_sha256: recomputeTree(unpacked),
    entry_point: "supervisor/main.ts",
  };
  assert.deepEqual(JSON.parse(readFileSync(join(unpacked, "composition-manifest.json"), "utf8")), manifest);
  assert.equal(recomputeTree(platform), manifest.tree_sha256);
  for (const path of programFiles) {
    assert.deepEqual(readFileSync(join(unpacked, path)), readFileSync(join(checkout, path)), path);
  }
  const meaning = JSON.parse(readFileSync(join(platform, ".sdlc-task-meaning.json"), "utf8")) as {
    name: string;
    version: string;
    tree_sha256: string;
    entry_point: string;
    entry_locus: string;
    closure_identity: string;
    constraints: unknown;
    inputs: unknown[];
    output_schema: unknown;
  };
  assert.equal(meaning.name, manifest.name);
  assert.equal(meaning.version, manifest.version);
  assert.equal(meaning.tree_sha256, manifest.tree_sha256);
  assert.equal(meaning.entry_point, manifest.entry_point);
  assert.match(meaning.closure_identity, /^\/nix\/store\/[0-9a-z]{32}-ade-supervisor$/);
  assert.equal(meaning.entry_locus, meaning.closure_identity + "/bin/ade-supervisor");
  assert.deepEqual(meaning.constraints, {
    os: "linux", arch: "x86-64", cpu_cores: 2, memory_mib: 8192, disk_gib: 100,
    egress: "open", ingress: "none", confidential_inputs: true, recovery: "resumable",
  });
  assert.deepEqual(meaning.inputs, [
    { name: "PROVIDED_COGNITION_FACET", type: "string", confidential: true },
    { name: "activity_poll_seconds", type: "integer", default: "15" },
    { name: "ade_port", type: "integer", default: "6768" },
    { name: "delivery_path", type: "string", default: "/var/lib/sdlc-task/delivery.json" },
    { name: "devbox_user", type: "string", default: "devbox" },
    { name: "founding_brief", type: "string" },
    { name: "heartbeat_seconds", type: "integer", default: "30" },
    { name: "machine_key", type: "string", required: true },
    { name: "relay_port", type: "integer", default: "6769" },
    { name: "rest_horizon_seconds", type: "integer", required: true },
  ]);
  assert.deepEqual(meaning.output_schema, { type: "object", additionalProperties: false });
});

test("refuses symlinks, executable files and invalid UTF-8 in the program", t => {
  const { root, checkout, script } = fixture(t);
  const candidate = join(checkout, "supervisor/invalid.ts");
  const probes: Array<[string, () => void]> = [
    ["composition-symlink", () => symlinkSync("main.ts", candidate)],
    ["composition-executable", () => { writeFileSync(candidate, ""); chmodSync(candidate, 0o755); }],
    ["composition-non-utf8", () => writeFileSync(candidate, Buffer.from([0xff]))],
  ];
  for (const [refusal, prepare] of probes) {
    prepare();
    const result = spawnSync(process.execPath, ["--experimental-strip-types", script, "--out", root], { encoding: "utf8" });
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr.trim(), refusal + ":supervisor/invalid.ts");
    rmSync(candidate);
  }
});
