import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { loadDiscordProvider, resetCaptured } from "./load-discord-guild";

const originalFetch = globalThis.fetch;
const calls: Array<{ url: string; headers: Headers }> = [];

beforeEach(resetCaptured);

afterEach(() => {
  globalThis.fetch = originalFetch;
  calls.length = 0;
});

async function loadProvider(queue: Array<Response | Error> = []) {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), headers: new Headers(init?.headers) });
    const response = queue.shift();
    if (response === undefined) throw new Error("fetch must not be called");
    if (response instanceof Error) throw response;
    return response;
  }) as typeof fetch;
  return (await loadDiscordProvider()).default;
}

const capabilities = [
  "guild-role-stewardship",
  "guild-membership-stewardship",
] as const;

const botResponse = () => new Response(JSON.stringify({ id: "123456789012345678" }), {
  status: 200,
  headers: { "content-type": "application/json" },
});

describe("discord provider declaration", () => {
  test("declares exactly the two guild abilities", async () => {
    const declaration = await loadProvider();
    expect(declaration.label).toBe("discord");
    expect([...declaration.declaredCapabilities].sort()).toEqual([...capabilities].sort());
    expect(Object.keys(declaration.credentialElements)).toEqual(["DISCORD_BOT_TOKEN"]);
    expect(declaration.credentialElements.DISCORD_BOT_TOKEN).toMatchObject({
      required: true,
      confidential: true,
    });
  });

  test("initializes by authenticating and observing the acting presence", async () => {
    const declaration = await loadProvider([botResponse()]);
    await expect(declaration.initialize({
      DISCORD_BOT_TOKEN: "secret-token",
      EXTRA: "carried",
    }, { client: null })).resolves.toEqual({
      outcome: "initialized",
      world: {
        DISCORD_BOT_TOKEN: "secret-token",
        EXTRA: "carried",
        authenticatedUserId: "123456789012345678",
      },
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("https://discord.com/api/v10/users/@me");
    expect(calls[0]?.headers.get("authorization")).toBe("Bot secret-token");
    expect(calls[0]?.url).not.toContain("secret-token");
  });

  test("refuses malformed, rejected, unreachable, and malformed world testimony without disclosure", async () => {
    const sentinel = "never-print-this";
    const cases: Array<{ material: unknown; queue: Array<Response | Error>; reason: string }> = [
      { material: { DISCORD_BOT_TOKEN: 4, note: sentinel }, queue: [], reason: "credential requirement not met: DISCORD_BOT_TOKEN" },
      { material: { DISCORD_BOT_TOKEN: sentinel }, queue: [new Response(`denied ${sentinel}`, { status: 401 })], reason: "discord-bot-token-rejected-401" },
      { material: { DISCORD_BOT_TOKEN: sentinel }, queue: [new Error(`network ${sentinel}`)], reason: "discord-authentication-unavailable" },
      { material: { DISCORD_BOT_TOKEN: sentinel }, queue: [new Response("not-json", { status: 200 })], reason: "discord-authentication-invalid-response" },
    ];
    for (const item of cases) {
      const declaration = await loadProvider(item.queue);
      const result = await declaration.initialize(item.material, { client: null });
      expect(result).toEqual({ outcome: "refused", reason: item.reason });
      expect(JSON.stringify(result)).not.toContain(sentinel);
    }
  });

  for (const capability of capabilities) {
    test(`validates ${capability} independently`, async () => {
      const declaration = await loadProvider([botResponse()]);
      await expect(declaration.validateCapability(capability, {
        DISCORD_BOT_TOKEN: "secret-token",
        authenticatedUserId: "123456789012345678",
      })).resolves.toEqual({ outcome: "satisfied" });
      expect(calls).toHaveLength(1);
    });

    test(`names ${capability} rejection without disclosure`, async () => {
      const sentinel = "never-print-this";
      const declaration = await loadProvider([
        new Response(`denied ${sentinel}`, { status: 401 }),
      ]);
      const result = await declaration.validateCapability(capability, {
        DISCORD_BOT_TOKEN: sentinel,
        authenticatedUserId: "123456789012345678",
      });
      expect(result).toEqual({
        outcome: "refused",
        reason: "discord-bot-token-rejected-401",
      });
      expect(JSON.stringify(result)).not.toContain(sentinel);
    });

    test(`reports ${capability} transport uncertainty without disclosure`, async () => {
      const sentinel = "never-print-this";
      const declaration = await loadProvider([new Error(`network ${sentinel}`)]);
      const result = await declaration.validateCapability(capability, {
        DISCORD_BOT_TOKEN: sentinel,
        authenticatedUserId: "123456789012345678",
      });
      expect(result).toEqual({
        outcome: "unable-to-answer",
        detail: "discord-authentication-unavailable",
      });
      expect(JSON.stringify(result)).not.toContain(sentinel);
    });
  }
});
