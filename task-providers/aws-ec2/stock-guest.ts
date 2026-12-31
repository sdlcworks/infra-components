import { guestServiceProgram, mountDataProgram, shellQuoted } from "./guest";
import type { AwsEc2Configuration } from "./schemas";

export const TESTIMONY_INTERVAL_SECONDS = 30;
export const GUEST_POLL_MILLISECONDS = 1000;
const GUEST_REQUEST_TIMEOUT_MILLISECONDS = 2000;
const PRESIGN_SECONDS = 900;
const LAUNCH_READY_HORIZON_SECONDS = 3600;

export function awsStockGuestProgram(configuration: AwsEc2Configuration): Uint8Array {
  const { guest, statusCarriage, region } = configuration;
  const program = `import { execFile, execFileSync, spawn } from "node:child_process";
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { join } from "node:path";
import { promisify } from "node:util";

const workspace = ${JSON.stringify(guest.workspaceRoot)};
const aws = ${JSON.stringify(guest.awsCliPath)};
const tar = ${JSON.stringify(guest.tarPath)};
const shell = ${JSON.stringify(guest.shellPath)};
const region = ${JSON.stringify(region)};
const bucket = ${JSON.stringify(statusCarriage.bucket)};
const mountData = ${JSON.stringify(mountDataProgram(configuration))};
const metadataOrigin = process.env.SDLC_INSTANCE_METADATA_ORIGIN ?? "http://169.254.169.254";
const shapeDigest = process.env.SDLC_STOCK_SHAPE_DIGEST;
const memberPrefix = process.env.SDLC_STOCK_MEMBER_PREFIX;
const flakeSelector = process.env.SDLC_STOCK_FLAKE_SELECTOR;
const bootId = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
const preparedFile = join(workspace, "prepared.json");
const run = promisify(execFile);
const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
const readDocument = (file) => JSON.parse(readFileSync(file, "utf8"));
const inherited = { stdio: ["ignore", "ignore", "inherit"] };

function writeDocument(file, document) {
  writeFileSync(file + ".next", JSON.stringify(document), { mode: 0o600 });
  renameSync(file + ".next", file);
}

async function testify(standing, fault) {
  const file = join(workspace, "testimony.json");
  writeDocument(file, { version: 1, at: new Date().toISOString(), bootId, standing, fault });
  await run(aws, ["s3api", "put-object", "--region", region, "--bucket", bucket, "--key", memberPrefix + "/testimony.json", "--body", file]);
}

function readThrough(path, buffer) {
  const stat = lstatSync(path);
  if (stat.isDirectory()) {
    for (const name of readdirSync(path)) readThrough(join(path, name), buffer);
    return;
  }
  if (!stat.isFile()) return;
  const file = openSync(path, "r");
  try {
    while (readSync(file, buffer) > 0);
  } finally {
    closeSync(file);
  }
}

function prepareProgram() {
  const content = join(workspace, "prewarm");
  rmSync(content, { recursive: true, force: true });
  mkdirSync(content, { mode: 0o700, recursive: true });
  execFileSync(tar, ["-xzf", join(workspace, "task.archive"), "-C", content, "--no-same-owner"], inherited);
  const system = execFileSync("uname", ["-m"], { encoding: "utf8" }).trim() + "-linux";
  const resolved = JSON.parse(execFileSync("nix", [
    "eval", "--json", "--extra-experimental-features", "nix-command flakes", "--no-update-lock-file", "--no-write-lock-file",
    "--apply", "program: { inherit program; dependencies = builtins.attrNames (builtins.getContext program); }",
    content + "#apps." + system + "." + flakeSelector + ".program",
  ], { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }));
  if (resolved.dependencies.length > 0) execFileSync("nix-store", ["--realise", ...resolved.dependencies], inherited);
  execFileSync("nix-store", ["--realise", "--add-root", "/nix/var/nix/gcroots/sdlc-stock-entry", resolved.program], inherited);
  const closure = execFileSync("nix-store", ["--query", "--requisites", resolved.program], { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], maxBuffer: 64 * 1024 * 1024 });
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  for (const path of closure.split("\\n").filter(Boolean)) readThrough(path, buffer);
}

async function prepare() {
  if (existsSync(preparedFile) && readDocument(preparedFile).shapeDigest === shapeDigest) return;
  try {
    prepareProgram();
  } catch (error) {
    process.stderr.write(String(error) + "\\n");
    await testify("faulted", "prewarm-failed");
    process.exit(1);
  }
  writeDocument(preparedFile, { shapeDigest, bootId });
}

const request = (method, address, headers = {}) => new Promise((resolve, reject) => {
  const url = new URL(address);
  const sent = (url.protocol === "https:" ? https : http).request(url, { method, headers, agent: false, timeout: ${GUEST_REQUEST_TIMEOUT_MILLISECONDS} }, (response) => {
    let body = "";
    response.setEncoding("utf8");
    response.on("data", (chunk) => { body += chunk; });
    response.on("error", reject);
    response.on("end", () => resolve({ status: response.statusCode, body }));
  });
  sent.on("timeout", () => sent.destroy(new Error("request-timeout")));
  sent.on("error", reject);
  sent.end();
});

function polled(key) {
  let address = null;
  return async () => {
    try {
      if (address === null)
        address = (await run(aws, ["s3", "presign", "s3://" + bucket + "/" + key, "--region", region, "--expires-in", "${PRESIGN_SECONDS}"])).stdout.trim();
      const { status, body } = await request("GET", address);
      if (status === 200) return JSON.parse(body);
      if (status !== 404) address = null;
    } catch (error) {
      process.stderr.write(String(error) + "\\n");
    }
    return null;
  };
}

async function awaitClaim() {
  const poll = polled(memberPrefix + "/claim.json");
  let holder = await poll();
  if (holder !== null) return holder;
  const testifyPrepared = () => testify("prepared", null).catch((error) => process.stderr.write(String(error) + "\\n"));
  testifyPrepared();
  const testimony = setInterval(testifyPrepared, ${TESTIMONY_INTERVAL_SECONDS * 1000});
  while (holder === null) {
    await sleep(${GUEST_POLL_MILLISECONDS});
    holder = await poll();
  }
  clearInterval(testimony);
  return holder;
}

async function awaitLaunchReady(runPrefix) {
  const poll = polled(runPrefix + "/launch-ready.json");
  const horizon = Date.now() + ${LAUNCH_READY_HORIZON_SECONDS * 1000};
  for (;;) {
    const ready = await poll();
    if (ready !== null || Date.now() >= horizon) return ready;
    await sleep(${GUEST_POLL_MILLISECONDS});
  }
}

async function ownInstanceId() {
  const token = await request("PUT", metadataOrigin + "/latest/api/token", { "X-aws-ec2-metadata-token-ttl-seconds": "60" });
  const identity = await request("GET", metadataOrigin + "/latest/meta-data/instance-id", { "X-aws-ec2-metadata-token": token.body });
  if (token.status !== 200 || identity.status !== 200) throw new Error("instance-identity-unavailable");
  return identity.body.trim();
}

async function attestTaken() {
  const file = join(workspace, "taken.json");
  writeDocument(file, { version: 1, at: new Date().toISOString(), bootId, preparedBootId: readDocument(preparedFile).bootId });
  try {
    await run(aws, ["s3api", "put-object", "--region", region, "--bucket", bucket, "--key", memberPrefix + "/taken.json", "--body", file, "--if-none-match", "*"]);
  } catch (error) {
    process.stderr.write(String(error) + "\\n");
  }
}

function powerOff() {
  execFileSync("systemctl", ["poweroff"], inherited);
  process.exit(0);
}

async function take(runPrefix) {
  if (typeof runPrefix !== "string" || runPrefix.includes("..") || !/^[A-Za-z0-9][A-Za-z0-9/_.-]*$/.test(runPrefix))
    throw new Error("claim-run-prefix-invalid");
  const fetched = (key, name) => run(aws, ["s3", "cp", "--region", region, "s3://" + bucket + "/" + runPrefix + "/" + key, join(workspace, name)]);
  const [ready] = await Promise.all([
    awaitLaunchReady(runPrefix),
    attestTaken(),
    fetched("delivery.json", "delivery.json"),
    fetched("guest/carriage.mjs", "carriage.mjs"),
  ]);
  if (ready === null || ready.instanceId !== await ownInstanceId()) powerOff();
  writeDocument(join(workspace, "launch-ready.json"), ready);
  if (mountData !== "") execFileSync(shell, ["-c", "set -euo pipefail" + mountData], inherited);
  const carriage = spawn(process.execPath, [join(workspace, "carriage.mjs")], {
    env: { ...process.env, SDLC_DELIVERY: join(workspace, "delivery.json") },
    stdio: "inherit",
  });
  process.exit(await new Promise((resolve, reject) => {
    carriage.once("error", reject);
    carriage.once("exit", (code) => resolve(code ?? 1));
  }));
}

await prepare();
const holder = await awaitClaim();
if (holder.kind !== "run") process.exit(0);
await take(holder.runPrefix);
`;
  return new TextEncoder().encode(program);
}

export function awsStockCloudInitProgram(
  configuration: AwsEc2Configuration,
  stock: {
    shapePrefix: string;
    memberPrefix: string;
    shapeDigest: string;
    archiveSha256: string;
    runnerSha256: string;
    guestSha256: string;
    flakeSelector: string;
  },
): string {
  const { guest, statusCarriage } = configuration;
  const q = shellQuoted;
  const workspace = q(guest.workspaceRoot);
  const shape = `s3://${q(statusCarriage.bucket)}/${q(stock.shapePrefix)}`;
  return guestServiceProgram(configuration, `holds() { ${q(guest.nodePath)} -e 'const fs=require("fs"),crypto=require("crypto"),p=process.argv[1];if(!fs.existsSync(p)||crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex")!==process.argv[2])process.exit(1)' "$1" "$2"; }
obtain() {
  if ! holds "$2" "$3"; then
    ${q(guest.awsCliPath)} s3 cp "$1" "$2.next"
    mv "$2.next" "$2"
    holds "$2" "$3"
  fi
}
obtain ${shape}/task/archive ${workspace}/task.archive ${q(stock.archiveSha256)}
obtain ${shape}/runner/task-runner ${workspace}/task-runner ${q(stock.runnerSha256)}
obtain ${shape}/guest/stock.mjs ${workspace}/stock.mjs ${q(stock.guestSha256)}
${q(guest.tarPath)} -tzf ${workspace}/task.archive | while IFS= read -r member; do case "$member" in /*|../*|*/../*|*/..) exit 1;; esac; done
chmod 0700 ${workspace}/task-runner
export SDLC_STOCK_SHAPE_DIGEST=${q(stock.shapeDigest)}
export SDLC_STOCK_MEMBER_PREFIX=${q(stock.memberPrefix)}
export SDLC_STOCK_FLAKE_SELECTOR=${q(stock.flakeSelector)}
exec ${q(guest.nodePath)} ${workspace}/stock.mjs`);
}
