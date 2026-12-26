import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { loadGitlabProvider, resetCaptured } from "./load-gitlab-group";

const initializationContext = { client: null };
const originalFetch = globalThis.fetch;
const calls: Array<{ url: string; headers: Headers }> = [];

afterEach(() => {
  globalThis.fetch = originalFetch;
  calls.length = 0;
});

beforeEach(resetCaptured);

async function loadProvider(queue: Array<Response | Error> = []) {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), headers: new Headers(init?.headers) });
    const response = queue.shift();
    if (response === undefined) throw new Error("fetch must not be called");
    if (response instanceof Error) throw response;
    return response;
  }) as typeof fetch;
  return (await loadGitlabProvider()).default;
}

const capabilities = [
  "group-membership-administration",
  "project-access-administration",
] as const;
const userResponse = () => new Response(JSON.stringify({
  id: 42,
  username: "service-account",
}), { status: 200, headers: { "content-type": "application/json" } });
const tokenResponse = (scopes = ["api"]) => new Response(JSON.stringify({ scopes }), {
  status: 200,
  headers: { "content-type": "application/json" },
});

describe("gitlab provider declaration", () => {
  test("declares exact capabilities and credential custody", async () => {
    const declaration = await loadProvider();
    expect(declaration.label).toBe("gitlab");
    expect([...declaration.declaredCapabilities].sort()).toEqual([...capabilities].sort());
    expect(Object.keys(declaration.credentialElements).sort()).toEqual([
      "GITLAB_BASE_URL",
      "GITLAB_OAUTH_REFRESH_TOKEN",
      "GITLAB_TOKEN",
    ]);
    expect(declaration.credentialElements.GITLAB_TOKEN).toMatchObject({
      required: false,
      confidential: true,
    });
    expect(declaration.credentialElements.GITLAB_OAUTH_REFRESH_TOKEN).toMatchObject({
      required: false,
      confidential: true,
    });
    expect(declaration.credentialElements.GITLAB_BASE_URL).toMatchObject({
      required: false,
      confidential: false,
    });
  });

  test("initializes from authenticated testimony and normalizes SaaS and self-managed origins", async () => {
    const declaration = await loadProvider([
      userResponse(), tokenResponse(), userResponse(), tokenResponse(), userResponse(), tokenResponse(),
    ]);
    await expect(declaration.initialize({
      GITLAB_TOKEN: "secret-token",
      EXTRA: "carried",
    }, initializationContext)).resolves.toEqual({
      outcome: "initialized",
      world: {
        GITLAB_TOKEN: "secret-token",
        GITLAB_BASE_URL: "https://gitlab.com/api/v4/",
        GITLAB_USER_ID: 42,
        GITLAB_USERNAME: "service-account",
        GITLAB_TOKEN_SCOPES: ["api"],
        EXTRA: "carried",
      },
    });
    for (const origin of ["https://gitlab.example.com", "https://gitlab.example.com/"]) {
      await expect(declaration.initialize({
        GITLAB_TOKEN: "secret-token",
        GITLAB_BASE_URL: origin,
      }, initializationContext)).resolves.toMatchObject({
        outcome: "initialized",
        world: {
          GITLAB_BASE_URL: "https://gitlab.example.com/api/v4/",
          GITLAB_USER_ID: 42,
          GITLAB_USERNAME: "service-account",
          GITLAB_TOKEN_SCOPES: ["api"],
        },
      });
    }
    expect(calls.map(({ url }) => url)).toEqual([
      "https://gitlab.com/api/v4/user",
      "https://gitlab.com/api/v4/personal_access_tokens/self",
      "https://gitlab.example.com/api/v4/user",
      "https://gitlab.example.com/api/v4/personal_access_tokens/self",
      "https://gitlab.example.com/api/v4/user",
      "https://gitlab.example.com/api/v4/personal_access_tokens/self",
    ]);
  });

  test("refuses rejected and unreachable initialization without disclosure", async () => {
    const sentinel = "never-print-this";
    for (const { queue, expectedReason } of [
      {
        queue: [new Response("private body", { status: 401 })],
        expectedReason: "gitlab-token-verify-401",
      },
      {
        queue: [new Error("network unavailable")],
        expectedReason: "gitlab-user-probe-unreachable",
      },
    ] as const) {
      const declaration = await loadProvider([...queue]);
      const result = await declaration.initialize({ GITLAB_TOKEN: sentinel }, initializationContext);
      expect(result).toEqual({ outcome: "refused", reason: expectedReason });
      expect(JSON.stringify(result)).not.toContain(sentinel);
      expect(JSON.stringify(result)).not.toContain("private body");
      expect(JSON.stringify(result)).not.toContain("network unavailable");
    }
  });

  test("refuses malformed material without disclosure", async () => {
    const declaration = await loadProvider();
    const sentinel = "never-print-this";
    for (const [material, invalidField] of [
      [{ GITLAB_TOKEN: "", note: sentinel }, "GITLAB_TOKEN"],
      [{ GITLAB_TOKEN: 4, note: sentinel }, "GITLAB_TOKEN"],
      [{ GITLAB_TOKEN: sentinel, GITLAB_BASE_URL: "not-a-url" }, "GITLAB_BASE_URL"],
      [{ GITLAB_TOKEN: sentinel, GITLAB_BASE_URL: "https://gitlab.example.com/api/v4" }, "GITLAB_BASE_URL"],
    ] as const) {
      const result = await declaration.initialize(material, initializationContext);
      expect(result).toEqual({
        outcome: "refused",
        reason: `credential requirement not met: ${invalidField}`,
      });
      expect(JSON.stringify(result)).not.toContain(sentinel);
    }
  });

  for (const capability of capabilities) {
    test(`validates ${capability} with authenticated identity and api scope`, async () => {
      const declaration = await loadProvider([userResponse(), tokenResponse()]);
      await expect(declaration.validateCapability(capability, {
        GITLAB_TOKEN: "secret-token",
        GITLAB_BASE_URL: "https://gitlab.com/api/v4/",
        GITLAB_USER_ID: 42,
        GITLAB_USERNAME: "service-account",
        GITLAB_TOKEN_SCOPES: ["api"],
      })).resolves.toEqual({ outcome: "satisfied" });
      expect(calls.map(({ url }) => url)).toEqual([
        "https://gitlab.com/api/v4/user",
        "https://gitlab.com/api/v4/personal_access_tokens/self",
      ]);
      for (const { headers } of calls) {
        expect(headers.get("authorization")).toBe("Bearer secret-token");
        expect(headers.get("accept")).toBe("application/json");
        expect(headers.get("user-agent")).toBe("sdlcworks");
      }
    });

    test(`routes ${capability} through a normalized self-managed API endpoint`, async () => {
      const declaration = await loadProvider([userResponse(), tokenResponse()]);
      await declaration.validateCapability(capability, {
        GITLAB_TOKEN: "secret-token",
        GITLAB_BASE_URL: "https://gitlab.example.com/api/v4/",
        GITLAB_USER_ID: 42,
        GITLAB_USERNAME: "service-account",
        GITLAB_TOKEN_SCOPES: ["api"],
      });
      expect(calls.map(({ url }) => url)).toEqual([
        "https://gitlab.example.com/api/v4/user",
        "https://gitlab.example.com/api/v4/personal_access_tokens/self",
      ]);
    });

    test(`returns stable refusals for ${capability}`, async () => {
      const sentinel = "never-print-this";
      const cases: Array<{ queue: Array<Response>; expected: { outcome: "refused"; reason: string } }> = [
        {
          queue: [new Response("private body", { status: 401 })],
          expected: { outcome: "refused", reason: "gitlab-token-verify-401" },
        },
        {
          queue: [userResponse(), new Response("private body", { status: 403 })],
          expected: { outcome: "refused", reason: "gitlab-token-introspection-403" },
        },
        {
          queue: [userResponse(), tokenResponse(["read_api"])],
          expected: { outcome: "refused", reason: "gitlab-api-scope-required" },
        },
      ];
      for (const { queue, expected } of cases) {
        const declaration = await loadProvider(queue);
        const result = await declaration.validateCapability(capability, {
          GITLAB_TOKEN: sentinel,
          GITLAB_BASE_URL: "https://gitlab.com/api/v4/",
          GITLAB_USER_ID: 42,
          GITLAB_USERNAME: "service-account",
          GITLAB_TOKEN_SCOPES: ["api"],
        });
        expect(result).toEqual(expected);
        expect(JSON.stringify(result)).not.toContain(sentinel);
        expect(JSON.stringify(result)).not.toContain("private body");
      }
    });

    test(`sanitizes unavailable and unreadable testimony for ${capability}`, async () => {
      const cases: Array<Array<Response | Error>> = [
        [new Error("network unavailable")],
        [userResponse(), new Error("network unavailable")],
        [new Response("not-json", { status: 200 })],
        [userResponse(), new Response("not-json", { status: 200 })],
      ];
      for (const queue of cases) {
        const declaration = await loadProvider(queue);
        const result = await declaration.validateCapability(capability, {
          GITLAB_TOKEN: "never-print-this",
          GITLAB_BASE_URL: "https://gitlab.com/api/v4/",
          GITLAB_USER_ID: 42,
          GITLAB_USERNAME: "service-account",
          GITLAB_TOKEN_SCOPES: ["api"],
        });
        expect(result.outcome).toBe("unable-to-answer");
        expect(JSON.stringify(result)).not.toContain("network unavailable");
        expect(JSON.stringify(result)).not.toContain("not-json");
        expect(JSON.stringify(result)).not.toContain("never-print-this");
      }
    });
  }
});
