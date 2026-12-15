import { describe, expect, test } from "bun:test";
import { resolveCapacity } from "../../organization-integrations/starter-agent-runtime/catalogue";
import { actTools } from "../../organization-integrations/starter-agent-runtime/conductor/acting";
import {
  COGNITION_REQUEST_TIMEOUT_MS,
  cognitionFor,
  openConversation,
} from "../../organization-integrations/starter-agent-runtime/conductor/cognition";
import type { ReasoningTurn } from "../../organization-integrations/starter-agent-runtime/conductor/context";
import { PACING, retryDelayMs } from "../../organization-integrations/starter-agent-runtime/conductor/pacing";
import { anthropicError, anthropicMessage, anthropicToolUse, hangUntilAborted, mockAnthropic } from "./anthropic-mock";
import { ALL_ACTS } from "./fake-platform";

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
