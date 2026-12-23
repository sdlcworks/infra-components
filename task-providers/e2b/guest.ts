const program = String.raw`import { createHash } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const root = process.argv[2];
const delivery = JSON.parse(readFileSync(join(root, "delivery.json"), "utf8"));
const archive = join(root, "task.archive");
const runner = join(root, "task-runner");
const contentRoot = join(root, "content");
const commandRoot = join(root, "commands");
const statusFile = join(root, "status.json");
const sessionFile = join(root, "carriage.session");
const hash = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");
if (hash(archive) !== delivery.archiveSha256) throw new Error("task-archive-digest-mismatch");
if (hash(runner) !== delivery.runnerSha256) throw new Error("task-runner-digest-mismatch");
const members = execFileSync(delivery.tarPath, ["-tzf", archive], { encoding: "utf8" });
if (members.split("\n").some((member) => member.startsWith("/") || member.split("/").includes("..")))
  throw new Error("task-archive-path-refused");

const sessionOf = (stat) => Number(stat.slice(stat.lastIndexOf(")") + 1).trim().split(/\s+/)[3]);
const ownSession = () => sessionOf(readFileSync("/proc/self/stat", "utf8"));
const session = ownSession();
const recorded = existsSync(sessionFile) ? Number(readFileSync(sessionFile, "utf8").trim()) : 0;
if (Number.isSafeInteger(recorded) && recorded > 0 && recorded !== session) {
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    let stat;
    try {
      stat = readFileSync(join("/proc", entry, "stat"), "utf8");
    } catch {
      continue;
    }
    if (sessionOf(stat) !== recorded) continue;
    try {
      process.kill(Number(entry), "SIGKILL");
    } catch (error) {
      if (error.code !== "ESRCH" && error.code !== "EPERM") throw error;
    }
  }
}
if (recorded !== session) {
  writeFileSync(sessionFile + ".partial", String(session), { mode: 0o600 });
  renameSync(sessionFile + ".partial", sessionFile);
}

let report = { sequence: 0, runId: delivery.runId, deliveryClaimed: null, entryStarted: null, entryExited: null, commandAcknowledgements: [] };
if (existsSync(statusFile)) {
  report = JSON.parse(readFileSync(statusFile, "utf8"));
  if (report.runId !== delivery.runId) throw new Error("task-status-identity-mismatch");
  if (report.entryExited) process.exit(0);
}
const publish = () => {
  report.sequence += 1;
  const staging = statusFile + ".partial";
  writeFileSync(staging, JSON.stringify(report), { mode: 0o600 });
  renameSync(staging, statusFile);
};

rmSync(contentRoot, { recursive: true, force: true });
mkdirSync(contentRoot, { mode: 0o700, recursive: true });
mkdirSync(commandRoot, { mode: 0o700, recursive: true });
execFileSync(delivery.tarPath, ["-xzf", archive, "-C", contentRoot, "--no-same-owner"]);

const commands = new Map();
const acknowledged = new Set(report.commandAcknowledgements.map((ack) => ack.commandId));
let runnerSequence = 0;
let commandSequence = 0;
let commandFailure;
const child = spawn(runner, ["run"], { env: { PATH: delivery.pathDirectories.join(":"), HOME: "/root", USER: "root" }, stdio: ["pipe", "pipe", "inherit"] });
const closed = new Promise((resolve) => child.once("close", resolve));
child.once("error", (error) => child.stdout.destroy(error));
child.stdin.on("error", (error) => {
  if (error.code !== "EPIPE") {
    commandFailure = error;
    child.kill();
  }
});
const send = (frame) => child.stdin.write(JSON.stringify(frame) + "\n");
if (delivery.frame.content_root !== contentRoot) throw new Error("task-content-root-mismatch");
send(delivery.frame);

const commandFile = (sequence) => join(commandRoot, String(sequence).padStart(20, "0") + ".json");
const poll = setInterval(() => {
  if (child.exitCode !== null || child.signalCode !== null) return;
  try {
    const next = commandSequence + 1;
    if (!existsSync(commandFile(next))) return;
    const command = JSON.parse(readFileSync(commandFile(next), "utf8"));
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
}, delivery.commandPollMilliseconds);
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
    if (record(JSON.parse(line))) publish();
  }
  const code = await closed;
  if (commandFailure) throw commandFailure;
  if (code !== 0) throw new Error("task-runner-failed:" + code);
} finally {
  clearInterval(poll);
  if (child.exitCode === null && child.signalCode === null) child.kill();
}
`;

export function e2bGuestCarriageProgram(): Uint8Array {
  return new TextEncoder().encode(program);
}
