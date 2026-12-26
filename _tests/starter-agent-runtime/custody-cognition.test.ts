import { afterEach, describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { resolveCapacity, type StarterCapacity } from "../../organization-integrations/starter-agent-runtime/catalogue";
import { cognitionFor, starterCognitionText } from "../../organization-integrations/starter-agent-runtime/conductor/cognition";
import { readCharge } from "../../organization-integrations/starter-agent-runtime/conductor/charge";
import { chargedCognition } from "../../organization-integrations/starter-agent-runtime/conductor/conductor";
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

  test("openrouter cognition speaks the messages shape at the openrouter face with the mapped model", async () => {
    const wire = mockAnthropic(() => anthropicMessage("ok", { model: "anthropic/claude-opus-5.5" }));
    const face = cognitionFor("openrouter", { anthropicFetch: wire.fetcher })!;
    const material = { provider_label: "openrouter", revision: "r1", credential: { OPENROUTER_API_KEY: "k" } };
    const answer = await face.think(turn, capacityOf({}), material);
    expect(answer.outcome).toBe("answered");
    const call = wire.calls[0]!;
    expect(call.url).toContain("openrouter.ai/api");
    expect(call.url).toContain("/v1/messages");
    expect(call.headers["x-api-key"] ?? call.headers["authorization"]).toContain("k");
    expect(call.body.model).toBe("anthropic/claude-opus-5.5");
    expect(call.body.max_tokens).toBeLessThanOrEqual(16000);
    expect(call.body.thinking).toBeUndefined();
    expect(call.body.output_config).toBeUndefined();
    expect(call.body.fallbacks).toBeUndefined();
  });

  test("openrouter wire-model override is sent verbatim and the provider-reported model is kept", async () => {
    const wire = mockAnthropic(() => anthropicMessage("ok", { model: "z-ai/glm-5.3:free" }));
    const face = cognitionFor("openrouter", { anthropicFetch: wire.fetcher, openrouterWireModel: "z-ai/glm-5.3:free" })!;
    const answer = await face.think(turn, capacityOf({}), { provider_label: "openrouter", revision: "r1", credential: { OPENROUTER_API_KEY: "k" } });
    expect(wire.calls[0]!.body.model).toBe("z-ai/glm-5.3:free");
    expect(answer).toEqual({ outcome: "answered", text: "ok", model: "z-ai/glm-5.3:free", consumption: { input_tokens: 1, output_tokens: 1 } });
  });

  test("the wire-model override does not touch the anthropic face", async () => {
    const anthropic = mockAnthropic(() => anthropicMessage("ok"));
    const face = cognitionFor("anthropic", { anthropicFetch: anthropic.fetcher, openrouterWireModel: "z-ai/glm-5.3:free" })!;
    await face.think(turn, capacityOf({}), { provider_label: "anthropic", revision: "r1", credential: { ANTHROPIC_API_KEY: "k" } });
    expect(anthropic.calls[0]!.body.model).toBe("claude-opus-5-5");
  });

  test("the charge carries STARTER_OPENROUTER_WIRE_MODEL to the openrouter wire", async () => {
    const required = { SDLC_PLATFORM_ADDRESS: "http://p", STARTER_RUNTIME: RUNTIME, STARTER_STANDING_CREDENTIAL_FILE: "/s", STARTER_INTERIOR_FILE: "/i" };
    const openrouterMaterial = { provider_label: "openrouter", revision: "r1", credential: { OPENROUTER_API_KEY: "k" } };
    const wire = mockAnthropic(() => anthropicMessage("ok"));
    const set = readCharge({ ...required, STARTER_OPENROUTER_WIRE_MODEL: "z-ai/glm-5.3:free" });
    if (!set.ok) throw new Error("charge refused");
    await chargedCognition(set.charge, { anthropicFetch: wire.fetcher })("openrouter")!.think(turn, capacityOf({}), openrouterMaterial);
    expect(wire.calls[0]!.body.model).toBe("z-ai/glm-5.3:free");
    const unset = readCharge(required);
    if (!unset.ok) throw new Error("charge refused");
    await chargedCognition(unset.charge, { anthropicFetch: wire.fetcher })("openrouter")!.think(turn, capacityOf({}), openrouterMaterial);
    expect(wire.calls[1]!.body.model).toBe("anthropic/claude-opus-5.5");
  });

  test("openrouter credential refusal is read as credential-refused", async () => {
    const wire = mockAnthropic(() => anthropicError(401, "authentication_error"));
    const face = cognitionFor("openrouter", { anthropicFetch: wire.fetcher })!;
    expect(await face.think(turn, capacityOf({}), { provider_label: "openrouter", revision: "r", credential: { OPENROUTER_API_KEY: "bad" } }))
      .toEqual({ outcome: "credential-refused" });
  });

  test("unknown provider label has no face", () => {
    expect(cognitionFor("nope")).toBeNull();
  });
});
