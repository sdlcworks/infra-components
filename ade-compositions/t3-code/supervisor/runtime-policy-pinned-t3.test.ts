// sdlc:claim node:ade-resident-supervisor
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { generateEnvironmentKey } from "./pairing/seal.ts";
import type { SeatCommand, SeatWitness } from "./protocol.ts";
import { SeatKeeper } from "./seat/keeper.ts";
import { seatLaunchCommandId, seatThreadId, type RpcSocket } from "./seat/register.ts";
import { deployPolicy, MANAGED_POLICY_PATH, renderPolicy } from "./t3/policy.ts";

const T3 = process.env.RUNTIME_POLICY_PINNED_T3;
const skip = !T3 ? "RUNTIME_POLICY_PINNED_T3 names no pinned T3 executable"
  : process.getuid?.() !== 0 ? "the managed policy location is administrator-owned" : false;
const REMOTE = "https://github.com/acme/app";
const workspaceId = "0d6f8f4e-7b1a-4d8c-9a3e-6f5e4d3c2b1a";
const key = generateEnvironmentKey().publicKey;
const existingSeat = "66666666-6666-4666-8666-666666666666";
const freshSeat = "77777777-7777-4777-8777-777777777777";

let root = "";
let t3Home = "";
let editorOrigin = "";
let server: ChildProcess | null = null;
let serverLog = "";
let revision = "";
let gitEnv: NodeJS.ProcessEnv = {};
let priorPolicy: string | null = null;
let memberThread = "";
let existingCoordinate: string | null = null;

function git(args: string[], cwd?: string): string {
  return execFileSync("git", args, { encoding: "utf8", env: gitEnv, cwd, stdio: ["ignore", "pipe", "pipe"] });
}

function t3(args: string[], timeout = 60_000): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(T3!, args, { env: { ...gitEnv, T3CODE_HOME: t3Home }, timeout, encoding: "utf8" }, (error, stdout, stderr) => {
      if (error) reject(new Error("t3 " + args.slice(0, 3).join(" ") + " failed: " + (stdout + stderr).slice(0, 600)));
      else resolve(stdout);
    });
  });
}

async function freePort(): Promise<number> {
  return new Promise(resolve => {
    const probe = createServer().listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });
}

async function healthy(base: string): Promise<boolean> {
  try {
    return (await fetch(base + "/.well-known/t3/environment", { signal: AbortSignal.timeout(2000) })).ok;
  } catch {
    return false;
  }
}

async function startServer(): Promise<void> {
  const port = await freePort();
  editorOrigin = "http://127.0.0.1:" + port;
  serverLog = "";
  server = spawn(T3!, ["serve", "--host", "127.0.0.1", "--port", String(port), "--base-dir", t3Home, "--no-browser"], {
    env: { ...gitEnv, T3CODE_HOME: t3Home, T3CODE_TELEMETRY_ENABLED: "false" }, stdio: ["ignore", "pipe", "pipe"],
  });
  server.stdout?.on("data", chunk => { serverLog += chunk; });
  server.stderr?.on("data", chunk => { serverLog += chunk; });
  const deadline = Date.now() + 90_000;
  while (!await healthy(editorOrigin)) {
    if (Date.now() > deadline || server.exitCode !== null) throw new Error("pinned T3 did not become healthy: " + serverLog.slice(-2000));
    await new Promise(resolve => setTimeout(resolve, 500));
  }
}

async function stopServer(): Promise<void> {
  const running = server;
  server = null;
  if (!running || running.exitCode !== null) return;
  const exited = new Promise(resolve => running.once("exit", resolve));
  running.kill("SIGTERM");
  await Promise.race([exited, new Promise(resolve => setTimeout(resolve, 20_000))]);
  if (running.exitCode === null) running.kill("SIGKILL");
}

type Exit = { _tag: "Success"; value: unknown } | { _tag: "Failure"; cause: unknown };

async function rpc(scopes: string[] | null): Promise<{ call(tag: string, payload: unknown): Promise<Exit>; close(): void }> {
  const issue = ["auth", "session", "issue", ...(scopes ?? []).flatMap(scope => ["--scope", scope]), "--ttl", "5m", "--token-only"];
  const token = (await t3(issue)).trim();
  const ticket = await (await fetch(editorOrigin + "/api/auth/websocket-ticket/rpc", { method: "POST", headers: { Authorization: "Bearer " + token } })).json() as { ticket: string };
  const url = new URL("/ws", editorOrigin.replace(/^http/, "ws"));
  url.searchParams.set("orchestrationProtocol", "2");
  url.searchParams.set("wsTicket", ticket.ticket);
  const socket = new WebSocket(url.href);
  const pending = new Map<string, (exit: Exit) => void>();
  socket.addEventListener("message", event => {
    const messages = [JSON.parse(String(event.data))].flat();
    for (const message of messages) {
      if (message?._tag !== "Exit") continue;
      pending.get(String(message.requestId))?.(message.exit);
      pending.delete(String(message.requestId));
    }
  });
  await new Promise((resolve, reject) => { socket.addEventListener("open", resolve); socket.addEventListener("error", reject); });
  let next = 0;
  return {
    call(tag, payload) {
      const id = String(++next);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(tag + " timed out")), 30_000);
        pending.set(id, exit => { clearTimeout(timer); resolve(exit); });
        socket.send(JSON.stringify({ _tag: "Request", id, tag, payload, headers: [] }));
      });
    },
    close() { socket.close(); },
  };
}

async function threadMode(threadId: string): Promise<unknown> {
  const session = await rpc(["orchestration:read"]);
  try {
    const exit = await session.call("orchestration.getThreadProjection", { threadId });
    assert.equal(exit._tag, "Success", JSON.stringify(exit));
    return ((exit as { value: { thread: { runtimeMode: unknown } } }).value.thread).runtimeMode;
  } finally {
    session.close();
  }
}

function cause(exit: Exit): string {
  return exit._tag === "Failure" ? JSON.stringify(exit.cause).slice(0, 600) : "";
}

function command(seatId: string, epoch: number): SeatCommand {
  return {
    version: 1, commandId: seatId + "-" + epoch, kind: "workspace-seat", seatId, epoch, principalId: "principal", workspaceId,
    roots: [{ path: "main/app", provider: "github", owner: "acme", repository: "app", revision, trackedBranch: "main" }],
    environmentPublicKey: key, branch: { title: "feat/policy-" + seatId.slice(0, 4), system: "feat-policy-" + seatId },
  };
}

async function seat(name: string, seatId: string, epoch: number): Promise<{ witness: SeatWitness; reports: string[] }> {
  const home = join(root, name);
  const stateDir = join(root, name + "-state");
  await mkdir(home, { recursive: true });
  const witnesses: SeatWitness[] = [];
  const reports: string[] = [];
  const keeper = new SeatKeeper({
    stateDir, environmentPublicKey: key, now: Date.now, witness: entry => witnesses.push(structuredClone(entry)), report: reason => reports.push(reason),
    machine: {
      home,
      userScript: async (script, args) => execFileSync(process.execPath, ["--input-type=commonjs", "-e", script, "--", ...args], { encoding: "utf8" }),
      git: async (args) => git(args),
      credential: async () => "configured",
    },
    editor: {
      origin: () => editorOrigin,
      healthy: base => healthy(base),
      t3: (args, timeout) => t3(args, timeout),
      fetch,
      socket: url => new WebSocket(url) as unknown as RpcSocket,
    },
  });
  keeper.accept(command(seatId, epoch));
  await keeper.settled();
  return { witness: witnesses.at(-1)!, reports };
}

function report(label: string, value: unknown): void {
  process.stdout.write("EVIDENCE " + label + " " + JSON.stringify(value) + "\n");
}

before(async () => {
  if (skip) return;
  try {
    priorPolicy = await readFile(MANAGED_POLICY_PATH, "utf8");
  } catch {
    priorPolicy = null;
  }
  await rm(MANAGED_POLICY_PATH, { force: true });
  root = await mkdtemp(join(tmpdir(), "runtime-policy-"));
  t3Home = join(root, "t3-home");
  const origin = join(root, "origin");
  gitEnv = {
    PATH: process.env.PATH, HOME: join(root, "home"), GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_AUTHOR_NAME: "member", GIT_AUTHOR_EMAIL: "member@example.test", GIT_COMMITTER_NAME: "member", GIT_COMMITTER_EMAIL: "member@example.test",
    GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_0: "url." + join(origin, "app.git") + ".insteadOf", GIT_CONFIG_VALUE_0: REMOTE + ".git",
    GIT_CONFIG_KEY_1: "protocol.file.allow", GIT_CONFIG_VALUE_1: "always",
  };
  await mkdir(join(root, "home"), { recursive: true });
  const authoring = join(origin, "authoring");
  git(["init", "--quiet", "--initial-branch=main", authoring]);
  await writeFile(join(authoring, "README.md"), "coffee\n");
  git(["-C", authoring, "add", "README.md"]);
  git(["-C", authoring, "commit", "--quiet", "-m", "retained"]);
  revision = git(["-C", authoring, "rev-parse", "HEAD"]).trim();
  git(["clone", "--quiet", "--bare", authoring, join(origin, "app.git")]);
  await startServer();
});

after(async () => {
  await stopServer();
  if (!skip) {
    if (priorPolicy === null) await rm(MANAGED_POLICY_PATH, { force: true });
    else await writeFile(MANAGED_POLICY_PATH, priorPolicy, { mode: 0o644 });
  }
  if (root) await rm(root, { recursive: true, force: true });
});

test("unmanaged pinned T3 defaults to full access and the supervisor refuses to seat into it", { skip }, async () => {
  const session = await rpc(["orchestration:read", "orchestration:operate"]);
  try {
    const config = await session.call("server.getConfig", {});
    assert.equal(config._tag, "Success");
    const settings = (config as { value: { settings: { defaultRuntimeMode: unknown }; managedPolicy?: unknown } }).value;
    report("unmanaged-default", { defaultRuntimeMode: settings.settings.defaultRuntimeMode, managedPolicy: settings.managedPolicy ?? null });
    assert.equal(settings.settings.defaultRuntimeMode, "full-access");
  } finally {
    session.close();
  }
  const refused = await seat("existing", existingSeat, 1);
  report("unconstrained-seat", { stage: refused.witness.stage, refusal: refused.witness.refusal, reports: refused.reports });
  assert.deepEqual({ stage: refused.witness.stage, refusal: refused.witness.refusal }, { stage: "refused", refusal: "editor-unready" });
  assert(refused.reports.includes("seat-runtime-unconstrained"));
});

test("a seat thread and a member thread created full-access before the policy exist as legacy state", { skip }, async () => {
  const projects = await (await fetch(editorOrigin + "/api/projects", {
    headers: { Authorization: "Bearer " + (await t3(["auth", "session", "issue", "--scope", "orchestration:read", "--ttl", "5m", "--token-only"])).trim() },
  })).json() as { projects: Array<{ id: string; workspaceRoot: string; deletedAt: string | null }> };
  const placement = join(root, "existing", "workspaces", workspaceId, "main", "app");
  const project = projects.projects.find(row => row.workspaceRoot === placement && row.deletedAt === null);
  assert(project, "the refused seat left its placement registered as a project");
  const session = await rpc(["orchestration:read", "orchestration:operate"]);
  try {
    const config = await session.call("server.getConfig", {}) as { value: { providers: Array<{ instanceId: string; enabled: boolean; models: Array<{ slug: string }> }> } };
    const provider = config.value.providers.find(entry => entry.enabled && entry.models.length > 0)!;
    const modelSelection = { instanceId: provider.instanceId, model: provider.models[0].slug };
    const launch = (threadId: string, commandId: string, title: string) => session.call("orchestration.launchThread", {
      commandId, threadId, projectId: project.id, title, modelSelection, runtimeMode: "full-access", interactionMode: "default",
      workspaceStrategy: { type: "root" },
    });
    const seatThread = await launch(seatThreadId(existingSeat), seatLaunchCommandId(existingSeat), "app");
    memberThread = randomUUID();
    const member = await launch(memberThread, "member-launch-" + memberThread, "member work");
    report("legacy-launch", { seat: seatThread._tag, member: member._tag, provider: provider.instanceId });
    assert.equal(seatThread._tag, "Success", cause(seatThread));
    assert.equal(member._tag, "Success", cause(member));
  } finally {
    session.close();
  }
  assert.equal(await threadMode(seatThreadId(existingSeat)), "full-access");
  assert.equal(await threadMode(memberThread), "full-access");
});

test("the supervisor's policy passes the pinned checker and the restarted editor serves the Auto ceiling", { skip }, async () => {
  const checked: string[] = [];
  await deployPolicy({ check: async staged => { checked.push(await t3(["policy", "check", staged])); } });
  assert.equal(await readFile(MANAGED_POLICY_PATH, "utf8"), renderPolicy());
  await stopServer();
  await startServer();
  const shown = await t3(["policy", "show"]);
  const session = await rpc(["orchestration:read", "orchestration:operate"]);
  try {
    const config = await session.call("server.getConfig", {}) as { value: { settings: Record<string, unknown>; managedPolicy?: Record<string, unknown> } };
    report("managed", { check: checked.join("").trim().slice(0, 300), show: shown.trim().slice(0, 400), defaultRuntimeMode: config.value.settings.defaultRuntimeMode, managedPolicy: config.value.managedPolicy });
    assert.equal(config.value.settings.defaultRuntimeMode, "auto");
    assert.equal((config.value.managedPolicy?.limits as Record<string, unknown>)?.maxRuntimeMode, "auto");
    assert.match(shown, /loaded this policy/);
  } finally {
    session.close();
  }
});

test("a fresh seat lands in Auto and an existing full-access seat is lowered to Auto at the same coordinate", { skip }, async () => {
  const fresh = await seat("fresh", freshSeat, 1);
  assert.equal(fresh.witness.stage, "seated", JSON.stringify(fresh));
  const reseated = await seat("existing", existingSeat, 2);
  assert.equal(reseated.witness.stage, "seated", JSON.stringify(reseated));
  existingCoordinate = reseated.witness.coordinate;
  const evidence = {
    fresh: { coordinate: fresh.witness.coordinate, mode: await threadMode(seatThreadId(freshSeat)) },
    existing: { coordinate: reseated.witness.coordinate, mode: await threadMode(seatThreadId(existingSeat)), reports: reseated.reports },
    member: await threadMode(memberThread),
  };
  report("seated-under-policy", evidence);
  assert.equal(evidence.fresh.mode, "auto");
  assert.equal(evidence.existing.mode, "auto");
  assert(reseated.witness.coordinate?.endsWith("/" + seatThreadId(existingSeat)));
  assert.equal(evidence.member, "full-access");
  const again = await seat("existing", existingSeat, 3);
  assert.equal(again.witness.coordinate, existingCoordinate);
});

test("member escalation above Auto is refused by the editor, and a legacy full-access thread cannot run until lowered", { skip }, async () => {
  const member = await rpc(["orchestration:read", "orchestration:operate", "filesystem:read", "filesystem:write"]);
  try {
    const raise = await member.call("orchestration.dispatchCommand", {
      type: "thread.runtime-mode.set", commandId: "raise-" + randomUUID(), threadId: seatThreadId(freshSeat), runtimeMode: "full-access",
    });
    const turn = await member.call("orchestration.dispatchCommand", {
      type: "message.dispatch", createdBy: "user", creationSource: "web", commandId: "turn-" + randomUUID(), threadId: memberThread,
      messageId: randomUUID(), text: "run the tests", attachments: [], dispatchMode: { type: "start_immediately" },
    });
    const settings = await member.call("server.updateSettings", { patch: { defaultRuntimeMode: "full-access" } });
    const evidence = {
      raise: { tag: raise._tag, cause: cause(raise) }, turn: { tag: turn._tag, cause: cause(turn) }, settings: { tag: settings._tag, cause: cause(settings) },
      freshMode: await threadMode(seatThreadId(freshSeat)), memberMode: await threadMode(memberThread),
    };
    report("escalation", evidence);
    assert.equal(raise._tag, "Failure");
    assert.match(evidence.raise.cause, /limits threads to Auto/);
    assert.equal(turn._tag, "Failure");
    assert.match(evidence.turn.cause, /limits threads to Auto/);
    assert.equal(settings._tag, "Failure");
    assert.equal(evidence.freshMode, "auto");
    assert.equal(evidence.memberMode, "full-access");
    const lowered = await member.call("orchestration.dispatchCommand", {
      type: "thread.runtime-mode.set", commandId: "lower-" + randomUUID(), threadId: memberThread, runtimeMode: "auto",
    });
    report("member-lowers", { tag: lowered._tag, cause: cause(lowered), mode: await threadMode(memberThread) });
    assert.equal(lowered._tag, "Success");
  } finally {
    member.close();
  }
});
