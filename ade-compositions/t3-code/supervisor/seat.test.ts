// sdlc:claim node:ade-resident-supervisor
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { CredentialStanding } from "./code-host/credentials.ts";
import { dispatch, type CommandContext } from "./commands.ts";
import { generateEnvironmentKey } from "./pairing/seal.ts";
import { parseCommand, SEAT_COORDINATE_PATTERN, type SeatCommand, type SeatWitness } from "./protocol.ts";
import { SeatKeeper } from "./seat/keeper.ts";
import { markWorkspace } from "./seat/materialize.ts";
import { chooseModelSelection, seatBranchCommandId, seatLaunchCommandId, seatRuntimeCommandId, seatThreadId, type RpcSocket } from "./seat/register.ts";
import { readSeatState, writeSeatState } from "./seat/state.ts";
import { TestimonyState } from "./testimony.ts";

const seatId = "5f0c7a52-3c1e-4c55-9d8e-1a2b3c4d5e6f";
const workspaceId = "0d6f8f4e-7b1a-4d8c-9a3e-6f5e4d3c2b1a";
const environmentId = "9a3409d8-0000-4000-8000-000000000001";
const projectId = "5997e86e-32ca-444d-a183-35bfb918c191";
const now = Date.parse("2026-12-04T12:00:00Z");
const at = () => new Date(now).toISOString();
const conductionKey = generateEnvironmentKey().publicKey;
const successorKey = generateEnvironmentKey().publicKey;
const WRITES = new Set(["clone", "init", "checkout", "reset", "clean", "rm", "fetch", "pull", "update-ref", "branch", "switch"]);
const REMOTE = "https://github.com/acme/app";
const title = "feat/coffee-subscription";
const system = "feat-coffee-subscription-" + workspaceId;

const originRoot = await mkdtemp(join(tmpdir(), "seat-origin-"));
process.on("exit", () => execFileSync("rm", ["-rf", originRoot]));
const gitEnv = {
  ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "member", GIT_AUTHOR_EMAIL: "member@example.test", GIT_COMMITTER_NAME: "member", GIT_COMMITTER_EMAIL: "member@example.test",
  GIT_CONFIG_COUNT: "2",
  GIT_CONFIG_KEY_0: "url." + join(originRoot, "app.git") + ".insteadOf", GIT_CONFIG_VALUE_0: REMOTE + ".git",
  GIT_CONFIG_KEY_1: "protocol.file.allow", GIT_CONFIG_VALUE_1: "always",
};
function realGit(args: string[], cwd?: string): string {
  return execFileSync("git", args, { encoding: "utf8", env: gitEnv, cwd, stdio: ["ignore", "pipe", "pipe"] });
}
const authoring = join(originRoot, "authoring");
realGit(["init", "--quiet", "--initial-branch=main", authoring]);
await writeFile(join(authoring, "file.txt"), "retained\n");
realGit(["-C", authoring, "add", "file.txt"]);
realGit(["-C", authoring, "commit", "--quiet", "-m", "retained"]);
const revision = realGit(["-C", authoring, "rev-parse", "HEAD"]).trim();
await writeFile(join(authoring, "file.txt"), "advanced\n");
realGit(["-C", authoring, "commit", "--quiet", "-am", "advanced"]);
const advanced = realGit(["-C", authoring, "rev-parse", "HEAD"]).trim();
realGit(["clone", "--quiet", "--bare", authoring, join(originRoot, "app.git")]);

function seatCommand(overrides: Partial<SeatCommand> = {}): SeatCommand {
  return {
    version: 1, commandId: seatId + "-1", kind: "workspace-seat", seatId, epoch: 1, principalId: "principal", workspaceId,
    roots: [{ path: "main/app", provider: "github", owner: "acme", repository: "app", revision, trackedBranch: "main" }],
    environmentPublicKey: conductionKey, branch: { title, system },
    ...overrides,
  };
}

function legacyCommand(overrides: Partial<SeatCommand> = {}): SeatCommand {
  const { branch: _branch, ...command } = seatCommand(overrides);
  return { ...command, roots: command.roots.map(({ trackedBranch: _tracked, ...root }) => root) };
}

function head(dir: string): string {
  return realGit(["-C", dir, "rev-parse", "HEAD"]).trim();
}

function branchOf(dir: string): string | null {
  try {
    return realGit(["-C", dir, "symbolic-ref", "--quiet", "--short", "HEAD"]).trim();
  } catch {
    return null;
  }
}

function upstreamOf(dir: string): string | null {
  try {
    return realGit(["-C", dir, "rev-parse", "--abbrev-ref", "@{upstream}"]).trim();
  } catch {
    return null;
  }
}

async function placeExisting(dir: string, options: { origin?: string; at?: string } = {}): Promise<void> {
  await mkdir(join(dir, ".."), { recursive: true });
  realGit(["init", "--quiet", "--", dir]);
  realGit(["-C", dir, "remote", "add", "origin", options.origin ?? REMOTE + ".git"]);
  realGit(["-C", dir, "fetch", "--quiet", "origin"]);
  realGit(["-C", dir, "checkout", "--quiet", "--detach", options.at ?? revision]);
}

type EditorState = {
  projects: Array<Record<string, unknown>>; launches: Map<string, string>; branches: Map<string, string | null>; modes?: Map<string, string>;
};
const SERVED_POLICY = { organization: "SDLC Works", lockedSettings: ["defaultRuntimeMode"], limits: { maxRuntimeMode: "full-access" } };
const AUTO_POLICY = { ...SERVED_POLICY, limits: { maxRuntimeMode: "auto" } };
const MODE_RANK = ["approval-required", "auto-accept-edits", "auto", "full-access"];

async function fixture(options: {
  credential?: CredentialStanding | CredentialStanding[];
  healthy?: boolean;
  cloneFails?: boolean;
  projectsAt?: (placement: string) => Array<Record<string, unknown>>;
  providers?: unknown[];
  beforePlace?: () => Promise<void>;
  home?: string;
  stateDir?: string;
  key?: string;
  editorState?: EditorState;
  threadDeleted?: boolean;
  policy?: Record<string, unknown> | null;
  settings?: Record<string, unknown>;
  launchRefusesAboveCeiling?: boolean;
  lowerFails?: boolean;
} = {}) {
  const home = options.home ?? await mkdtemp(join(tmpdir(), "seat-home-"));
  const stateDir = options.stateDir ?? await mkdtemp(join(tmpdir(), "seat-state-"));
  const git: Array<{ args: string[]; principal?: string }> = [];
  const t3: string[][] = [];
  const requests: Array<{ tag: string; payload: unknown }> = [];
  const witnesses: SeatWitness[] = [];
  const credentials = [options.credential ?? "configured"].flat();
  const editorState: EditorState = options.editorState ?? {
    projects: options.projectsAt?.(join(home, "workspaces", workspaceId, "main", "app")) ?? [], launches: new Map(), branches: new Map(),
  };
  const modes = editorState.modes ??= new Map();
  const policy = options.policy === undefined ? SERVED_POLICY : options.policy;
  const reports: string[] = [];
  const keeper = new SeatKeeper({
    stateDir, environmentPublicKey: options.key ?? conductionKey, now: () => now, witness: witness => witnesses.push(structuredClone(witness)),
    report: reason => reports.push(reason),
    machine: {
      home,
      async userScript(script, args) {
        if (args[0] === "place") await options.beforePlace?.();
        return execFileSync(process.execPath, ["--input-type=commonjs", "-e", script, "--", ...args], { encoding: "utf8" });
      },
      async git(args, _timeout, principal) {
        git.push({ args, ...(principal !== undefined && { principal }) });
        if (principal !== undefined && options.cloneFails) throw new Error("supervisor-executable-failed");
        try {
          return realGit(args);
        } catch {
          throw new Error("supervisor-executable-failed");
        }
      },
      async credential() {
        return credentials.length > 1 ? credentials.shift()! : credentials[0];
      },
    },
    editor: {
      origin: () => "http://10.0.0.5:6768",
      healthy: async () => options.healthy ?? true,
      async t3(args) {
        t3.push(args);
        if (args[0] === "auth") return "token-value\n";
        if (args[0] === "project") editorState.projects = [{ id: projectId, workspaceRoot: args[2], deletedAt: null, archivedAt: null }];
        return "";
      },
      async fetch(input, init) {
        const url = new URL(String(input));
        if (url.pathname === "/.well-known/t3/environment") return Response.json({ environmentId });
        assert.equal(new Headers(init?.headers).get("authorization"), "Bearer token-value");
        if (url.pathname === "/api/projects") return Response.json({ projects: editorState.projects });
        if (url.pathname === "/api/auth/websocket-ticket/rpc") return Response.json({ ticket: "ticket-value", expiresAt: "2026-12-04T12:05:00Z" });
        return new Response(null, { status: 404 });
      },
      socket(url) {
        const parsed = new URL(url);
        assert.equal(parsed.protocol, "ws:");
        assert.equal(parsed.searchParams.get("wsTicket"), "ticket-value");
        assert.equal(parsed.searchParams.get("orchestrationProtocol"), "2");
        const listeners = new Map<string, Array<(event: { data?: unknown }) => void>>();
        const emit = (type: string, event: { data?: unknown } = {}) => { for (const listener of listeners.get(type) ?? []) listener(event); };
        setImmediate(() => emit("open"));
        const socket: RpcSocket = {
          addEventListener(type, listener) { listeners.set(type, [...(listeners.get(type) ?? []), listener]); },
          close() { emit("close"); },
          send(data) {
            const request = JSON.parse(data);
            requests.push({ tag: request.tag, payload: request.payload });
            let value: unknown;
            const fail = () => setImmediate(() => emit("message", { data: JSON.stringify({ _tag: "Exit", requestId: request.id, exit: { _tag: "Failure", cause: {} } }) }));
            if (request.tag === "server.getConfig") {
              value = {
                providers: options.providers ?? [{ instanceId: "codex", enabled: true, status: "ready", models: [{ slug: "gpt-5", isDefault: true }] }],
                settings: options.settings ?? (policy ? { defaultRuntimeMode: (policy.limits as Record<string, unknown>).maxRuntimeMode ?? "full-access" } : {}),
                ...(policy ? { managedPolicy: policy } : {}),
              };
            } else if (request.tag === "orchestration.getThreadProjection") {
              const threadId = request.payload.threadId;
              value = { thread: { id: threadId, projectId, branch: editorState.branches.get(threadId) ?? null, runtimeMode: modes.get(threadId), deletedAt: null, archivedAt: null } };
            } else if (request.tag === "orchestration.dispatchCommand" && request.payload.type === "thread.runtime-mode.set") {
              if (options.lowerFails || !modes.has(request.payload.threadId)) return fail();
              modes.set(request.payload.threadId, request.payload.runtimeMode);
              value = { sequence: 3 };
            } else if (request.tag === "orchestration.dispatchCommand") {
              const recorded = editorState.branches.get(request.payload.threadId) ?? null;
              if (request.payload.expectedBranch !== recorded) {
                setImmediate(() => emit("message", { data: JSON.stringify({ _tag: "Exit", requestId: request.id, exit: { _tag: "Failure", cause: {} } }) }));
                return;
              }
              editorState.branches.set(request.payload.threadId, request.payload.branch);
              value = { sequence: 2 };
            } else {
              const known = editorState.launches.get(request.payload.commandId);
              const threadId = known ?? request.payload.threadId;
              if (options.launchRefusesAboveCeiling && known !== undefined &&
                  MODE_RANK.indexOf(modes.get(threadId) ?? "full-access") >
                    MODE_RANK.indexOf(String((policy?.limits as Record<string, unknown> | undefined)?.maxRuntimeMode ?? "full-access"))) return fail();
              editorState.launches.set(request.payload.commandId, threadId);
              if (known === undefined) editorState.branches.set(threadId, request.payload.workspaceStrategy.branch ?? null);
              if (!modes.has(threadId)) modes.set(threadId, request.payload.runtimeMode);
              value = {
                threadId, resumed: known !== undefined,
                projection: {
                  thread: {
                    id: threadId, projectId: request.payload.projectId, branch: editorState.branches.get(threadId) ?? null,
                    runtimeMode: modes.get(threadId), deletedAt: options.threadDeleted ? at() : null, archivedAt: null,
                  },
                  runs: [],
                },
              };
            }
            setImmediate(() => emit("message", { data: JSON.stringify({ _tag: "Exit", requestId: request.id, exit: { _tag: "Success", value } }) }));
          },
        };
        return socket;
      },
    },
  });
  const run = async (command = seatCommand()) => {
    keeper.accept(command);
    await keeper.settled();
    return witnesses.at(-1)!;
  };
  const placement = join(home, "workspaces", workspaceId, "main", "app");
  const cleanup = async () => { await rm(home, { recursive: true, force: true }); await rm(stateDir, { recursive: true, force: true }); };
  const writes = () => git.filter(call => WRITES.has(call.args[0]) || WRITES.has(call.args[2]));
  return { home, stateDir, git, t3, requests, witnesses, run, placement, cleanup, keeper, editorState, writes, modes, reports };
}

test("parses a well-formed workspace-seat command and refuses unsafe or malformed fields", () => {
  const command = seatCommand();
  assert.deepEqual(parseCommand(command), command);
  assert.deepEqual(parseCommand(legacyCommand()), legacyCommand());
  const coordinates = seatCommand({ organizationId: "org-1", projectName: "coffee", platformUrl: "https://platform.test" });
  assert.deepEqual(parseCommand(coordinates), coordinates);
  const root = command.roots[0];
  for (const bad of [
    { ...command, roots: [{ ...root, path: "../outside" }] },
    { ...command, roots: [{ ...root, path: "main/../app" }] },
    { ...command, roots: [{ ...root, path: "/etc" }] },
    { ...command, roots: [{ ...root, path: "." }] },
    { ...command, roots: [{ ...root, revision: "abc" }] },
    { ...command, roots: [{ ...root, owner: "acme/evil" }] },
    { ...command, roots: [{ ...root, repository: ".." }] },
    { ...command, roots: [{ ...root, provider: "gitlab" }] },
    { ...command, roots: [{ ...root, trackedBranch: "" }] },
    { ...command, roots: [{ ...root, trackedBranch: "main\n" }] },
    { ...command, roots: [root, { ...root, path: "main/app/nested" }] },
    { ...command, roots: Array.from({ length: 17 }, (_, i) => ({ ...root, path: "r" + i })) },
    { ...command, roots: [] },
    { ...command, epoch: 0, commandId: seatId + "-0" },
    { ...command, commandId: "other-1" },
    { ...command, seatId: "not-a-uuid", commandId: "not-a-uuid-1" },
    { ...command, principalId: "a b" },
    { ...command, environmentPublicKey: "not-a-key" },
    { ...command, branch: { title } },
    { ...command, branch: { title, system: "" } },
    { ...command, branch: { title: "a\u0000b", system } },
    { ...command, branch: { title: "x".repeat(256), system } },
    { ...command, branch: { title, system, extra: true } },
    { ...command, organizationId: "" },
    { ...command, projectName: 7 },
    { ...command, platformUrl: "https://platform.test\n" },
    { ...command, extra: true },
  ]) {
    assert.throws(() => parseCommand(bad), /command-malformed/);
  }
});

test("fresh placement fetches under the holder's principal and places the exact revision on the workspace's own branch", async () => {
  const seat = await fixture();
  try {
    const witness = await seat.run();
    assert.deepEqual(seat.witnesses.map(entry => entry.stage), ["conveying", "materializing", "seated"]);
    assert.equal(witness.refusal, null);
    assert.deepEqual(witness.roots, [{ path: "main/app", baseIdentity: revision, remote: REMOTE }]);
    const fetches = seat.git.filter(call => call.args.includes("fetch"));
    assert.deepEqual(fetches.map(call => call.principal), ["principal"]);
    assert.equal(seat.git.filter(call => call.principal !== undefined).length, 1);
    assert(!seat.git.find(call => call.args[0] === "init")!.args.at(-1)!.startsWith(join(seat.home, "workspaces", workspaceId)));
    assert(seat.git.some(call => call.args.join(" ").endsWith("switch --quiet --no-track -c " + title + " " + revision)));
    assert.equal(head(seat.placement), revision);
    assert.equal(branchOf(seat.placement), title);
    assert.equal(upstreamOf(seat.placement), null);
    assert.equal(realGit(["-C", seat.placement, "for-each-ref", "--format=%(refname)", "refs/heads"]).trim(), "refs/heads/" + title);
    assert.equal(realGit(["-C", seat.placement, "config", "--local", "--get", "remote.origin.url"]).trim(), REMOTE + ".git");
    assert.deepEqual(await readdir(join(seat.home, "workspaces", ".seat-staging")), []);
    assert.deepEqual((await readSeatState(seat.stateDir, seatId))?.materialized, { "main/app": revision });
  } finally {
    await seat.cleanup();
  }
});

test("a seated placement carries a workspace marker naming the workspace and its branch", async () => {
  const seat = await fixture();
  try {
    const witness = await seat.run(seatCommand({ organizationId: "org-1", projectName: "coffee", platformUrl: "https://platform.test" }));
    assert.equal(witness.stage, "seated");
    const marker = JSON.parse(await readFile(join(seat.placement, ".git", "sdlc-workspace.json"), "utf8"));
    assert.deepEqual(marker, {
      organizationId: "org-1", projectName: "coffee", workspaceId, branchName: title, platformUrl: "https://platform.test",
    });
    assert.equal(((await stat(join(seat.placement, ".git", "sdlc-workspace.json"))).mode & 0o777), 0o644);
  } finally {
    await seat.cleanup();
  }
});

test("a marker from an old platform conveys only what the seat command carried", async () => {
  const seat = await fixture();
  try {
    const witness = await seat.run();
    assert.equal(witness.stage, "seated");
    const marker = JSON.parse(await readFile(join(seat.placement, ".git", "sdlc-workspace.json"), "utf8"));
    assert.deepEqual(marker, { workspaceId, branchName: title });
  } finally {
    await seat.cleanup();
  }
});

test("a detached placement's marker names the workspace alone and the writes stay per root", async () => {
  const written: Array<{ placement: string; payload: unknown }> = [];
  await markWorkspace(
    {
      home: "/home/devbox",
      userScript: async (_script, args) => {
        written.push({ placement: args[0], payload: JSON.parse(args[1]) });
        return "";
      },
    },
    { workspaceId, roots: [{ ...seatCommand().roots[0] }, { ...seatCommand().roots[0], path: "second" }] },
    [title, null],
  );
  assert.deepEqual(written, [
    { placement: join("/home/devbox/workspaces", workspaceId, "main/app"), payload: { workspaceId, branchName: title } },
    { placement: join("/home/devbox/workspaces", workspaceId, "second"), payload: { workspaceId } },
  ]);
});

test("registers the placement in T3 through an idle launch naming the checkout's branch", async () => {
  const seat = await fixture();
  try {
    const witness = await seat.run();
    assert.equal(witness.stage, "seated");
    const threadId = seatThreadId(seatId);
    assert.equal(witness.coordinate, "/" + environmentId + "/" + threadId);
    assert.match(witness.coordinate!, SEAT_COORDINATE_PATTERN);
    assert.match(threadId, /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.deepEqual(seat.t3.find(args => args[0] === "project"), ["project", "add", seat.placement]);
    const issued = seat.t3.find(args => args[0] === "auth")!;
    assert.deepEqual(issued.filter((_, i) => issued[i - 1] === "--scope"), ["orchestration:read", "orchestration:operate"]);
    assert.deepEqual(seat.requests.map(request => request.tag), ["server.getConfig", "orchestration.launchThread"]);
    const launch = seat.requests[1].payload as Record<string, unknown>;
    assert.deepEqual(launch, {
      commandId: seatLaunchCommandId(seatId), threadId, projectId, title: "app",
      modelSelection: { instanceId: "codex", model: "gpt-5" }, runtimeMode: "full-access", interactionMode: "default",
      workspaceStrategy: { type: "root", branch: title },
    });
    assert(!Object.hasOwn(launch, "initialMessage"));
    assert.equal(seat.editorState.branches.get(threadId), title);
  } finally {
    await seat.cleanup();
  }
});

test("a title git refuses or that names the tracked parent falls back to the workspace's system branch, never a coerced title", async () => {
  for (const unsafe of ["feat..coffee", "-c core.hooksPath=/tmp", "main", "@{-1}", "feat/coffee.lock", "HEAD", "with space", ""]) {
    const seat = await fixture();
    try {
      const witness = await seat.run(seatCommand({ branch: { title: unsafe, system } }));
      assert.equal(witness.stage, "seated", unsafe);
      assert.equal(branchOf(seat.placement), system, unsafe);
      assert.equal(upstreamOf(seat.placement), null);
      assert.equal(realGit(["-C", seat.placement, "for-each-ref", "--format=%(refname)", "refs/heads"]).trim(), "refs/heads/" + system);
      assert.equal(seat.editorState.branches.get(seatThreadId(seatId)), system);
    } finally {
      await seat.cleanup();
    }
  }
});

test("a command without branch names keeps the detached placement of an older custodian", async () => {
  const seat = await fixture();
  try {
    const witness = await seat.run(legacyCommand());
    assert.equal(witness.stage, "seated");
    assert.equal(branchOf(seat.placement), null);
    assert.equal(head(seat.placement), revision);
    assert.deepEqual((seat.requests[1].payload as { workspaceStrategy: unknown }).workspaceStrategy, { type: "root" });
  } finally {
    await seat.cleanup();
  }
});

test("a retained revision no branch still reaches is fetched by identity", async () => {
  const seat = await fixture();
  const orphanSource = await mkdtemp(join(tmpdir(), "seat-orphan-"));
  let retained = "";
  try {
    realGit(["init", "--quiet", "--initial-branch=orphan", orphanSource]);
    await writeFile(join(orphanSource, "file.txt"), "retained elsewhere\n");
    realGit(["-C", orphanSource, "add", "file.txt"]);
    realGit(["-C", orphanSource, "commit", "--quiet", "-m", "retained elsewhere"]);
    retained = head(orphanSource);
    realGit(["-C", join(originRoot, "app.git"), "fetch", "--quiet", orphanSource, "orphan:refs/sdlc-retained/" + retained]);
    const witness = await seat.run(seatCommand({ roots: [{ ...seatCommand().roots[0], revision: retained }] }));
    assert.equal(witness.stage, "seated");
    assert.equal(head(seat.placement), retained);
    assert.equal(branchOf(seat.placement), title);
  } finally {
    if (retained) realGit(["-C", join(originRoot, "app.git"), "update-ref", "-d", "refs/sdlc-retained/" + retained]);
    await rm(orphanSource, { recursive: true, force: true });
    await seat.cleanup();
  }
});

test("an existing project is reused, not added again", async () => {
  const seat = await fixture({ projectsAt: placement => [
    { id: "archived", workspaceRoot: placement, deletedAt: null, archivedAt: "2026-12-01T00:00:00Z" },
    { id: projectId, workspaceRoot: placement, deletedAt: null, archivedAt: null },
  ] });
  try {
    const witness = await seat.run();
    assert.equal(witness.stage, "seated");
    assert(!seat.t3.some(args => args[0] === "project"));
    assert.equal((seat.requests[1].payload as { projectId: string }).projectId, projectId);
  } finally {
    await seat.cleanup();
  }
});

test("existing foreign placement is refused as placement-divergent and left untouched", async () => {
  const seat = await fixture();
  try {
    await placeExisting(seat.placement, { at: advanced });
    await writeFile(join(seat.placement, "work.txt"), "member work");
    const witness = await seat.run();
    assert.deepEqual({ stage: witness.stage, refusal: witness.refusal, coordinate: witness.coordinate }, { stage: "refused", refusal: "placement-divergent", coordinate: null });
    assert.deepEqual(seat.writes(), []);
    assert.equal(await readFile(join(seat.placement, "work.txt"), "utf8"), "member work");
    assert.equal(branchOf(seat.placement), null);
    assert.equal(head(seat.placement), advanced);
    assert.deepEqual(seat.t3, []);
  } finally {
    await seat.cleanup();
  }
});

test("a placement whose origin differs is refused even at the requested revision", async () => {
  const seat = await fixture();
  try {
    await placeExisting(seat.placement);
    realGit(["-C", seat.placement, "remote", "set-url", "origin", "https://github.com/other/app.git"]);
    assert.equal((await seat.run()).refusal, "placement-divergent");
    assert.equal(branchOf(seat.placement), null);
    assert.deepEqual(seat.writes(), []);
  } finally {
    await seat.cleanup();
  }
});

test("reseat of an existing detached seat attaches the workspace branch at the member's own commit and keeps dirty files", async () => {
  const seat = await fixture();
  try {
    await placeExisting(seat.placement);
    await writeFile(join(seat.placement, "file.txt"), "member commit\n");
    realGit(["-C", seat.placement, "commit", "--quiet", "-am", "member commit"]);
    const memberCommit = head(seat.placement);
    await writeFile(join(seat.placement, "file.txt"), "member dirty edit\n");
    await writeFile(join(seat.placement, "untracked.txt"), "untracked");
    realGit(["-C", seat.placement, "add", "untracked.txt"]);
    await writeSeatState(seat.stateDir, seatId, { epoch: 1, conduction: conductionKey, witness: null, materialized: { "main/app": revision } });
    seat.editorState.launches.set(seatLaunchCommandId(seatId), seatThreadId(seatId));
    seat.editorState.branches.set(seatThreadId(seatId), null);
    const witness = await seat.run(seatCommand({ epoch: 2, commandId: seatId + "-2" }));
    assert.equal(witness.stage, "seated");
    assert.equal(witness.coordinate, "/" + environmentId + "/" + seatThreadId(seatId));
    assert.deepEqual(witness.roots, [{ path: "main/app", baseIdentity: revision, remote: REMOTE }]);
    assert.equal(branchOf(seat.placement), title);
    assert.equal(head(seat.placement), memberCommit);
    assert.equal(upstreamOf(seat.placement), null);
    assert.equal(await readFile(join(seat.placement, "file.txt"), "utf8"), "member dirty edit\n");
    assert.equal(realGit(["-C", seat.placement, "status", "--porcelain"]), " M file.txt\nA  untracked.txt\n");
    assert.deepEqual(seat.writes().map(call => call.args.slice(2)), [["switch", "--quiet", "--no-track", "-c", title]]);
    assert.deepEqual(seat.requests.map(request => request.tag), ["server.getConfig", "orchestration.launchThread", "orchestration.dispatchCommand"]);
    assert.deepEqual(seat.requests[2].payload, {
      type: "thread.metadata.update", commandId: seatBranchCommandId(seatId, null, title), threadId: seatThreadId(seatId),
      branch: title, expectedBranch: null,
    });
    assert.equal(seat.editorState.branches.get(seatThreadId(seatId)), title);
  } finally {
    await seat.cleanup();
  }
});

test("reseat never switches away from a branch the member checked out or moves an existing branch", async () => {
  const seat = await fixture();
  try {
    await placeExisting(seat.placement);
    realGit(["-C", seat.placement, "switch", "--quiet", "-c", "member/own"]);
    await writeFile(join(seat.placement, "file.txt"), "dirty\n");
    await writeSeatState(seat.stateDir, seatId, { epoch: 1, conduction: conductionKey, witness: null, materialized: { "main/app": revision } });
    const witness = await seat.run(seatCommand({ epoch: 2, commandId: seatId + "-2" }));
    assert.equal(witness.stage, "seated");
    assert.equal(branchOf(seat.placement), "member/own");
    assert.deepEqual(seat.writes(), []);
    assert.equal(seat.editorState.branches.get(seatThreadId(seatId)), "member/own");
  } finally {
    await seat.cleanup();
  }
  const moved = await fixture();
  try {
    await placeExisting(moved.placement);
    realGit(["-C", moved.placement, "branch", "--no-track", title, advanced]);
    await writeSeatState(moved.stateDir, seatId, { epoch: 1, conduction: conductionKey, witness: null, materialized: { "main/app": revision } });
    const witness = await moved.run(seatCommand({ epoch: 2, commandId: seatId + "-2" }));
    assert.equal(witness.stage, "seated");
    assert.equal(branchOf(moved.placement), null);
    assert.equal(head(moved.placement), revision);
    assert.equal(realGit(["-C", moved.placement, "rev-parse", "refs/heads/" + title]).trim(), advanced);
    assert.deepEqual(moved.writes(), []);
  } finally {
    await moved.cleanup();
  }
});

test("credential refusal is named source-credential-absent", async () => {
  for (const [credential, cloneFails, expected, fetches] of [
    ["absent", false, "source-credential-absent", 0],
    ["withdrawn", false, "source-credential-absent", 0],
    [["configured", "expired"], true, "source-credential-absent", 1],
    ["configured", true, "source-unavailable", 1],
  ] as const) {
    const seat = await fixture({ credential: [credential].flat() as CredentialStanding[], cloneFails });
    try {
      const witness = await seat.run();
      assert.deepEqual({ stage: witness.stage, refusal: witness.refusal }, { stage: "refused", refusal: expected });
      assert.equal(seat.git.filter(call => call.args.includes("fetch")).length, fetches);
      assert(!existsSync(seat.placement));
      assert.deepEqual(await readdir(join(seat.home, "workspaces", ".seat-staging")).catch(() => []), []);
      assert.deepEqual(seat.t3, []);
    } finally {
      await seat.cleanup();
    }
  }
});

test("same seatId and epoch is served once", async () => {
  const seat = await fixture();
  try {
    const first = await seat.run();
    const calls = { git: seat.git.length, t3: seat.t3.length, requests: seat.requests.length };
    const replay = await seat.run();
    assert.deepEqual(replay, first);
    assert.deepEqual({ git: seat.git.length, t3: seat.t3.length, requests: seat.requests.length }, calls);
    await seat.run(seatCommand({ epoch: 0 as never }));
    assert.deepEqual(seat.witnesses.at(-1), first);
  } finally {
    await seat.cleanup();
  }
});

test("an interrupted seat resumes from its persisted stage without duplicating the checkout, the branch or the thread", async () => {
  const seat = await fixture();
  try {
    await writeSeatState(seat.stateDir, seatId, {
      epoch: 1, conduction: conductionKey, materialized: {},
      witness: { seatId, epoch: 1, stage: "materializing", at: new Date(now).toISOString(), coordinate: null, roots: [], refusal: null },
    });
    await mkdir(join(seat.home, "workspaces", ".seat-staging", seatId + "-0", "checkout", "partial"), { recursive: true });
    const witness = await seat.run();
    assert.equal(witness.stage, "seated");
    assert.equal(seat.git.filter(call => call.args[0] === "init").length, 1);
    assert.deepEqual(await readdir(join(seat.home, "workspaces", ".seat-staging")), []);
    assert.equal(branchOf(seat.placement), title);
    const resumed = await seat.run(seatCommand({ epoch: 2, commandId: seatId + "-2" }));
    assert.equal(resumed.coordinate, witness.coordinate);
    assert.equal(new Set(seat.editorState.launches.values()).size, 1);
    assert.equal(seat.git.filter(call => call.args[0] === "init").length, 1);
    assert.equal(branchOf(seat.placement), title);
    assert(!seat.requests.some(request => request.tag === "orchestration.dispatchCommand"));
  } finally {
    await seat.cleanup();
  }
});

test("a crash after placement but before the seat recorded it converges on the placed branch", async () => {
  const seat = await fixture();
  try {
    await seat.run();
    await rm(join(seat.stateDir, "seats"), { recursive: true, force: true });
    const before = seat.git.length;
    const witness = await seat.run();
    assert.equal(witness.stage, "seated");
    assert.equal(branchOf(seat.placement), title);
    assert(!seat.git.slice(before).some(call => WRITES.has(call.args[0]) || WRITES.has(call.args[2])));
  } finally {
    await seat.cleanup();
  }
});

test("a symlinked workspace root is never traversed", async () => {
  const seat = await fixture();
  const outside = await mkdtemp(join(tmpdir(), "seat-outside-"));
  try {
    await symlink(outside, join(seat.home, "workspaces"));
    const witness = await seat.run();
    assert.equal(witness.refusal, "placement-divergent");
    assert.deepEqual(await readdir(outside), []);
    assert(!seat.git.some(call => call.args[0] === "init" || call.args.includes("fetch")));
  } finally {
    await rm(outside, { recursive: true, force: true });
    await seat.cleanup();
  }
});

test("a placement that appears during staging is not overwritten", async () => {
  let seat: Awaited<ReturnType<typeof fixture>>;
  seat = await fixture({
    beforePlace: async () => {
      await mkdir(seat.placement, { recursive: true });
      await writeFile(join(seat.placement, "work.txt"), "member work");
    },
  });
  try {
    const witness = await seat.run();
    assert.equal(witness.refusal, "placement-divergent");
    assert.deepEqual(await readdir(seat.placement), ["work.txt"]);
    assert.deepEqual(await readdir(join(seat.home, "workspaces", ".seat-staging")), []);
  } finally {
    await seat.cleanup();
  }
});

test("editor not ready is named editor-unready", async () => {
  const seat = await fixture({ healthy: false });
  try {
    const witness = await seat.run();
    assert.deepEqual({ stage: witness.stage, refusal: witness.refusal }, { stage: "refused", refusal: "editor-unready" });
    assert(existsSync(seat.placement));
  } finally {
    await seat.cleanup();
  }
  const unmodelled = await fixture({ providers: [{ instanceId: "codex", enabled: false, status: "disabled", models: [{ slug: "gpt-5" }] }] });
  try {
    assert.equal((await unmodelled.run()).refusal, "editor-unready");
    assert.deepEqual(unmodelled.requests.map(request => request.tag), ["server.getConfig"]);
  } finally {
    await unmodelled.cleanup();
  }
});

test("model selection is read from the editor, never invented", () => {
  const ready = { instanceId: "claude", enabled: true, status: "ready", models: [{ slug: "legacy", isLegacy: true }, { slug: "sonnet" }] };
  const broken = { instanceId: "codex", enabled: true, status: "error", models: [{ slug: "gpt-5", isDefault: true }] };
  assert.deepEqual(chooseModelSelection({ providers: [broken, ready], settings: {} }), { instanceId: "claude", model: "sonnet" });
  assert.deepEqual(chooseModelSelection({ providers: [broken, ready], settings: { defaultModelSelection: { instanceId: "codex", model: "o3" } } }),
    { instanceId: "codex", model: "o3" });
  assert.deepEqual(chooseModelSelection({ providers: [ready], settings: { defaultModelSelection: { instanceId: "missing", model: "x" } } }),
    { instanceId: "claude", model: "sonnet" });
  assert.equal(chooseModelSelection({ providers: [{ ...ready, enabled: false }, { ...broken, models: [] }], settings: {} }), null);
  assert.equal(chooseModelSelection({ providers: [{ ...ready, status: "disabled" }] }), null);
});

test("seat commands are accepted only on the custodian lane and published only once witnessed", async () => {
  const key = generateEnvironmentKey();
  const testimony = new TestimonyState("boot", "0.1.13", key.publicKey);
  const accepted: string[] = [];
  const ctx = {
    testimony, now: () => now, seats: { accept: (command: SeatCommand) => { accepted.push(command.commandId); return null; } },
  } as unknown as CommandContext;
  const refused = await dispatch(seatCommand(), "realization", ctx);
  assert.deepEqual({ outcome: refused.outcome, detail: refused.detail }, { outcome: "refused", detail: "seat-command-lane-refused" });
  const ack = await dispatch(seatCommand(), "custodian", ctx);
  assert.deepEqual({ outcome: ack.outcome, detail: ack.detail, kind: ack.kind }, { outcome: "accepted", detail: null, kind: "workspace-seat" });
  assert.deepEqual(accepted, [seatId + "-1"]);
  const unavailable = await dispatch(seatCommand(), "custodian", { ...ctx, seats: undefined } as CommandContext);
  assert.equal(unavailable.detail, "workspace-seat-unavailable");

  assert(!Object.hasOwn(testimony.snapshot(now), "seats"));
  const witness: SeatWitness = { seatId, epoch: 1, stage: "materializing", at: new Date(now).toISOString(), coordinate: null, roots: [], refusal: null };
  testimony.witnessSeat(witness);
  testimony.witnessSeat({ ...witness, seatId: workspaceId });
  testimony.witnessSeat({ ...witness, stage: "refused", refusal: "editor-unready" });
  assert.deepEqual(testimony.snapshot(now).seats?.map(entry => [entry.seatId, entry.stage]), [[seatId, "refused"], [workspaceId, "materializing"]]);
});

test("a successor conduction on the retained disk re-proves the seat instead of replaying the old witness", async () => {
  const first = await fixture();
  try {
    const original = await first.run();
    assert.equal(original.stage, "seated");
    await writeFile(join(first.placement, "edit.txt"), "member edit");
    realGit(["-C", first.placement, "add", "edit.txt"]);
    realGit(["-C", first.placement, "commit", "--quiet", "-m", "member edit"]);
    const memberCommit = head(first.placement);

    const successor = await fixture({ home: first.home, stateDir: first.stateDir, key: successorKey, editorState: first.editorState });
    assert.equal(successor.keeper.accept(seatCommand()), "seat-conduction-mismatch");
    await successor.keeper.settled();
    assert.deepEqual(successor.witnesses, []);

    const witness = await successor.run(seatCommand({ environmentPublicKey: successorKey }));
    assert.deepEqual(successor.witnesses.map(entry => entry.stage), ["conveying", "materializing", "seated"]);
    assert.equal(witness.coordinate, original.coordinate);
    assert.deepEqual(witness.roots, original.roots);
    assert.deepEqual(successor.writes(), []);
    assert(successor.git.some(call => call.args.includes("--verify")));
    assert.equal(head(first.placement), memberCommit);
    assert.equal(branchOf(first.placement), title);
    assert.deepEqual(successor.requests.map(request => request.tag), ["server.getConfig", "orchestration.launchThread"]);
    assert.equal(new Set(first.editorState.launches.values()).size, 1);
    assert.equal(await readFile(join(first.placement, "edit.txt"), "utf8"), "member edit");
    assert.equal((await readSeatState(first.stateDir, seatId))?.conduction, successorKey);

    const replay = await successor.run(seatCommand({ environmentPublicKey: successorKey }));
    assert.deepEqual(replay, witness);
    assert.equal(successor.requests.length, 2);

    const lost = await fixture({ home: first.home, stateDir: first.stateDir, key: conductionKey, editorState: first.editorState, threadDeleted: true });
    const refused = await lost.run(seatCommand());
    assert.deepEqual({ stage: refused.stage, refusal: refused.refusal, coordinate: refused.coordinate },
      { stage: "refused", refusal: "editor-unready", coordinate: null });
    assert.equal(await readFile(join(first.placement, "edit.txt"), "utf8"), "member edit");
  } finally {
    await first.cleanup();
  }
});

test("a seat is refused as editor-unready, with nothing launched, when the served policy declares no ceiling", async () => {
  for (const policy of [null, { ...SERVED_POLICY, limits: { maxRuntimeMode: "unbounded" } }, { ...SERVED_POLICY, limits: {} }]) {
    const seat = await fixture({ policy });
    try {
      const witness = await seat.run();
      assert.deepEqual({ stage: witness.stage, refusal: witness.refusal }, { stage: "refused", refusal: "editor-unready" });
      assert.deepEqual(seat.requests.map(request => request.tag), ["server.getConfig"]);
      assert.deepEqual(seat.reports, ["seat-runtime-unconstrained"]);
    } finally {
      await seat.cleanup();
    }
  }
});

test("a fresh seat launches at the ceiling even when the editor default would be broader", async () => {
  const seat = await fixture({ policy: AUTO_POLICY, settings: { defaultRuntimeMode: "full-access" } });
  try {
    assert.equal((await seat.run()).stage, "seated");
    assert.equal((seat.requests[1].payload as Record<string, unknown>).runtimeMode, "auto");
    assert.equal(seat.modes.get(seatThreadId(seatId)), "auto");
    assert.deepEqual(seat.requests.map(request => request.tag), ["server.getConfig", "orchestration.launchThread"]);
  } finally {
    await seat.cleanup();
  }
  const supervised = await fixture({ settings: { defaultRuntimeMode: "approval-required" } });
  try {
    assert.equal((await supervised.run()).stage, "seated");
    assert.equal(supervised.modes.get(seatThreadId(seatId)), "approval-required");
  } finally {
    await supervised.cleanup();
  }
});

test("an existing thread above a stricter served ceiling is lowered once and keeps its coordinate", async () => {
  for (const launchRefusesAboveCeiling of [false, true]) {
    const threadId = seatThreadId(seatId);
    const seat = await fixture({
      launchRefusesAboveCeiling,
      policy: AUTO_POLICY,
      editorState: {
        projects: [], launches: new Map([[seatLaunchCommandId(seatId), threadId]]), branches: new Map([[threadId, title]]),
        modes: new Map([[threadId, "full-access"]]),
      },
    });
    try {
      const first = await seat.run();
      assert.equal(first.stage, "seated", JSON.stringify(first));
      assert.equal(first.coordinate, "/" + environmentId + "/" + threadId);
      assert.equal(seat.modes.get(threadId), "auto");
      const lowering = seat.requests.filter(request => (request.payload as Record<string, unknown>)?.type === "thread.runtime-mode.set");
      assert.equal(lowering.length, 1);
      assert.deepEqual(lowering[0].payload, {
        type: "thread.runtime-mode.set", threadId, runtimeMode: "auto",
        commandId: seatRuntimeCommandId(seatId, launchRefusesAboveCeiling ? "unknown" : "full-access", "auto"),
      });
      const before = seat.requests.length;
      const again = await seat.run(seatCommand({ epoch: 2, commandId: seatId + "-2" }));
      assert.equal(again.coordinate, first.coordinate);
      assert.deepEqual(seat.requests.slice(before).map(request => request.tag), ["server.getConfig", "orchestration.launchThread"]);
    } finally {
      await seat.cleanup();
    }
  }
});

test("a seat whose thread cannot be lowered under a stricter ceiling is refused and reported", async () => {
  const threadId = seatThreadId(seatId);
  const seat = await fixture({
    lowerFails: true,
    policy: AUTO_POLICY,
    editorState: {
      projects: [], launches: new Map([[seatLaunchCommandId(seatId), threadId]]), branches: new Map([[threadId, title]]),
      modes: new Map([[threadId, "full-access"]]),
    },
  });
  try {
    const witness = await seat.run();
    assert.deepEqual({ stage: witness.stage, refusal: witness.refusal, coordinate: witness.coordinate },
      { stage: "refused", refusal: "editor-unready", coordinate: null });
    assert.equal(seat.modes.get(threadId), "full-access");
  } finally {
    await seat.cleanup();
  }
});
