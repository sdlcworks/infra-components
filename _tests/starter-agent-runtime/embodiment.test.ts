import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { resolveCapacity } from "../../organization-integrations/starter-agent-runtime/catalogue";
import { readConsumption } from "../../organization-integrations/starter-agent-runtime/harness/consumption";
import { SealedHarness, type HarnessLimits } from "../../organization-integrations/starter-agent-runtime/harness/embodiment";
import type { Expression, Material, Telling } from "../../organization-integrations/starter-agent-runtime/harness/face";
import { startStarterCognition } from "../../organization-integrations/starter-agent-runtime/harness/starter-cognition";
import { answering, startFakeControl, type Conduct, type Ending } from "./fake-control";
import { until } from "./harness";

let cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
  cleanups = [];
});

const resolved = resolveCapacity({ effort: "high" });
if (!resolved.ok) throw new Error("capacity");
const { capacity } = resolved;
const material: Material = { provider_label: "anthropic", revision: "r1", credential: { ANTHROPIC_API_KEY: "secret-lease" } };
const surface = { url: "http://127.0.0.1:3774/acts/a1", headers: { Authorization: "Bearer mounted" } };
const FAST: Partial<HarnessLimits> = { snapshotPollMs: 10, seedingRetryMs: 10, establishBackoffMs: 10 };
const never = new Promise<Ending>(() => undefined);

async function sealed(conduct: Conduct, limits: Partial<HarnessLimits> = {}) {
  const root = await mkdtemp(path.join(tmpdir(), "sealed-harness-"));
  const home = path.join(root, "home");
  const work = path.join(root, "work");
  const control = startFakeControl(home, conduct);
  const logs: string[] = [];
  const harness = new SealedHarness({
    executable: "", searchPath: "", home, work, port: 0,
    starterCognitionUrl: "http://127.0.0.1:1",
    log: (line) => logs.push(line),
    limits: { ...FAST, ...limits },
    server: control.seat,
  });
  await harness.start();
  cleanups.push(control.stop, () => harness.stop());
  const charge = (agentId = "a1") => harness.charge({ agentId, charter: `charter of ${agentId}`, surface });
  const converse = (telling: Partial<Telling> = {}, signal = new AbortController().signal, agentId = "a1"): Promise<Expression> =>
    harness.converse(agentId, material, capacity, { key: `told-to-${agentId}`, text: "told", ...telling }, signal);
  const instances = () => Object.keys(control.settings().providerInstances);
  return { harness, control, home, work, logs, charge, converse, instances };
}

async function sessionFile(home: string, lines: unknown[]): Promise<void> {
  const directory = path.join(home, "agents", "a1", "config", "projects", "p");
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, "s.jsonl"), lines.map((line) => typeof line === "string" ? line : JSON.stringify(line)).join("\n"));
}
const spoken = (id: string, usage: Record<string, number>, stop_reason = "end_turn") =>
  ({ type: "assistant", message: { id, usage: { input_tokens: 0, output_tokens: 0, ...usage }, stop_reason } });

describe("charge and retirement", () => {
  test("charge creates project and thread under the agent's own id; 'already exists' is accepted", async () => {
    const { control, home, work, logs, charge } = await sealed(() => answering("ok"));
    control.projects.add("a1");
    control.threads.set("a1", { runs: [], turnItems: [] });
    await charge();
    expect(control.of("project.create")[0]).toMatchObject({ projectId: "a1", workspaceRoot: path.join(work, "a1") });
    expect(control.of("thread.create")[0]).toMatchObject({
      threadId: "a1", projectId: "a1", runtimeMode: "approval-required", interactionMode: "default", branch: null, worktreePath: null,
    });
    expect(logs).toEqual([]);
    expect(await readFile(path.join(home, "agents/a1/charter.md"), "utf8")).toBe("charter of a1");
    const { permissions } = JSON.parse(await readFile(path.join(home, "agents/a1/permissions.json"), "utf8"));
    expect(permissions.allow).toEqual(["mcp__acts", "Edit(./**)"]);
    expect(permissions.deny).toContain(`Read(/${home}/**)`);
    expect(control.settings()).toMatchObject({
      continueThreadsAfterServerUpdate: false,
      providerInstances: { claudeAgent: { enabled: false } },
      projectSettingsOverrides: { a1: { mcpServers: { acts: { enabled: true, transport: { type: "http", url: surface.url, headers: [{ name: "Authorization", value: "Bearer mounted" }] } } } } },
    });
  });

  test("retirement leaves neither thread, surface nor files of the agent", async () => {
    const { harness, control, home, work, charge } = await sealed(() => answering("ok"));
    await charge();
    await harness.retire("a1");
    expect(control.projects.size).toBe(0);
    expect(control.settings().projectSettingsOverrides).toEqual({});
    expect(existsSync(path.join(work, "a1")) || existsSync(path.join(home, "agents/a1"))).toBe(false);
  });
});

describe("a telling", () => {
  test("is dispatched in fresh context, by the seeded instance, with the elected effort", async () => {
    const { control, charge, converse } = await sealed(() => ({ status: "completed", said: ["thinking aloud", "the answer"] }));
    await charge();
    expect(await converse()).toEqual({ outcome: "answered", text: "the answer", model: "claude-opus-5-5" });
    const [dispatched] = control.of("message.dispatch");
    expect(dispatched).toMatchObject({
      threadId: "a1", text: "told", attachments: [], createdBy: "user", creationSource: "web", freshContext: true,
      dispatchMode: { type: "queue_after_active" },
      modelSelection: { model: "claude-opus-5-5", options: [{ id: "effort", value: "high" }] },
    });
    expect(dispatched!.modelSelection.instanceId).toStartWith("agent-a1-");
  });

  test("dispatch waits out a seeding that is not live yet, reusing one commandId", async () => {
    const { control, charge, converse } = await sealed(() => answering("ok"));
    await charge();
    control.state.notLiveFor = 3;
    expect((await converse()).outcome).toBe("answered");
    const dispatches = control.of("message.dispatch");
    expect(dispatches.length).toBe(4);
    expect(new Set(dispatches.map(({ commandId, messageId }) => `${commandId}|${messageId}`)).size).toBe(1);
  });

  test("a seeding that never goes live is unavailable, not a wait without end", async () => {
    const { control, charge, converse, instances } = await sealed(() => answering("ok"), { seedingPatienceMs: 50 });
    await charge();
    control.state.notLiveFor = Number.POSITIVE_INFINITY;
    expect((await converse()).outcome).toBe("unavailable");
    expect(instances()).toEqual(["claudeAgent"]);
  });

  test("the same telling told again returns the completed run without a second dispatch taking effect", async () => {
    const { control, charge, converse } = await sealed((_command, count) => answering(`answer ${count}`));
    await charge();
    await converse();
    expect(await converse()).toMatchObject({ outcome: "answered", text: "answer 1" });
    expect(control.threads.get("a1")!.runs.length).toBe(1);
  });

  test("a telling whose earlier run failed gets a new ordinal", async () => {
    const { control, charge, converse } = await sealed((_command, count) =>
      count === 1 ? { status: "failed", failure: { code: "api_error_401", message: "no" } } : answering("second"));
    await charge();
    expect(await converse()).toEqual({ outcome: "credential-refused" });
    expect(await converse()).toMatchObject({ outcome: "answered", text: "second" });
    const [first, second] = control.of("message.dispatch");
    expect(second!.commandId).not.toBe(first!.commandId);
    expect(second!.messageId).not.toBe(first!.messageId);
  });

  test("a failed run's assistant text is never the expression", async () => {
    const said = ["Not logged in · Please run /login"];
    const endings: Ending[] = [
      { status: "failed", said, failure: { code: "api_error_401", message: "no" } },
      { status: "failed", said, failure: { code: "api_error_403", message: "no" } },
      { status: "failed", said, failure: { code: "api_error_529", message: "overloaded" } },
      { status: "cancelled", said },
      { status: "completed" },
    ];
    const { charge, converse } = await sealed((_command, count) => endings[count - 1]!);
    await charge();
    const expressions: Expression[] = [];
    for (const key of endings.keys()) expressions.push(await converse({ key: `k${key}` }));
    expect(expressions.map(({ outcome }) => outcome)).toEqual(["credential-refused", "credential-refused", "unavailable", "unavailable", "unavailable"]);
    expect(expressions[2]).toEqual({ outcome: "unavailable", detail: "overloaded" });
    expect(JSON.stringify(expressions)).not.toContain("/login");
  });

  test("a failure the driver's account names a refusal is refused-by-model", async () => {
    const { home, charge, converse } = await sealed(async () => {
      await sessionFile(home, [spoken("m1", {}, "refusal")]);
      return { status: "failed", said: ["partial"], failure: { code: "api_error", message: "can't help" } };
    });
    await charge();
    expect(await converse()).toEqual({ outcome: "refused-by-model" });
  });

  test("the instance is removed after answer, failure and abort alike", async () => {
    const seen: string[][] = [];
    const endings: (Ending | Promise<Ending>)[] = [answering("ok"), { status: "failed" }, never];
    const { charge, converse, instances, control } = await sealed((_command, count) => {
      seen.push(instances());
      return endings[count - 1]!;
    });
    await charge();
    const controller = new AbortController();
    for (const key of ["k1", "k2", "k3"]) {
      const expression = converse({ key }, controller.signal);
      if (key === "k3") {
        await until(() => control.threads.get("a1")!.runs.length === 3);
        controller.abort();
      }
      await expression;
      expect(instances()).toEqual(["claudeAgent"]);
      expect(JSON.stringify(control.settings())).not.toContain("secret-lease");
    }
    expect(seen.map((names) => names.length)).toEqual([2, 2, 2]);
  });

  test("abort interrupts the run and expresses stopped", async () => {
    const { control, charge, converse } = await sealed(() => never);
    await charge();
    const controller = new AbortController();
    const expression = converse({}, controller.signal);
    await until(() => control.threads.get("a1")!.runs.length === 1);
    controller.abort();
    expect(await expression).toEqual({ outcome: "stopped" });
    expect(control.of("run.interrupt")).toMatchObject([{ threadId: "a1", runId: "run-1" }]);
  });

  test("the ceiling interrupts and expresses unavailable", async () => {
    const { control, charge, converse } = await sealed(() => never, { tellingCeilingMs: 150 });
    await charge();
    expect((await converse()).outcome).toBe("unavailable");
    expect(control.of("run.interrupt").length).toBe(1);
  });

  test("a fifth telling waits for a slot", async () => {
    const release: ((ending: Ending) => void)[] = [];
    const { control, charge, converse } = await sealed(() => new Promise((resolve) => release.push(resolve)));
    const agents = ["a1", "a2", "a3", "a4", "a5"];
    for (const agent of agents) await charge(agent);
    const expressions = agents.map((agent) => converse({}, undefined, agent));
    await until(() => release.length === 4);
    await Bun.sleep(100);
    expect(control.of("message.dispatch").length).toBe(4);
    release[0]!(answering("done"));
    await until(() => release.length === 5);
    for (const settle of release) settle(answering("done"));
    expect((await Promise.all(expressions)).map(({ outcome }) => outcome)).toEqual(agents.map(() => "answered"));
  });

  test("a telling abandoned while waiting for a slot is stopped and takes none", async () => {
    const { control, charge, converse } = await sealed(() => never, { tellingConcurrency: 1 });
    for (const agent of ["a1", "a2"]) await charge(agent);
    const first = new AbortController();
    const running = converse({}, first.signal);
    const second = new AbortController();
    const waiting = converse({}, second.signal, "a2");
    second.abort();
    expect(await waiting).toEqual({ outcome: "stopped" });
    first.abort();
    await running;
    expect(control.of("message.dispatch").every(({ threadId }) => threadId === "a1")).toBe(true);
  });

  test("a file left in the workspace is gone at the next telling", async () => {
    const found: string[][] = [];
    const { home, work, charge, converse } = await sealed(async () => {
      found.push((await readdir(path.join(work, "a1"))).sort());
      await writeFile(path.join(work, "a1", "note.txt"), "from an earlier conversation");
      await sessionFile(home, [spoken("m1", { input_tokens: 1 })]);
      return answering("ok");
    });
    await charge();
    await converse({ key: "k1", transcript: "{}\n" });
    await converse({ key: "k2" });
    expect(found).toEqual([["conversation.jsonl"], []]);
  });

  test("consumption sums distinct messages; an unreadable account is undefined", async () => {
    const { home, charge, converse } = await sealed(async (_command, count) => {
      await sessionFile(home, count === 1
        ? [
          { type: "user", message: { role: "user" } },
          spoken("m1", { input_tokens: 3, cache_creation_input_tokens: 5, cache_read_input_tokens: 7, output_tokens: 1 }),
          spoken("m1", { input_tokens: 3, cache_creation_input_tokens: 5, cache_read_input_tokens: 7, output_tokens: 4 }),
          spoken("m2", { input_tokens: 10, output_tokens: 6 }),
        ]
        : [spoken("m1", { input_tokens: 3 }), "{\"type\":\"assist"]);
      return answering("ok");
    });
    await charge();
    expect(await converse({ key: "k1" })).toMatchObject({ consumption: { input_tokens: 25, output_tokens: 10 } });
    const unreadable = await converse({ key: "k2" });
    expect(unreadable.outcome).toBe("answered");
    expect("consumption" in unreadable).toBe(false);
    expect(await readConsumption(path.join(home, "nowhere"))).toBeUndefined();
  });
});

describe("establishment", () => {
  test("a lost server is established again, its home empty, and charged threads are re-created", async () => {
    let ending: Ending | Promise<Ending> = never;
    const { harness, control, home, charge, converse } = await sealed(() => ending);
    await charge();
    await writeFile(path.join(home, "residue"), "x");
    const cut = converse();
    await until(() => control.threads.get("a1")!.runs.length === 1);
    ending = answering("after");
    control.lose();
    expect((await cut).outcome).toBe("unavailable");
    await until(() => control.threads.has("a1"));
    expect(control.state.established).toBe(2);
    expect(existsSync(path.join(home, "residue"))).toBe(false);
    expect(await harness.healthy()).toBe(true);
    expect(await converse()).toMatchObject({ outcome: "answered", text: "after" });
  });

  test("a grown home is re-established only when no telling runs", async () => {
    const release: ((ending: Ending) => void)[] = [];
    const { control, home, charge, converse } = await sealed(() => new Promise((resolve) => release.push(resolve)), { homeByteLimit: 50_000 });
    await charge("a1");
    await charge("a2");
    const first = converse({}, undefined, "a1");
    const second = converse({}, undefined, "a2");
    await until(() => release.length === 2);
    await writeFile(path.join(home, "grown"), "x".repeat(60_000));
    release[0]!(answering("one"));
    await Promise.race([first, second]);
    await Bun.sleep(100);
    expect(control.state.established).toBe(1);
    release[1]!(answering("two"));
    await Promise.all([first, second]);
    await until(() => control.state.established === 2);
    expect(existsSync(path.join(home, "grown"))).toBe(false);
  });
});

describe("starter cognition", () => {
  test("answers today's echo from the telling's lines, streamed or whole", async () => {
    const starter = startStarterCognition(0);
    cleanups.push(starter.stop);
    const ask = (stream: boolean) => fetch(`${starter.url}/v1/messages`, {
      method: "POST",
      body: JSON.stringify({
        stream,
        messages: [{ role: "user", content: [{ type: "text", text: "preface\n\n{\"from\":\"member\",\"text\":\"a\"}\n{\"from\":\"member\",\"text\":\"what is up?\"}" }] }],
      }),
    });
    const echo = 'Starter runtime here. I read 2 message(s) in this thread; the latest says: "what is up?"';
    expect((await (await ask(false)).json() as { content: { text: string }[] }).content[0]!.text).toBe(echo);
    expect(await (await ask(true)).text()).toContain(JSON.stringify(echo));
  });
});
