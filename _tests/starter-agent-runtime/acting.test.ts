import { afterEach, describe, expect, test } from "bun:test";
import { resolveCapacity, type StarterCapacity } from "../../organization-integrations/starter-agent-runtime/catalogue";
import { actTools } from "../../organization-integrations/starter-agent-runtime/conductor/acting";
import {
  ACT_ROUNDS_EXHAUSTED_NOTICE,
  ACT_ROUNDS_LIMIT,
  cognitionFor,
} from "../../organization-integrations/starter-agent-runtime/conductor/cognition";
import type { ReasoningTurn } from "../../organization-integrations/starter-agent-runtime/conductor/context";
import { anthropicMessage, anthropicToolUse, mockAnthropic, type AnthropicCall } from "./anthropic-mock";
import { ALL_ACTS, appendMessage, consoleMessage, envelopeFor, newWorld, startFakePlatform, type ActAnswer } from "./fake-platform";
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

type Content = Array<Record<string, unknown>>;
const lastExchange = (call: AnthropicCall) => {
  const messages = call.body.messages as { role: string; content: unknown }[];
  return messages[messages.length - 1]!;
};
const toolResults = (call: AnthropicCall) => lastExchange(call).content as Content;

async function actingWorld(
  respond: (call: AnthropicCall, served: number) => Response,
  handlers: Record<string, (args: Record<string, unknown>) => ActAnswer> = {},
  configure: (world: ReturnType<typeof newWorld>) => void = () => undefined,
) {
  const world = newWorld();
  world.disclosure = { provider_label: "openrouter", revision: "r1", material: { OPENROUTER_API_KEY: "k" }, withdrawn: false };
  world.envelopes.set("a1", envelopeFor(world.embodimentRefresh, { available_acts: acts }));
  for (const [name, handler] of Object.entries(handlers)) world.acts.set(name, handler);
  configure(world);
  const fake = startFakePlatform(world);
  cleanups.push(fake.stop);
  let served = 0;
  const wire = mockAnthropic((call) => respond(call, served++));
  const running = await runConductor(fake.address, world, await interiorFile(), {
    cognition: (label) => cognitionFor(label, { anthropicFetch: wire.fetcher }),
  });
  cleanups.push(running.stop);
  await until(() => of(fake.requests, "notification.deliver").length > 0);
  appendMessage(world, "t1", consoleMessage("t1", 0, "person-1", "what projects do we have?"));
  await until(() => of(fake.requests, "conversation.append").length === 1, 10_000);
  const thread = world.threads.get("t1")!;
  const reply = thread.messages[thread.messages.length - 1]!.content as { text: string };
  return { world, fake, wire, reply, running };
}

describe("act tools", () => {
  test("the act list becomes the model's tools, the conductor's own wakefulness excepted", () => {
    const { tools, acts: named } = actTools(acts);
    expect(tools.map((tool) => tool.name)).toEqual([
      "conversation_append",
      "conversation_history",
      "conversation_read",
      "notification_attach",
      "notification_filter_declare",
      "project_declare",
      "project_list",
    ]);
    const list = tools.find((tool) => tool.name === "project_list")!;
    expect(list.input_schema).toEqual(PROJECT_LIST_SCHEMA);
    expect(list.description).toBe("[read] Lists projects.");
    expect(tools.find((tool) => tool.name === "conversation_read")!.input_schema).toEqual({ type: "object" });
    expect(tools[tools.length - 1]!.cache_control).toEqual({ type: "ephemeral" });
    expect(tools.slice(0, -1).every((tool) => tool.cache_control === undefined)).toBe(true);
    expect(named.get("project_list")).toBe("project.list");
  });
});

describe("tool-use loop", () => {
  test("a tool call executes under the agent's credential and its result returns to the model", async () => {
    const { fake, wire, reply, world } = await actingWorld(
      (_call, served) => served === 0
        ? anthropicToolUse([{ id: "tu-1", name: "project_list", input: { limit: 5 } }])
        : anthropicMessage("You have two projects: acme and beta."),
      { project_list: () => ({ text: JSON.stringify({ projects: ["acme", "beta"] }) }) },
    );
    expect(wire.calls.length).toBe(2);
    const offered = (wire.calls[0]!.body.tools as { name: string; input_schema: unknown }[]);
    expect(offered.find((tool) => tool.name === "project_list")!.input_schema).toEqual(PROJECT_LIST_SCHEMA);
    expect(offered.some((tool) => tool.name === "notification_deliver")).toBe(false);
    const [act] = of(fake.requests, "act");
    expect((act!.body as { method: string; params: unknown }).method).toBe("tools/call");
    expect((act!.body as { params: unknown }).params).toEqual({ name: "project_list", arguments: { limit: 5 } });
    expect(world.accessChains.get(act!.bearer!)).toBe("embodiment");
    const echoed = (wire.calls[1]!.body.messages as { role: string; content: unknown }[]);
    expect(echoed[echoed.length - 2]!.role).toBe("assistant");
    expect(toolResults(wire.calls[1]!)).toEqual([
      { type: "tool_result", tool_use_id: "tu-1", content: JSON.stringify({ projects: ["acme", "beta"] }) },
    ]);
    expect(reply.text).toBe("You have two projects: acme and beta.");
  });

  test("a named refusal returns to the model as a tool result, not a fault", async () => {
    const refusal = JSON.stringify({ rejection_kind: "project_name_taken", message: "a project named acme exists" });
    const { fake, wire, reply } = await actingWorld(
      (_call, served) => served === 0
        ? anthropicToolUse([{ id: "tu-1", name: "project_declare", input: { name: "acme" } }])
        : anthropicMessage("That name is taken (project_name_taken)."),
      { project_declare: () => ({ text: refusal, isError: true }) },
    );
    expect(toolResults(wire.calls[1]!)).toEqual([{ type: "tool_result", tool_use_id: "tu-1", content: refusal, is_error: true }]);
    expect(reply.text).toBe("That name is taken (project_name_taken).");
    expect(attests(fake.requests, "faulted")).toEqual([]);
  });

  test("a protocol refusal answers the model with its name", async () => {
    const { wire } = await actingWorld(
      (_call, served) => served === 0
        ? anthropicToolUse([{ id: "tu-1", name: "project_list", input: {} }])
        : anthropicMessage("I could not list projects."),
      {},
      (world) => {
        world.actsAnswerJson = true;
      },
    );
    const [result] = toolResults(wire.calls[1]!);
    expect(result!.is_error).toBe(true);
    expect(JSON.parse(String(result!.content)).rejection_kind).toBe("act-call-refused");
  });

  test("an act outside the act list is not attempted and answers act-not-granted", async () => {
    const { fake, wire } = await actingWorld(
      (_call, served) => served === 0
        ? anthropicToolUse([{ id: "tu-1", name: "organization_dissolve", input: {} }])
        : anthropicMessage("I may not do that."),
    );
    expect(of(fake.requests, "act")).toEqual([]);
    const [result] = toolResults(wire.calls[1]!);
    expect(result!.is_error).toBe(true);
    expect(JSON.parse(String(result!.content)).rejection_kind).toBe("act-not-granted");
  });

  test("the loop is capped and ends with a graceful reply", async () => {
    const { fake, wire, reply } = await actingWorld(
      (_call, served) => anthropicToolUse([{ id: `tu-${served}`, name: "project_list", input: {} }]),
      { project_list: () => ({ text: "[]" }) },
    );
    expect(wire.calls.length).toBe(ACT_ROUNDS_LIMIT + 1);
    expect(of(fake.requests, "act").length).toBe(ACT_ROUNDS_LIMIT);
    expect(reply.text).toBe(ACT_ROUNDS_EXHAUSTED_NOTICE);
  });
});

describe("anthropic face", () => {
  const capacity = (): StarterCapacity => {
    const resolved = resolveCapacity({});
    if (!resolved.ok) throw new Error("capacity");
    return resolved.capacity;
  };
  const turn: ReasoningTurn = { system: "the charter", messages: [{ role: "user", text: "hi" }], includedFrontier: 1, lastUserText: "hi", messageCount: 1 };

  test("speaks the same loop with tools and sums consumption across rounds", async () => {
    const wire = mockAnthropic((call) => (call.body.messages as unknown[]).length === 1
      ? anthropicToolUse([{ id: "tu-1", name: "project_list", input: {} }], { text: "Looking." })
      : anthropicMessage("Done.", { usage: { input_tokens: 5, output_tokens: 7 } }));
    const performed: string[] = [];
    const face = cognitionFor("anthropic", { anthropicFetch: wire.fetcher })!;
    const answer = await face.think(turn, capacity(), { provider_label: "anthropic", revision: "r", credential: { ANTHROPIC_API_KEY: "k" } }, {
      tools: actTools(acts).tools,
      act: async (tool) => {
        performed.push(tool);
        return { text: "[]", refused: false };
      },
    });
    expect(performed).toEqual(["project_list"]);
    expect((wire.calls[0]!.body.tools as unknown[]).length).toBe(7);
    expect(wire.calls[1]!.body.thinking).toEqual({ type: "adaptive" });
    const echoed = (wire.calls[1]!.body.messages as { role: string; content: Content }[])[1]!;
    expect(echoed).toEqual({ role: "assistant", content: [{ type: "text", text: "Looking." }, { type: "tool_use", id: "tu-1", name: "project_list", input: {} }] });
    expect(answer).toEqual({ outcome: "answered", text: "Done.", model: "claude-opus-5-5", consumption: { input_tokens: 7, output_tokens: 10 } });
  });

  test("without acting the request carries no tools", async () => {
    const wire = mockAnthropic(() => anthropicMessage("ok"));
    await cognitionFor("anthropic", { anthropicFetch: wire.fetcher })!.think(turn, capacity(), { provider_label: "anthropic", revision: "r", credential: { ANTHROPIC_API_KEY: "k" } });
    expect(wire.calls[0]!.body.tools).toBeUndefined();
  });
});
