import { afterEach, describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { resolveCapacity, type StarterCapacity } from "../../organization-integrations/starter-agent-runtime/catalogue";
import { cognitionFor, starterCognitionText } from "../../organization-integrations/starter-agent-runtime/conductor/cognition";
import type { ReasoningTurn } from "../../organization-integrations/starter-agent-runtime/conductor/context";
import { anthropicError, anthropicMessage, mockAnthropic } from "./anthropic-mock";
import { AGENT_ID, appendMessage, consoleMessage, newWorld, RUNTIME, startFakePlatform } from "./fake-platform";
import { interiorFile, of, runConductor, until } from "./harness";

const capacityOf = (configuration: unknown): StarterCapacity => {
  const resolved = resolveCapacity(configuration);
  if (!resolved.ok) throw new Error("capacity");
  return resolved.capacity;
};
const turn: ReasoningTurn = {
  system: "the charter",
  messages: [{ role: "user", text: "hello" }],
  includedFrontier: 1,
  lastUserText: "hello",
  messageCount: 1,
};

let cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
  cleanups = [];
});

async function anthropicWorld() {
  const world = newWorld();
  world.disclosure = { provider_label: "anthropic", revision: "r1", material: { ANTHROPIC_API_KEY: "secret-material-r1" }, withdrawn: false };
  const fake = startFakePlatform(world);
  cleanups.push(fake.stop);
  return { world, fake, file: await interiorFile() };
}

describe("custody disclosure and cognition", () => {
  test("disclose is act-scoped under the standing credential and witnessed", async () => {
    const world = newWorld();
    const fake = startFakePlatform(world);
    cleanups.push(fake.stop);
    const running = await runConductor(fake.address, world, await interiorFile());
    cleanups.push(running.stop);
    await until(() => of(fake.requests, "notification.deliver").length > 0);
    appendMessage(world, "t1", consoleMessage("t1", 0, "person-1", "hi"));
    await until(() => of(fake.requests, "conversation.append").length === 1);
    const disclose = of(fake.requests, "agent.custody.disclose")[0]!;
    expect(disclose.body).toEqual({ runtime: RUNTIME, agent_id: AGENT_ID });
    expect(world.accessChains.get(disclose.bearer!)).toBe("standing");
  });

  test("rotation is picked up at redisclosure", async () => {
    const { world, fake, file } = await anthropicWorld();
    let served = 0;
    const anthropic = mockAnthropic(() => {
      served += 1;
      if (served === 1) {
        world.disclosure.revision = "r2";
        world.disclosure.material = { ANTHROPIC_API_KEY: "secret-material-r2" };
        return anthropicError(401, "authentication_error");
      }
      return anthropicMessage("rotated answer");
    });
    const running = await runConductor(fake.address, world, file, {
      cognition: (label) => cognitionFor(label, { anthropicFetch: anthropic.fetcher }),
    });
    cleanups.push(running.stop);
    await until(() => of(fake.requests, "notification.deliver").length > 0);
    appendMessage(world, "t1", consoleMessage("t1", 0, "person-1", "hi"));
    await until(() => of(fake.requests, "conversation.append").length === 1);
    expect(of(fake.requests, "agent.custody.disclose").length).toBe(2);
    expect(anthropic.calls[0]!.headers.authorization).toBe("Bearer secret-material-r1");
    expect(anthropic.calls[anthropic.calls.length - 1]!.headers.authorization).toBe("Bearer secret-material-r2");
  });

  test("material never reaches disk or logs", async () => {
    const { world, fake, file } = await anthropicWorld();
    const anthropic = mockAnthropic(() => anthropicMessage("answer"));
    const running = await runConductor(fake.address, world, file, {
      cognition: (label) => cognitionFor(label, { anthropicFetch: anthropic.fetcher }),
    });
    cleanups.push(running.stop);
    await until(() => of(fake.requests, "notification.deliver").length > 0);
    appendMessage(world, "t1", consoleMessage("t1", 0, "person-1", "hi"));
    await until(() => of(fake.requests, "conversation.append").length === 1);
    await running.stop();
    expect(await readFile(file, "utf8")).not.toContain("secret-material");
    expect(running.logs.join("\n")).not.toContain("secret-material");
  });

  test("starter cognition is deterministic and credential-free", async () => {
    const answer = await cognitionFor("starter")!.think(turn, capacityOf({}), { provider_label: "starter", revision: "r", credential: null });
    expect(answer).toEqual({ outcome: "answered", text: starterCognitionText(turn), model: "starter" });
  });

  test("anthropic request carries the elected capacity", async () => {
    const anthropic = mockAnthropic(() => anthropicMessage("ok"));
    const face = cognitionFor("anthropic", { anthropicFetch: anthropic.fetcher })!;
    const material = { provider_label: "anthropic", revision: "r1", credential: { ANTHROPIC_API_KEY: "k" } };
    await face.think(turn, capacityOf({}), material);
    const body = anthropic.calls[0]!.body;
    expect(body.model).toBe("claude-opus-5-5");
    expect(body.max_tokens).toBe(16000);
    expect(body.system).toBe("the charter");
    expect(body.thinking).toEqual({ type: "adaptive" });
    expect(body.output_config).toEqual({ effort: "medium" });
    expect(body.fallbacks).toBe("default");
    expect(anthropic.calls[0]!.headers["anthropic-beta"]).toContain("server-side-fallback-2026-07-01");
    for (const sampling of ["temperature", "top_p", "top_k"]) expect(body[sampling]).toBeUndefined();
    await face.think(turn, capacityOf({ model: "claude-haiku-5-5" }), material);
    expect(anthropic.calls[1]!.body.fallbacks).toBeUndefined();
  });

  test("model refusal is not read as content", async () => {
    const anthropic = mockAnthropic(() => anthropicMessage("partial", { stop_reason: "refusal" }));
    const face = cognitionFor("anthropic", { anthropicFetch: anthropic.fetcher })!;
    expect(await face.think(turn, capacityOf({}), { provider_label: "anthropic", revision: "r", credential: { ANTHROPIC_API_KEY: "k" } }))
      .toEqual({ outcome: "refused-by-model" });
  });

  test("unknown provider label has no face", () => {
    expect(cognitionFor("openrouter")).toBeNull();
  });
});
