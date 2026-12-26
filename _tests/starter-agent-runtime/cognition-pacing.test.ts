import { afterEach, describe, expect, test } from "bun:test";
import { resolveCapacity } from "../../organization-integrations/starter-agent-runtime/catalogue";
import { actTools } from "../../organization-integrations/starter-agent-runtime/conductor/acting";
import {
  COGNITION_REQUEST_TIMEOUT_MS,
  cognitionFor,
  openConversation,
  type Cognition,
} from "../../organization-integrations/starter-agent-runtime/conductor/cognition";
import { COGNITION_UNAVAILABLE_NOTICE } from "../../organization-integrations/starter-agent-runtime/conductor/conductor";
import type { ReasoningTurn } from "../../organization-integrations/starter-agent-runtime/conductor/context";
import { PACING, retryDelayMs, type Pacing } from "../../organization-integrations/starter-agent-runtime/conductor/pacing";
import { anthropicError, anthropicMessage, anthropicToolUse, hangUntilAborted, mockAnthropic, type AnthropicCall } from "./anthropic-mock";
import { ALL_ACTS, appendMessage, consoleMessage, envelopeFor, newWorld, startFakePlatform, type ActAnswer } from "./fake-platform";
import { interiorFile, of, runConductor, until } from "./harness";

const PROJECT_LIST_SCHEMA = { type: "object", properties: { limit: { type: "integer" } }, additionalProperties: false };
const PROJECT_DECLARE_SCHEMA = { type: "object", properties: { name: { type: "string" } }, required: ["name"] };

const acts = [
  ...ALL_ACTS.map((name) => ({ name, description: name, kind: "write", admission: "whole" })),
  { name: "project.list", description: "Lists projects.", kind: "read", admission: "whole", input_schema: PROJECT_LIST_SCHEMA },
  { name: "project.declare", description: "Declares a project.", kind: "write", admission: "whole", input_schema: PROJECT_DECLARE_SCHEMA },
];

const resolved = resolveCapacity({});
if (!resolved.ok) throw new Error("capacity");
const capacity = resolved.capacity;
const turn: ReasoningTurn = { system: "the charter", messages: [{ role: "user", text: "hi" }], includedFrontier: 1, lastUserText: "hi", messageCount: 1 };
const material = { provider_label: "openrouter", revision: "r1", credential: { OPENROUTER_API_KEY: "k" } };

describe("cognition face pacing", () => {
  test("the pacing constants are named and bounded", () => {
    expect(PACING).toEqual({ turnBudgetMs: 300_000, failedCallLimit: 5, retryInitialMs: 2_000, retryCeilingMs: 20_000, deliveryBackoffInitialMs: 1_000, deliveryBackoffCeilingMs: 30_000 });
    expect(COGNITION_REQUEST_TIMEOUT_MS).toBe(90_000);
    expect(retryDelayMs(1, PACING, () => 0)).toBe(2_000);
    expect(retryDelayMs(1, PACING, () => 1)).toBe(1_000);
    expect(retryDelayMs(4, PACING, () => 0)).toBe(16_000);
    expect(retryDelayMs(9, PACING, () => 0)).toBe(20_000);
  });

  test("one failed provider call is one HTTP call", async () => {
    const wire = mockAnthropic(() => anthropicError(529, "overloaded_error"));
    const answer = await cognitionFor("openrouter", { anthropicFetch: wire.fetcher })!.think(turn, capacity, material);
    expect(answer.outcome).toBe("unavailable");
    expect(wire.calls.length).toBe(1);
  });

  test("the request timeout bounds a hanging provider", async () => {
    const wire = mockAnthropic((_call, init) => hangUntilAborted(init?.signal));
    const began = Date.now();
    const answer = await cognitionFor("openrouter", { anthropicFetch: wire.fetcher, requestTimeoutMs: 100 })!.think(turn, capacity, material);
    expect(answer.outcome).toBe("unavailable");
    expect(wire.calls.length).toBe(1);
    expect(Date.now() - began).toBeLessThan(2_000);
  });

  test("an aborted signal ends the in-flight round as unavailable", async () => {
    const wire = mockAnthropic((_call, init) => hangUntilAborted(init?.signal));
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 50);
    const answer = await cognitionFor("openrouter", { anthropicFetch: wire.fetcher })!.think(turn, capacity, material, undefined, { signal: controller.signal });
    expect(answer.outcome).toBe("unavailable");
  });

  test("a failed round resumes from the conversation without re-embodying acts", async () => {
    const script = [
      () => anthropicToolUse([{ id: "tu-1", name: "project_list", input: {} }]),
      () => anthropicError(529, "overloaded_error"),
      () => anthropicMessage("Done."),
    ];
    let served = 0;
    const wire = mockAnthropic(() => script[served++]!());
    const performed: string[] = [];
    const acting = { tools: actTools(acts).tools, act: async (tool: string) => { performed.push(tool); return { text: "[]", refused: false }; } };
    const face = cognitionFor("openrouter", { anthropicFetch: wire.fetcher })!;
    const conversation = openConversation(turn);
    const first = await face.think(turn, capacity, material, acting, { conversation });
    expect(first.outcome).toBe("unavailable");
    expect(conversation.rounds).toBe(1);
    expect(conversation.exchanges.length).toBe(3);
    const second = await face.think(turn, capacity, material, acting, { conversation });
    expect(performed).toEqual(["project_list"]);
    expect(wire.calls.length).toBe(3);
    expect(wire.calls[2]!.body.messages).toEqual(wire.calls[1]!.body.messages);
    expect(second).toEqual({ outcome: "answered", text: "Done.", model: "claude-opus-5-5", consumption: { input_tokens: 3, output_tokens: 4 } });
  });
});

let cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
  cleanups = [];
});

const FAST: Partial<Pacing> = { retryInitialMs: 10, retryCeilingMs: 20 };

async function actingTurn(
  respond: (call: AnthropicCall, served: number, init?: RequestInit) => Response | Promise<Response>,
  handlers: Record<string, (args: Record<string, unknown>) => ActAnswer>,
  pacing: Partial<Pacing>,
) {
  const world = newWorld();
  world.disclosure = { provider_label: "openrouter", revision: "r1", material: { OPENROUTER_API_KEY: "k" }, withdrawn: false };
  world.envelopes.set("a1", envelopeFor(world.embodimentRefresh, { available_acts: acts }));
  for (const [name, handler] of Object.entries(handlers)) world.acts.set(name, handler);
  const fake = startFakePlatform(world);
  cleanups.push(fake.stop);
  let served = 0;
  const wire = mockAnthropic((call, init) => respond(call, served++, init));
  const running = await runConductor(fake.address, world, await interiorFile(), {
    cognition: (label) => cognitionFor(label, { anthropicFetch: wire.fetcher }),
    pacing,
  });
  cleanups.push(running.stop);
  await until(() => of(fake.requests, "notification.deliver").length > 0);
  appendMessage(world, "t1", consoleMessage("t1", 0, "person-1", "what projects do we have?"));
  await until(() => of(fake.requests, "conversation.append").length === 1, 10_000);
  const thread = world.threads.get("t1")!;
  const reply = thread.messages[thread.messages.length - 1]!.content as { text: string };
  return { fake, wire, reply };
}

describe("conductor retry schedule", () => {
  test("a provider failure after an embodied act retries only the failed round", async () => {
    const { fake, wire, reply } = await actingTurn((_c, served) =>
      served === 0 ? anthropicToolUse([{ id: "tu-1", name: "project_list", input: {} }])
      : served === 1 ? anthropicError(529, "overloaded_error")
      : anthropicMessage("No projects yet."),
      { project_list: () => ({ text: "[]" }) }, FAST);
    expect(of(fake.requests, "act").length).toBe(1);
    expect(wire.calls.length).toBe(3);
    expect(wire.calls[2]!.body.messages).toEqual(wire.calls[1]!.body.messages);
    expect(reply.text).toBe("No projects yet.");
  });

  test("a credential refusal after an embodied act resumes the same conversation", async () => {
    const { fake, wire, reply } = await actingTurn((_c, served) =>
      served === 0 ? anthropicToolUse([{ id: "tu-1", name: "project_list", input: {} }])
      : served === 1 ? anthropicError(401, "authentication_error")
      : anthropicMessage("Still here."),
      { project_list: () => ({ text: "[]" }) }, FAST);
    expect(of(fake.requests, "act").length).toBe(1);
    expect(of(fake.requests, "agent.custody.disclose").length).toBe(2);
    expect(wire.calls[2]!.body.messages).toEqual(wire.calls[1]!.body.messages);
    expect(reply.text).toBe("Still here.");
  });

  test("an always-failing provider concludes with the notice after the failed-call limit", async () => {
    const { wire, reply } = await actingTurn(() => anthropicError(529, "overloaded_error"), {}, FAST);
    expect(wire.calls.length).toBe(PACING.failedCallLimit);
    expect(reply.text).toBe(COGNITION_UNAVAILABLE_NOTICE);
  });

  test("a degraded turn concludes within the turn budget", async () => {
    let firstCallAt = 0;
    const { wire, reply } = await actingTurn((_c, served, init) => {
      if (served === 0) { firstCallAt = Date.now(); return anthropicError(529, "overloaded_error"); }
      return hangUntilAborted(init?.signal);
    }, {}, { ...FAST, turnBudgetMs: 400 });
    expect(reply.text).toBe(COGNITION_UNAVAILABLE_NOTICE);
    expect(wire.calls.length).toBe(2);
    expect(Date.now() - firstCallAt).toBeLessThan(2_500);
  });

  test("a healthy turn is never held to the budget", async () => {
    const seen: (AbortSignal | undefined)[] = [];
    const slow: Cognition = {
      think: async (_t, _c, _m, _a, options) => {
        seen.push(options?.signal);
        await Bun.sleep(300);
        return { outcome: "answered", text: "slow but sound", model: "stub" };
      },
    };
    const world = newWorld();
    const fake = startFakePlatform(world);
    cleanups.push(fake.stop);
    const running = await runConductor(fake.address, world, await interiorFile(), { cognition: () => slow, pacing: { ...FAST, turnBudgetMs: 100 } });
    cleanups.push(running.stop);
    await until(() => of(fake.requests, "notification.deliver").length > 0);
    appendMessage(world, "t1", consoleMessage("t1", 0, "person-1", "hello"));
    await until(() => of(fake.requests, "conversation.append").length === 1, 10_000);
    const thread = world.threads.get("t1")!;
    const reply = thread.messages[thread.messages.length - 1]!.content as { text: string };
    expect(reply.text).toBe("slow but sound");
    expect(seen).toEqual([undefined]);
  });
});
