import type { AwsEc2Configuration } from "./schemas";

const encoder = new TextEncoder();

export function awsGuestCarriageProgram(configuration: AwsEc2Configuration): Uint8Array {
  const program = `import { createHash } from "node:crypto";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const delivery = JSON.parse(readFileSync(process.env.SDLC_DELIVERY, "utf8"));
const workspace = ${JSON.stringify(configuration.guest.workspaceRoot)};
const aws = ${JSON.stringify(configuration.guest.awsCliPath)};
const tar = ${JSON.stringify(configuration.guest.tarPath)};
const archive = join(workspace, "task.archive");
const runner = join(workspace, "task-runner");
const contentRoot = join(workspace, "content");
const hash = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");
if (hash(archive) !== delivery.content.archiveSha256) throw new Error("task-archive-digest-mismatch");
if (hash(runner) !== delivery.runnerSha256) throw new Error("task-runner-digest-mismatch");
const members = execFileSync(tar, ["-tzf", archive], { encoding: "utf8" });
if (members.split("\\n").some((member) => member.startsWith("/") || member.split("/").includes("..")))
  throw new Error("task-archive-path-refused");
const architecture = execFileSync("uname", ["-m"], { encoding: "utf8" }).trim();
if (architecture !== "x86_64" && architecture !== "aarch64") throw new Error("task-runner-system-unsupported");

const association = delivery.carriage.association;
const metadata = Object.entries({
  "run-digest": association.runDigest,
  "configuration-digest": association.configurationDigest,
  "archive-sha256": association.archiveSha256,
  "tree-sha256": association.treeSha256,
  "runner-sha256": association.runnerSha256,
}).map(([key, value]) => key + "=" + value).join(",");
const objectKey = (suffix) => delivery.carriage.runPrefix + "/" + suffix;
const numberedKey = (sequence) => String(sequence).padStart(20, "0") + ".json";
const commandFile = join(workspace, "command.json");
const statusFile = join(workspace, "status.json");
let report = { deliveryClaimed: null, entryStarted: null, entryExited: null, commandAcknowledgements: [] };
const listing = execFileSync(aws, [
  "s3api", "list-objects-v2", "--bucket", delivery.carriage.bucket, "--prefix", objectKey("status/"), "--output", "json",
], { encoding: "utf8" });
const { Contents = [] } = listing.trim() ? JSON.parse(listing) : {};
const statusKeys = Contents.map(({ Key }) => Key).sort();
if (statusKeys.some((key, index) => key !== objectKey("status/" + numberedKey(index + 1))))
  throw new Error("task-status-sequence-conflict");
let statusSequence = statusKeys.length;
if (statusSequence > 0) {
  execFileSync(aws, ["s3api", "get-object", "--bucket", delivery.carriage.bucket, "--key", statusKeys.at(-1), statusFile],
    { stdio: ["ignore", "ignore", "inherit"] });
  report = JSON.parse(readFileSync(statusFile, "utf8"));
  if (report.entryExited) process.exit(0);
}

const materialsRoot = process.env.SDLC_WORKING_MATERIALS_ROOT ?? "/run/sdlc-task";
function takeMaterials() {
  try {
    const found = execFileSync(aws, [
      "s3api", "list-objects-v2", "--bucket", delivery.carriage.bucket, "--prefix", objectKey("working-materials/"), "--output", "json",
    ], { encoding: "utf8" });
    const { Contents: materials = [] } = found.trim() ? JSON.parse(found) : {};
    if (materials.length !== 1) return;
    mkdirSync(materialsRoot, { mode: 0o700, recursive: true });
    chmodSync(materialsRoot, 0o700);
    const staging = join(materialsRoot, ".working-materials." + process.pid);
    const fetched = spawnSync(aws, ["s3api", "get-object", "--bucket", delivery.carriage.bucket, "--key", materials[0].Key, staging], { stdio: "ignore" });
    if (fetched.error || fetched.status !== 0) return;
    chmodSync(staging, 0o600);
    renameSync(staging, join(materialsRoot, "working-materials.json"));
    spawnSync(aws, ["s3api", "delete-object", "--bucket", delivery.carriage.bucket, "--key", materials[0].Key], { stdio: "ignore" });
  } catch {
    process.stderr.write("working-materials-deferred\\n");
  }
}
takeMaterials();

mkdirSync(contentRoot, { mode: 0o700, recursive: true });
execFileSync(tar, ["-xzf", archive, "-C", contentRoot, "--no-same-owner"]);
const commands = new Map();
const acknowledged = new Set(report.commandAcknowledgements.map((ack) => ack.commandId));
let runnerSequence = 0;
let commandSequence = 0;
let commandFailure;
const child = spawn(runner, ["run"], { stdio: ["pipe", "pipe", "inherit"] });
const closed = new Promise((resolve) => child.once("close", resolve));
child.once("error", (error) => child.stdout.destroy(error));
child.stdin.on("error", (error) => {
  if (error.code !== "EPIPE") {
    commandFailure = error;
    child.kill();
  }
});
const send = (frame) => child.stdin.write(JSON.stringify(frame) + "\\n");
send({
  version: 1,
  run_id: delivery.runId,
  content_root: contentRoot,
  tree_sha256: delivery.content.treeSha256,
  flake_selector: delivery.content.entry,
  system: architecture + "-linux",
  input_document: delivery.inputDocument,
  maximum_output_bytes: delivery.maximumOutputBytes,
});
const poll = setInterval(() => {
  if (child.exitCode !== null || child.signalCode !== null) return;
  takeMaterials();
  try {
    const next = commandSequence + 1;
    const result = spawnSync(aws, ["s3api", "get-object", "--bucket", delivery.carriage.bucket, "--key", objectKey("commands/" + numberedKey(next)), commandFile], { stdio: "ignore" });
    if (result.error) throw result.error;
    if (result.status !== 0) return;
    const command = JSON.parse(readFileSync(commandFile, "utf8"));
    if (command.version !== 1 || typeof command.commandId !== "string" || !["pause", "resume", "cancel"].includes(command.command))
      throw new Error("task-runner-command-malformed");
    commands.set(next, command);
    commandSequence = next;
    send({
      version: 1,
      run_id: delivery.runId,
      sequence: next,
      kind: command.command,
      ...(command.command === "cancel" ? { grace_milliseconds: command.graceMilliseconds } : {}),
    });
  } catch (error) {
    commandFailure = error;
    child.kill();
  }
}, ${configuration.lifecycle.providerPollMilliseconds});
child.once("exit", () => clearInterval(poll));

function record(frame) {
  const at = frame.reported_at;
  if (frame.version !== 1 || frame.run_id !== delivery.runId || frame.sequence !== runnerSequence + 1 || !Number.isFinite(Date.parse(at)))
    throw new Error("task-runner-status-identity-mismatch");
  runnerSequence = frame.sequence;
  switch (frame.kind) {
    case "delivery-claimed":
      if (report.deliveryClaimed) return false;
      report.deliveryClaimed = { at };
      break;
    case "entry-started":
      if (report.entryStarted) return false;
      report.entryStarted = { at };
      break;
    case "output-emitted":
      report.emittedOutput = { document: frame.output_document ?? null };
      break;
    case "entry-exited":
      report.entryExited = {
        at,
        exitEvidence: typeof frame.exit_code === "number"
          ? { kind: "code", code: frame.exit_code }
          : { kind: "signal", signal: frame.exit_signal },
        output: frame.output_kind === "document"
          ? { kind: "document", document: frame.output_document }
          : frame.output_kind === "absent"
            ? { kind: "absent" }
            : { kind: frame.output_kind, detail: frame.detail },
      };
      break;
    case "command-acknowledged": {
      const command = commands.get(frame.command_sequence);
      if (!command) throw new Error("task-runner-command-acknowledgement-unknown");
      if (acknowledged.has(command.commandId)) return false;
      acknowledged.add(command.commandId);
      report.commandAcknowledgements.push({
        commandId: command.commandId,
        command: command.command,
        acknowledgedAt: at,
        outcome: "accepted",
        detail: frame.detail ?? null,
      });
      break;
    }
    default:
      throw new Error("task-runner-status-kind-unknown");
  }
  return true;
}

try {
  for await (const line of createInterface({ input: child.stdout, crlfDelay: Infinity })) {
    if (!record(JSON.parse(line))) continue;
    writeFileSync(statusFile, JSON.stringify(report), { mode: 0o600 });
    execFileSync(aws, ["s3api", "put-object", "--bucket", delivery.carriage.bucket, "--key", objectKey("status/" + numberedKey(statusSequence + 1)), "--body", statusFile, "--if-none-match", "*", "--metadata", metadata], { stdio: ["ignore", "ignore", "inherit"] });
    statusSequence += 1;
  }
  const code = await closed;
  if (commandFailure) throw commandFailure;
  if (code !== 0) throw new Error("task-runner-failed:" + code);
} finally {
  clearInterval(poll);
  if (child.exitCode === null && child.signalCode === null) child.kill();
}
`;
  return encoder.encode(program);
}

export function awsPoolCloudInitProgram(
  configuration: AwsEc2Configuration,
  pool: {
    contentPrefix: string;
    slotPrefix: string;
    archiveSha256: string;
    runnerSha256: string;
    flakeSelector: string;
    prewarm: boolean;
    assignmentPollSeconds: number;
  },
): string {
  const guest = configuration.guest;
  const q = (value: string) => `'${value.split("'").join(`'"'"'`)}'`;
  const workspace = q(guest.workspaceRoot);
  const bucket = q(configuration.statusCarriage.bucket);
  const content = q(pool.contentPrefix);
  const slot = q(pool.slotPrefix);
  const verify = `${q(guest.nodePath)} -e 'const fs=require("fs"),crypto=require("crypto");if(crypto.createHash("sha256").update(fs.readFileSync(process.argv[1])).digest("hex")!==process.argv[2])process.exit(1)'`;
  // Prints whether launch-ready names this machine.
  const ownership = `${q(guest.nodePath)} -e 'const h=require("http"),ask=(method,path,headers)=>new Promise((ok,no)=>{const r=h.request({host:"169.254.169.254",method,path,headers,timeout:5000},s=>{let b="";s.on("data",c=>b+=c);s.on("end",()=>s.statusCode===200?ok(b):no(Error("imds")))});r.on("error",no);r.on("timeout",()=>r.destroy(Error("imds")));r.end()});ask("PUT","/latest/api/token",{"X-aws-ec2-metadata-token-ttl-seconds":"60"}).then(t=>ask("GET","/latest/meta-data/instance-id",{"X-aws-ec2-metadata-token":t})).then(id=>process.stdout.write(id===JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).instanceId?"own":"other")).catch(()=>process.exit(1))' ${workspace}/launch-ready.json`;
  const memberGuard = `${q(guest.tarPath)} -tzf ${workspace}/task.archive | while IFS= read -r member; do case "$member" in /*|../*|*/../*|*/..) exit 1;; esac; done`;
  const prewarm = pool.prewarm
    ? `
install -d -m 0700 ${workspace}/prewarm
${q(guest.tarPath)} -xzf ${workspace}/task.archive -C ${workspace}/prewarm --no-same-owner
if command -v nix >/dev/null 2>&1 && nix --extra-experimental-features 'nix-command flakes' build --no-link "path:"${workspace}"/prewarm#"${q(pool.flakeSelector)}; then
  prewarmed=true
fi`
    : "";
  const mountData = configuration.attachedVolume.mode === "persistent-keyed" ? `
volume_id=$(${q(guest.nodePath)} -e 'const id=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).attachedVolumeId;if(!/^vol-[0-9a-f]+$/.test(id))process.exit(1);process.stdout.write(id.replace("-",""))' ${workspace}/launch-ready.json)
device="/dev/disk/by-id/nvme-Amazon_Elastic_Block_Store_$volume_id"
while [ ! -b "$device" ]; do sleep 1; done
if blkid -p "$device" >/dev/null; then
  :
else
  result=$?
  [ "$result" -eq 2 ] || exit "$result"
  mkfs.ext4 -L sdlc-data "$device"
fi
install -d ${q(guest.dataMountPath)}
findmnt --mountpoint ${q(guest.dataMountPath)} --source "$device" >/dev/null ||
mount "$device" ${q(guest.dataMountPath)}` : "";
  return `#!${guest.shellPath}
set -euo pipefail
install -d /usr/local/lib
cat > /usr/local/lib/sdlc-guest-bootstrap.sh <<'SDLC_GUEST_BOOTSTRAP'
set -euo pipefail
export PATH=${q(guest.pathDirectories.join(":"))}
install -d -m 0700 ${workspace}
${guest.awsCliPath} s3 cp s3://${bucket}/${content}/task/archive ${workspace}/task.archive
${guest.awsCliPath} s3 cp s3://${bucket}/${content}/runner/task-runner ${workspace}/task-runner
${verify} ${workspace}/task.archive ${q(pool.archiveSha256)}
${verify} ${workspace}/task-runner ${q(pool.runnerSha256)}
${memberGuard}
prewarmed=false${prewarm}
(
  while true; do
    printf '{"at":"%s","prewarmed":%s}' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$prewarmed" > ${workspace}/ready.json
    ${guest.awsCliPath} s3 cp ${workspace}/ready.json s3://${bucket}/${slot}/ready.json >/dev/null 2>&1 || true
    sleep 30
  done
) &
sdlc_pool_heartbeat=$!
while ! ${guest.awsCliPath} s3 cp s3://${bucket}/${slot}/assignment.json ${workspace}/assignment.json >/dev/null 2>&1; do sleep ${String(pool.assignmentPollSeconds)}; done
kill "$sdlc_pool_heartbeat" 2>/dev/null || true
prefix=$(${q(guest.nodePath)} -e 'const value=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).runPrefix;if(typeof value!=="string"||value.includes("..")||!/^[A-Za-z0-9][A-Za-z0-9/_.-]*$/.test(value))process.exit(1);process.stdout.write(value)' ${workspace}/assignment.json)
run_archive_sha256=$(${q(guest.nodePath)} -e 'const value=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).archiveSha256;if(typeof value!=="string"||!/^[0-9a-f]{64}$/.test(value))process.exit(1);process.stdout.write(value)' ${workspace}/assignment.json)
${guest.awsCliPath} s3 cp "s3://"${bucket}"/$prefix/task/archive" ${workspace}/task.archive
${guest.awsCliPath} s3 cp "s3://"${bucket}"/$prefix/runner/task-runner" ${workspace}/task-runner
${guest.awsCliPath} s3 cp "s3://"${bucket}"/$prefix/guest/carriage.mjs" ${workspace}/carriage.mjs
${guest.awsCliPath} s3 cp "s3://"${bucket}"/$prefix/delivery.json" ${workspace}/delivery.json
${verify} ${workspace}/task.archive "$run_archive_sha256"
${memberGuard}
while ! ${guest.awsCliPath} s3 cp "s3://"${bucket}"/$prefix/launch-ready.json" ${workspace}/launch-ready.json; do sleep 1; done
launched=$(${ownership})
if [ "$launched" != own ]; then
  systemctl poweroff || true
  exit 0
fi${mountData}
chmod 0700 ${workspace}/task-runner
SDLC_DELIVERY=${workspace}/delivery.json ${guest.nodePath} ${workspace}/carriage.mjs
SDLC_GUEST_BOOTSTRAP
cat > /etc/systemd/system/sdlc-guest.service <<'SDLC_GUEST_SERVICE'
[Unit]
Wants=network-online.target
After=network-online.target
StartLimitIntervalSec=0

[Service]
Type=simple
Restart=on-failure
RestartSec=10
ExecStart=${JSON.stringify(guest.shellPath.replaceAll("%", "%%"))} /usr/local/lib/sdlc-guest-bootstrap.sh

[Install]
WantedBy=multi-user.target
SDLC_GUEST_SERVICE
systemctl daemon-reload && systemctl enable --now sdlc-guest.service
`;
}

export function awsCloudInitProgram(
  configuration: AwsEc2Configuration,
  runPrefix: string,
): string {
  const guest = configuration.guest;
  const q = (value: string) => `'${value.split("'").join(`'"'"'`)}'`;
  const workspace = q(guest.workspaceRoot);
  const bucket = q(configuration.statusCarriage.bucket);
  const prefix = q(runPrefix);
  const mountData = configuration.attachedVolume.mode === "persistent-keyed" ? `
volume_id=$(${q(guest.nodePath)} -e 'const id=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).attachedVolumeId;if(!/^vol-[0-9a-f]+$/.test(id))process.exit(1);process.stdout.write(id.replace("-",""))' ${workspace}/launch-ready.json)
device="/dev/disk/by-id/nvme-Amazon_Elastic_Block_Store_$volume_id"
while [ ! -b "$device" ]; do sleep 1; done
if blkid -p "$device" >/dev/null; then
  :
else
  result=$?
  [ "$result" -eq 2 ] || exit "$result"
  mkfs.ext4 -L sdlc-data "$device"
fi
install -d ${q(guest.dataMountPath)}
findmnt --mountpoint ${q(guest.dataMountPath)} --source "$device" >/dev/null ||
mount "$device" ${q(guest.dataMountPath)}` : "";
  return `#!${guest.shellPath}
set -euo pipefail
install -d /usr/local/lib
cat > /usr/local/lib/sdlc-guest-bootstrap.sh <<'SDLC_GUEST_BOOTSTRAP'
set -euo pipefail
export PATH=${q(guest.pathDirectories.join(":"))}
install -d -m 0700 ${workspace}
${guest.awsCliPath} s3 cp s3://${bucket}/${prefix}/task/archive ${workspace}/task.archive
${guest.awsCliPath} s3 cp s3://${bucket}/${prefix}/runner/task-runner ${workspace}/task-runner
${guest.awsCliPath} s3 cp s3://${bucket}/${prefix}/guest/carriage.mjs ${workspace}/carriage.mjs
${guest.awsCliPath} s3 cp s3://${bucket}/${prefix}/delivery.json ${workspace}/delivery.json
${guest.nodePath} -e 'const fs=require("fs"),crypto=require("crypto"),p=process.argv[1],d=process.argv[2];if(crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex")!==d)process.exit(1)' ${workspace}/task.archive __ARCHIVE_SHA256__
${guest.tarPath} -tzf ${workspace}/task.archive | while IFS= read -r member; do case "$member" in /*|../*|*/../*|*/..) exit 1;; esac; done
while ! ${guest.awsCliPath} s3 cp s3://${bucket}/${prefix}/launch-ready.json ${workspace}/launch-ready.json; do sleep 1; done${mountData}
chmod 0700 ${workspace}/task-runner
SDLC_DELIVERY=${workspace}/delivery.json ${guest.nodePath} ${workspace}/carriage.mjs
SDLC_GUEST_BOOTSTRAP
cat > /etc/systemd/system/sdlc-guest.service <<'SDLC_GUEST_SERVICE'
[Unit]
Wants=network-online.target
After=network-online.target
StartLimitIntervalSec=0

[Service]
Type=simple
Restart=on-failure
RestartSec=10
ExecStart=${JSON.stringify(guest.shellPath.replaceAll("%", "%%"))} /usr/local/lib/sdlc-guest-bootstrap.sh

[Install]
WantedBy=multi-user.target
SDLC_GUEST_SERVICE
systemctl daemon-reload && systemctl enable --now sdlc-guest.service
`;
}
