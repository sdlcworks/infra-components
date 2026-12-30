import { afterEach, describe, expect, test } from "bun:test";
import {
  ACT_RESULT_CHARACTER_LIMIT,
  ActBridge,
  type Embody,
} from "../../organization-integrations/starter-agent-runtime/bridge/bridge";
import { projectActs } from "../../organization-integrations/starter-agent-runtime/bridge/projection";
import type { Expression } from "../../organization-integrations/starter-agent-runtime/harness/face";
import { callSurface, elect, FakeHarness, untilAborted, type RpcAnswer } from "./fake-harness";
import { AGENT_ID, ALL_ACTS, appendMessage, consoleMessage, envelopeFor, newWorld, startFakePlatform, type ActAnswer } from "./fake-platform";
import { attests, interiorFile, of, runConductor, until } from "./harness";

const PROJECT_LIST_SCHEMA = { type: "object", properties: { limit: { type: "integer" } }, additionalProperties: false };
const PROJECT_DECLARE_SCHEMA = { type: "object", properties: { name: { type: "string" } }, required: ["name"] };

const acts = [
  ...ALL_ACTS.map((name) => ({ name, description: name, kind: "write", admission: "whole" })),
  { name: "project.list", description: "Lists projects.", kind: "read", admission: "whole", input_schema: PROJECT_LIST_SCHEMA },
  { name: "project.declare", description: "Declares a project.", kind: "write", admission: "whole", input_schema: PROJECT_DECLARE_SCHEMA },
];

let cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
  cleanups = [];
});

async function startedBridge() {
  const logs: string[] = [];
  const bridge = await ActBridge.start({ port: 0, log: (line) => logs.push(line) });
  cleanups.push(() => bridge.stop());
  return { bridge, logs };
}

const unreached: Embody = async (act) => {
  throw new Error(`embodied ${act}`);
};

async function electingWorld(
  handlers: Record<string, (args: Record<string, unknown>) => ActAnswer>,
  reason: (harness: FakeHarness, signal: AbortSignal) => Promise<Expression>,
  configure: (world: ReturnType<typeof newWorld>) => void = () => undefined,
) {
  const world = newWorld();
  world.envelopes.set(AGENT_ID, envelopeFor(world.embodimentRefresh, { available_acts: acts }));
  for (const [name, handler] of Object.entries(handlers)) world.acts.set(name, handler);
  configure(world);
  const fake = startFakePlatform(world);
  cleanups.push(fake.stop);
  const harness: FakeHarness = new FakeHarness(({ signal }) => reason(harness, signal));
  const running = await runConductor(fake.address, world, await interiorFile(), { harness });
  cleanups.push(running.stop);
  await until(() => of(fake.requests, "notification.deliver").length > 0);
  appendMessage(world, "t1", consoleMessage("t1", 0, "person-1", "what projects do we have?"));
  return { world, fake, harness, running };
}

const answered: Expression = { outcome: "answered", text: "done", model: "m" };

describe("act projection", () => {
  test("lists exactly the projected acts, the steward's own wakefulness excepted", async () => {
    const { bridge } = await startedBridge();
    const surface = bridge.mount(AGENT_ID, acts, unreached);
    const initialized = await (await callSurface(surface, "initialize", { protocolVersion: "2025-03-26" })).json() as RpcAnswer;
    expect(initialized.result.protocolVersion).toBe("2025-03-26");
    expect(initialized.result.capabilities).toEqual({ tools: {} });
    const { result } = await (await callSurface(surface, "tools/list")).json() as RpcAnswer;
    expect(result.tools.map((tool: { name: string }) => tool.name)).toEqual([
      "conversation_append",
      "conversation_history",
      "conversation_read",
      "notification_attach",
      "notification_filter_declare",
      "project_declare",
      "project_list",
    ]);
    const tool = (name: string) => result.tools.find((candidate: { name: string }) => candidate.name === name);
    expect(tool("project_list")).toEqual({ name: "project_list", description: "[read] Lists projects.", inputSchema: PROJECT_LIST_SCHEMA });
    expect(tool("conversation_read").inputSchema).toEqual({ type: "object" });
  });

  test("an act whose name the wire cannot carry is omitted, and said once per mount", async () => {
    const long = { ...acts[0]!, name: `a.${"b".repeat(52)}` };
    const fitting = { ...acts[0]!, name: `a.${"b".repeat(51)}` };
    expect(projectActs([long, fitting])).toMatchObject({ omitted: [long.name], tools: [{ name: `a_${"b".repeat(51)}` }] });
    const { bridge, logs } = await startedBridge();
    const surface = bridge.mount(AGENT_ID, [long, fitting], unreached);
    await callSurface(surface, "tools/list");
    await callSurface(surface, "tools/list");
    expect(logs.filter((line) => line.includes(long.name)).length).toBe(1);
  });
});

describe("mounted surface", () => {
  test("a notification is accepted and a stream is not offered", async () => {
    const { bridge } = await startedBridge();
    const surface = bridge.mount(AGENT_ID, acts, unreached);
    const notified = await fetch(surface.url, {
      method: "POST",
      headers: surface.headers,
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    });
    expect(notified.status).toBe(202);
    expect((await fetch(surface.url, { headers: surface.headers })).status).toBe(405);
  });

  test("a tool outside the projection answers act-not-granted and reaches no platform", async () => {
    const { bridge } = await startedBridge();
    const surface = bridge.mount(AGENT_ID, acts, unreached);
    for (const tool of ["organization_dissolve", "notification_deliver"]) {
      const outcome = await elect(surface, tool, {});
      expect(outcome.isError).toBe(true);
      expect(JSON.parse(outcome.text).rejection_kind).toBe("act-not-granted");
    }
    expect(bridge.elections(AGENT_ID)).toBe(0);
  });

  test("another agent's bearer, or none, is 401 on this agent's path", async () => {
    const { bridge } = await startedBridge();
    const surface = bridge.mount(AGENT_ID, acts, unreached);
    const other = bridge.mount("a2", acts, unreached);
    expect((await callSurface(surface, "tools/list", {}, other.headers)).status).toBe(401);
    expect((await callSurface(surface, "tools/list", {}, {})).status).toBe(401);
    expect((await callSurface(surface, "tools/list")).status).toBe(200);
  });

  test("an unmounted agent's path is 404", async () => {
    const { bridge } = await startedBridge();
    const surface = bridge.mount(AGENT_ID, acts, unreached);
    bridge.unmount(AGENT_ID);
    expect((await callSurface(surface, "tools/list")).status).toBe(404);
  });

  test("an answer over 60000 characters is cut and marked [truncated]", async () => {
    const { bridge } = await startedBridge();
    const surface = bridge.mount(AGENT_ID, acts, async () => ({ text: "x".repeat(ACT_RESULT_CHARACTER_LIMIT + 1), refused: false }));
    const { text, isError } = await elect(surface, "project_list", {});
    expect(text).toBe(`${"x".repeat(60_000)}\n[truncated]`);
    expect(isError).toBe(false);
    expect(bridge.elections(AGENT_ID)).toBe(1);
  });
});

describe("embodied elections", () => {
  test("a call is embodied under the agent's credential and its answer returned", async () => {
    const outcomes: { text: string; isError: boolean }[] = [];
    const { world, fake } = await electingWorld(
      { project_list: () => ({ text: JSON.stringify({ projects: ["acme", "beta"] }) }) },
      async (harness) => {
        outcomes.push(await elect(harness.charges[0]!.surface, "project_list", { limit: 5 }));
        return answered;
      },
    );
    await until(() => of(fake.requests, "conversation.append").length === 1);
    expect(outcomes).toEqual([{ text: JSON.stringify({ projects: ["acme", "beta"] }), isError: false }]);
    const [act] = of(fake.requests, "act");
    expect((act!.body as { params: unknown }).params).toEqual({ name: "project_list", arguments: { limit: 5 } });
    expect(world.accessChains.get(act!.bearer!)).toBe("embodiment");
  });

  test("a named refusal is a tool result with isError and {rejection_kind, message}", async () => {
    const refusal = JSON.stringify({ rejection_kind: "project_name_taken", message: "a project named acme exists" });
    const outcomes: { text: string; isError: boolean }[] = [];
    const { fake } = await electingWorld(
      { project_declare: () => ({ text: refusal, isError: true }) },
      async (harness) => {
        const { surface } = harness.charges[0]!;
        outcomes.push(await elect(surface, "project_declare", { name: "acme" }), await elect(surface, "project_list", {}));
        return answered;
      },
    );
    await until(() => of(fake.requests, "conversation.append").length === 1);
    expect(outcomes[0]).toEqual({ text: refusal, isError: true });
    expect(outcomes[1]!.isError).toBe(true);
    expect(JSON.parse(outcomes[1]!.text)).toEqual({ rejection_kind: "act-call-refused", message: 'unknown tool "project_list"' });
    expect(attests(fake.requests, "faulted")).toEqual([]);
  });

  test("an election while nothing is being told answers act-not-granted", async () => {
    const { fake, harness } = await electingWorld({}, async () => answered);
    await until(() => of(fake.requests, "conversation.append").length === 1);
    const outcome = await elect(harness.charges[0]!.surface, "project_list", {});
    expect(JSON.parse(outcome.text).rejection_kind).toBe("act-not-granted");
    expect(of(fake.requests, "act")).toEqual([]);
  });

  test("an embodiment that learns of its end mid-call answers agent_terminal, and the run finishes", async () => {
    const outcomes: { text: string; isError: boolean }[] = [];
    const { fake, harness, running } = await electingWorld(
      {},
      async (harness, signal) => {
        outcomes.push(await elect(harness.charges[0]!.surface, "project_list", {}));
        return untilAborted(signal);
      },
      (world) => {
        world.actRefusal = { status: 409, kind: "agent_terminal" };
      },
    );
    await until(() => outcomes.length === 1);
    expect(outcomes[0]!.isError).toBe(true);
    expect(JSON.parse(outcomes[0]!.text).rejection_kind).toBe("agent_terminal");
    await until(() => running.store.read().agents[AGENT_ID] === undefined);
    expect(harness.retired).toEqual([AGENT_ID]);
    expect((await callSurface(harness.charges[0]!.surface, "tools/list")).status).toBe(404);
    const count = fake.requests.length;
    await Bun.sleep(300);
    expect(fake.requests.slice(count).filter((request) => request.intent !== "agent.conduction.pending")).toEqual([]);
    expect(of(fake.requests, "conversation.append")).toEqual([]);
  });
});
