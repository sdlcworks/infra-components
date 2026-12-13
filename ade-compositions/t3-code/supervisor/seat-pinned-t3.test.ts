// sdlc:claim node:ade-resident-supervisor
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { generateEnvironmentKey } from "./pairing/seal.ts";
import type { SeatCommand, SeatWitness } from "./protocol.ts";
import { SeatKeeper } from "./seat/keeper.ts";
import { RpcSession, seatThreadId, type RpcSocket } from "./seat/register.ts";
import { writeSeatState } from "./seat/state.ts";
import { deployPolicy, MANAGED_POLICY_PATH } from "./t3/policy.ts";

const T3 = process.env.SEAT_PINNED_T3;
const skip = !T3 ? "SEAT_PINNED_T3 names no pinned T3 executable"
  : process.getuid?.() !== 0 ? "seats need the administrator-owned managed policy" : false;
const REMOTE = "https://github.com/acme/app";
const workspaceId = "0d6f8f4e-7b1a-4d8c-9a3e-6f5e4d3c2b1a";
const title = "feat/coffee-subscription";
const system = "feat-coffee-subscription-" + workspaceId;
const key = generateEnvironmentKey().publicKey;

let root = "";
let t3Home = "";
let origin = "";
let server: ChildProcess | null = null;
let revision = "";
let gitEnv: NodeJS.ProcessEnv = {};
let priorPolicy: string | null = null;

function git(args: string[], cwd?: string): string {
  return execFileSync("git", args, { encoding: "utf8", env: gitEnv, cwd, stdio: ["ignore", "pipe", "pipe"] });
}

function t3(args: string[], timeout = 60_000): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(T3!, args, { env: { ...gitEnv, T3CODE_HOME: t3Home }, timeout, encoding: "utf8" }, (error, stdout, stderr) => {
      if (error) reject(new Error("t3 " + args.slice(0, 3).join(" ") + " failed: " + stderr.slice(0, 400)));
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

let editorOrigin = "";

async function healthy(base: string): Promise<boolean> {
  try {
    return (await fetch(base + "/.well-known/t3/environment", { signal: AbortSignal.timeout(2000) })).ok;
  } catch {
    return false;
  }
}

before(async () => {
  if (skip) return;
  priorPolicy = await readFile(MANAGED_POLICY_PATH, "utf8").catch(() => null);
  await deployPolicy({ check: async staged => { execFileSync(T3!, ["policy", "check", staged], { stdio: "ignore" }); } });
  root = await mkdtemp(join(tmpdir(), "seat-pinned-"));
  t3Home = join(root, "t3-home");
  origin = join(root, "origin");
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
  await writeFile(join(authoring, "README.md"), "advanced\n");
  git(["-C", authoring, "commit", "--quiet", "-am", "advanced"]);
  git(["clone", "--quiet", "--bare", authoring, join(origin, "app.git")]);

  const port = await freePort();
  editorOrigin = "http://127.0.0.1:" + port;
  server = spawn(T3!, ["serve", "--host", "127.0.0.1", "--port", String(port), "--base-dir", t3Home, "--no-browser"], {
    env: { ...gitEnv, T3CODE_HOME: t3Home, T3CODE_TELEMETRY_ENABLED: "false" }, stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  server.stdout?.on("data", chunk => { log += chunk; });
  server.stderr?.on("data", chunk => { log += chunk; });
  const deadline = Date.now() + 90_000;
  while (!await healthy(editorOrigin)) {
    if (Date.now() > deadline || server.exitCode !== null) throw new Error("pinned T3 did not become healthy: " + log.slice(-2000));
    await new Promise(resolve => setTimeout(resolve, 500));
  }
});

after(async () => {
  server?.kill("SIGTERM");
  if (!skip) {
    if (priorPolicy === null) await rm(MANAGED_POLICY_PATH, { force: true });
    else await writeFile(MANAGED_POLICY_PATH, priorPolicy, { mode: 0o644 });
  }
  if (root) await rm(root, { recursive: true, force: true });
});

function command(seatId: string, epoch: number, overrides: Partial<SeatCommand> = {}): SeatCommand {
  return {
    version: 1, commandId: seatId + "-" + epoch, kind: "workspace-seat", seatId, epoch, principalId: "principal", workspaceId,
    roots: [{ path: "main/app", provider: "github", owner: "acme", repository: "app", revision, trackedBranch: "main" }],
    environmentPublicKey: key, branch: { title, system },
    ...overrides,
  };
}

function legacy(seatId: string, epoch: number): SeatCommand {
  const { branch: _branch, ...rest } = command(seatId, epoch);
  return { ...rest, roots: rest.roots.map(({ trackedBranch: _tracked, ...entry }) => entry) };
}

function keeper(home: string, stateDir: string) {
  const witnesses: SeatWitness[] = [];
  const instance = new SeatKeeper({
    stateDir, environmentPublicKey: key, now: Date.now, witness: entry => witnesses.push(structuredClone(entry)), report: () => undefined,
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
  return {
    witnesses,
    async run(seat: SeatCommand) {
      instance.accept(seat);
      await instance.settled();
      return witnesses.at(-1)!;
    },
  };
}

async function thread(threadId: string): Promise<Record<string, unknown> & { projection: Record<string, unknown[]> }> {
  const token = (await t3(["auth", "session", "issue", "--scope", "orchestration:read", "--ttl", "5m", "--token-only"])).trim();
  const ticket = await (await fetch(editorOrigin + "/api/auth/websocket-ticket/rpc", { method: "POST", headers: { Authorization: "Bearer " + token } })).json() as { ticket: string };
  const url = new URL("/ws", editorOrigin.replace(/^http/, "ws"));
  url.searchParams.set("orchestrationProtocol", "2");
  url.searchParams.set("wsTicket", ticket.ticket);
  const session = new RpcSession(new WebSocket(url.href) as unknown as RpcSocket);
  try {
    const projection = await session.call("orchestration.getThreadProjection", { threadId }, 20_000) as Record<string, unknown[]> & { thread: Record<string, unknown> };
    return { ...projection.thread, projection };
  } finally {
    session.close();
  }
}

function branchOf(dir: string): string | null {
  try {
    return git(["-C", dir, "symbolic-ref", "--quiet", "--short", "HEAD"]).trim();
  } catch {
    return null;
  }
}

function upstreamOf(dir: string): string | null {
  try {
    return git(["-C", dir, "rev-parse", "--abbrev-ref", "@{upstream}"]).trim();
  } catch {
    return null;
  }
}

async function seatHome(name: string) {
  const home = join(root, name);
  const stateDir = join(root, name + "-state");
  await mkdir(home, { recursive: true });
  return { home, stateDir, placement: join(home, "workspaces", workspaceId, "main", "app") };
}

function report(label: string, value: unknown): void {
  process.stdout.write("EVIDENCE " + label + " " + JSON.stringify(value) + "\n");
}

test("pinned T3 seats feat/coffee-subscription on its own branch at the retained revision, idle", { skip }, async () => {
  const seatId = "11111111-1111-4111-8111-111111111111";
  const { home, stateDir, placement } = await seatHome("named");
  const witness = await keeper(home, stateDir).run(command(seatId, 1));
  assert.equal(witness.stage, "seated", JSON.stringify(witness));
  const recorded = await thread(seatThreadId(seatId));
  const evidence = {
    stage: witness.stage, coordinate: witness.coordinate, branch: branchOf(placement), upstream: upstreamOf(placement),
    head: git(["-C", placement, "rev-parse", "HEAD"]).trim(), revision, localBranches: git(["-C", placement, "for-each-ref", "--format=%(refname)", "refs/heads"]).trim(),
    threadBranch: recorded.branch, threadWorktreePath: recorded.worktreePath, runs: recorded.projection.runs.length, messages: recorded.projection.messages.length,
  };
  report("named", evidence);
  assert.equal(evidence.branch, title);
  assert.equal(evidence.upstream, null);
  assert.equal(evidence.head, revision);
  assert.equal(evidence.localBranches, "refs/heads/" + title);
  assert.equal(evidence.threadBranch, title);
  assert.equal(evidence.runs, 0);
  assert.equal(evidence.messages, 0);
});

test("pinned T3 records the system branch when the title names the parent or is not a git branch", { skip }, async () => {
  for (const [index, unsafe] of ["main", "feat..coffee", "-c x=y"].entries()) {
    const seatId = "22222222-2222-4222-8222-22222222222" + index;
    const { home, stateDir, placement } = await seatHome("fallback-" + index);
    const witness = await keeper(home, stateDir).run(command(seatId, 1, { branch: { title: unsafe, system } }));
    assert.equal(witness.stage, "seated", JSON.stringify(witness));
    const recorded = await thread(seatThreadId(seatId));
    report("fallback", { title: unsafe, branch: branchOf(placement), upstream: upstreamOf(placement), threadBranch: recorded.branch });
    assert.equal(branchOf(placement), system);
    assert.equal(upstreamOf(placement), null);
    assert.equal(recorded.branch, system);
  }
});

test("pinned T3 reentry attaches an existing detached seat's branch, keeps commits and dirty files, and updates the idle thread", { skip }, async () => {
  const seatId = "33333333-3333-4333-8333-333333333333";
  const { home, stateDir, placement } = await seatHome("reentry");
  const older = await keeper(home, stateDir).run(legacy(seatId, 1));
  assert.equal(older.stage, "seated");
  const before = await thread(seatThreadId(seatId));
  assert.equal(branchOf(placement), null);
  await writeFile(join(placement, "README.md"), "member commit\n");
  git(["-C", placement, "commit", "--quiet", "-am", "member commit"]);
  const memberCommit = git(["-C", placement, "rev-parse", "HEAD"]).trim();
  await writeFile(join(placement, "README.md"), "member dirty\n");
  await writeFile(join(placement, "notes.txt"), "untracked\n");

  const reseated = await keeper(home, stateDir).run(command(seatId, 2));
  assert.equal(reseated.stage, "seated", JSON.stringify(reseated));
  const recorded = await thread(seatThreadId(seatId));
  const evidence = {
    detachedThreadBranch: before.branch, coordinateStable: reseated.coordinate === older.coordinate,
    branch: branchOf(placement), head: git(["-C", placement, "rev-parse", "HEAD"]).trim(), memberCommit,
    status: git(["-C", placement, "status", "--porcelain"]), dirty: await readFile(join(placement, "README.md"), "utf8"),
    threadBranch: recorded.branch, runs: recorded.projection.runs.length, messages: recorded.projection.messages.length,
  };
  report("reentry", evidence);
  assert.equal(evidence.detachedThreadBranch, null);
  assert(evidence.coordinateStable);
  assert.equal(evidence.branch, title);
  assert.equal(evidence.head, memberCommit);
  assert.equal(evidence.status, " M README.md\n?? notes.txt\n");
  assert.equal(evidence.threadBranch, title);
  assert.equal(evidence.runs, 0);
  assert.equal(evidence.messages, 0);

  git(["-C", placement, "switch", "--quiet", "-c", "member/elsewhere"]);
  const third = await keeper(home, stateDir).run(command(seatId, 3));
  const kept = await thread(seatThreadId(seatId));
  report("member-branch", { stage: third.stage, branch: branchOf(placement), threadBranch: kept.branch });
  assert.equal(third.stage, "seated");
  assert.equal(branchOf(placement), "member/elsewhere");
  assert.equal(git(["-C", placement, "rev-parse", "refs/heads/" + title]).trim(), memberCommit);
});

test("pinned T3 crash retry converges on one placement, one branch and one thread; foreign placement is refused", { skip }, async () => {
  const seatId = "44444444-4444-4444-8444-444444444444";
  const { home, stateDir, placement } = await seatHome("crash");
  await writeSeatState(stateDir, seatId, {
    epoch: 1, conduction: key, materialized: {},
    witness: { seatId, epoch: 1, stage: "materializing", at: new Date().toISOString(), coordinate: null, roots: [], refusal: null },
  });
  await mkdir(join(home, "workspaces", ".seat-staging", seatId + "-0", "checkout", "partial"), { recursive: true });
  const first = await keeper(home, stateDir).run(command(seatId, 1));
  await rm(join(stateDir, "seats"), { recursive: true, force: true });
  const second = await keeper(home, stateDir).run(command(seatId, 1));
  const recorded = await thread(seatThreadId(seatId));
  const projects = await (await fetch(editorOrigin + "/api/projects", {
    headers: { Authorization: "Bearer " + (await t3(["auth", "session", "issue", "--scope", "orchestration:read", "--ttl", "5m", "--token-only"])).trim() },
  })).json() as { projects: Array<{ workspaceRoot: string; deletedAt: string | null }> };
  const evidence = {
    first: first.stage, second: second.stage, sameCoordinate: first.coordinate === second.coordinate, branch: branchOf(placement),
    threadBranch: recorded.branch, projectsAtPlacement: projects.projects.filter(row => row.workspaceRoot === placement && row.deletedAt === null).length,
  };
  report("crash", evidence);
  assert.equal(evidence.first, "seated");
  assert.equal(evidence.second, "seated");
  assert(evidence.sameCoordinate);
  assert.equal(evidence.branch, title);
  assert.equal(evidence.threadBranch, title);
  assert.equal(evidence.projectsAtPlacement, 1);

  const foreignSeat = "55555555-5555-4555-8555-555555555555";
  const foreign = await seatHome("foreign");
  await mkdir(join(foreign.placement, ".."), { recursive: true });
  git(["init", "--quiet", "--initial-branch=member", "--", foreign.placement]);
  git(["-C", foreign.placement, "remote", "add", "origin", "https://github.com/other/app.git"]);
  await writeFile(join(foreign.placement, "work.txt"), "foreign work\n");
  const refused = await keeper(foreign.home, foreign.stateDir).run(command(foreignSeat, 1));
  report("foreign", { stage: refused.stage, refusal: refused.refusal, kept: await readFile(join(foreign.placement, "work.txt"), "utf8") });
  assert.equal(refused.refusal, "placement-divergent");
  assert.equal(await readFile(join(foreign.placement, "work.txt"), "utf8"), "foreign work\n");
});
