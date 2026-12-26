import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  loadTailscaleProvider,
  resetCaptured,
} from "./load-tailscale-tailnet";

const originalFetch = globalThis.fetch;
const calls: Array<{ url: string; init?: RequestInit }> = [];

afterEach(() => {
  globalThis.fetch = originalFetch;
  calls.length = 0;
});

function stubFetch(responses: Array<Response | Error>) {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init });
    const response = responses.shift();
    if (response instanceof Error) throw response;
    if (!response) throw new Error("unexpected fetch");
    return response;
  }) as typeof fetch;
}

const tokenResponse = (accessToken = "access-token") =>
  Response.json({ access_token: accessToken, expires_in: 3600 });
const credentialMetadata = (scopes: string[]) => Response.json({
  id: "client-id", keyType: "client", scopes, tags: ["tag:sdlc"],
});
const world = {
  TS_OAUTH_CLIENT_ID: "client-id",
  TS_OAUTH_CLIENT_SECRET: "client-secret",
  authenticated: true as const,
};

beforeEach(resetCaptured);

describe("tailscale provider", () => {
  test("declares the exact credential and capability contract", async () => {
    const declaration = (await loadTailscaleProvider()).default;
    expect(declaration.label).toBe("tailscale");
    expect([...declaration.declaredCapabilities]).toEqual([
      "access-policy-authorship",
      "device-enrollment-issuance",
      "enrollment-attribution-witnessing",
      "member-standing-governance",
    ]);
    expect(declaration.credentialElements).toMatchObject({
      TS_OAUTH_CLIENT_ID: { required: true, confidential: true },
      TS_OAUTH_CLIENT_SECRET: { required: true, confidential: true },
    });
  });

  test("initialization authenticates by exchanging credentials", async () => {
    stubFetch([tokenResponse()]);
    const declaration = (await loadTailscaleProvider()).default;
    await expect(declaration.initialize({
      TS_OAUTH_CLIENT_ID: "client-id",
      TS_OAUTH_CLIENT_SECRET: "client-secret",
      EXTRA: "carried",
    }, { client: null })).resolves.toEqual({
      outcome: "initialized",
      world: { ...world, EXTRA: "carried" },
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("https://api.tailscale.com/api/v2/oauth/token");
    expect(calls[0]?.init?.method).toBe("POST");
    expect(String(calls[0]?.init?.body)).toContain("client_id=client-id");
  });

  test("initialization distinguishes rejection from transport failure without disclosure", async () => {
    const sentinel = "never-disclose";
    const declaration = (await loadTailscaleProvider()).default;
    for (const response of [new Response(sentinel, { status: 401 }), new Error(sentinel)]) {
      stubFetch([response]);
      const result = await declaration.initialize({
        TS_OAUTH_CLIENT_ID: sentinel,
        TS_OAUTH_CLIENT_SECRET: sentinel,
      }, { client: null });
      expect(result.outcome).toBe(response instanceof Error ? "unable-to-answer" : "refused");
      expect(JSON.stringify(result)).not.toContain(sentinel);
    }
  });

  test("attests the configured stable tailnet using only two scoped own-key reads", async () => {
    const target = "T123456CNTRL";
    stubFetch([tokenResponse(), credentialMetadata(["policy_file"]), credentialMetadata(["policy_file"])]);
    const declaration = (await loadTailscaleProvider()).default;
    const result = await declaration.initialize({ ...world, TS_TAILNET_ID: target }, { client: null });
    expect(result).toMatchObject({
      outcome: "initialized",
      bindingAuthority: {
        service: "https://api.tailscale.com/api/v2/", subjectKind: "tailnet", subjectId: target,
      },
    });
    expect(calls.map(({ url, init }) => [new URL(url).pathname, init?.method ?? "GET"])).toEqual([
      ["/api/v2/oauth/token", "POST"],
      ["/api/v2/tailnet/-/keys/client-id", "GET"],
      ["/api/v2/tailnet/T123456CNTRL/keys/client-id", "GET"],
    ]);
    const form = new URLSearchParams(String(calls[0]?.init?.body));
    expect(form.get("scope")).toBe("policy_file:read");
    expect(form.has("tailnet")).toBe(false);
    for (const call of calls.slice(1)) {
      expect(new Headers(call.init?.headers).get("authorization")).toBe("Bearer access-token");
    }
  });

  test.each([
    ["absent target", () => new Response(null, { status: 404 }), "unable-to-answer"],
    ["denied target", () => new Response(null, { status: 403 }), "refused"],
    ["wrong client", () => Response.json({ id: "other-client", keyType: "client", scopes: ["policy_file"] }), "unable-to-answer"],
    ["wrong type", () => Response.json({ id: "client-id", keyType: "auth", scopes: ["policy_file"] }), "unable-to-answer"],
    ["wrong subject", () => Response.json({ id: "client-id", keyType: "client", subject: "other", scopes: ["policy_file"] }), "unable-to-answer"],
    ["inactive client", () => Response.json({ id: "client-id", keyType: "client", invalid: true, scopes: ["policy_file"] }), "unable-to-answer"],
  ] as const)("withholds proof for %s", async (_label, targetRecord, outcome) => {
    stubFetch([tokenResponse(), credentialMetadata(["policy_file"]), targetRecord()]);
    const declaration = (await loadTailscaleProvider()).default;
    const result = await declaration.initialize({ ...world, TS_TAILNET_ID: "T123456CNTRL" }, { client: null });
    expect(result.outcome).toBe(outcome);
    expect(result).not.toHaveProperty("bindingAuthority");
    expect(JSON.stringify(result)).not.toContain("client-id");
  });

  test("initialization refuses malformed material without disclosure or fetch", async () => {
    const sentinel = "never-disclose";
    const declaration = (await loadTailscaleProvider()).default;
    const result = await declaration.initialize({
      TS_OAUTH_CLIENT_ID: "",
      TS_OAUTH_CLIENT_SECRET: sentinel,
    }, { client: null });
    expect(result.outcome).toBe("refused");
    expect(JSON.stringify(result)).not.toContain(sentinel);
    expect(calls).toHaveLength(0);
  });

  for (const [capability, scopes, path, body] of [
    ["access-policy-authorship", ["policy_file", "devices:posture_attributes", "devices:core:read"], "/acl", {}],
    ["device-enrollment-issuance", ["auth_keys", "devices:core"], "/keys", { keys: [] }],
    ["member-standing-governance", ["users"], "/users", { users: [] }],
    ["enrollment-attribution-witnessing", ["logs:configuration:read"], "/logging/configuration",
      { tailnet: "example.com", logs: [] }],
  ] as const) {
    test(`validates ${capability} without issuing a key`, async () => {
      stubFetch([tokenResponse(), credentialMetadata([...scopes]), Response.json(body)]);
      const declaration = (await loadTailscaleProvider()).default;
      await expect(declaration.validateCapability(capability, world)).resolves.toEqual({
        outcome: "satisfied",
      });
      expect(calls).toHaveLength(3);
      expect(calls[1]?.url).toEndWith("/tailnet/-/keys/client-id");
      expect(new URL(calls[2]!.url).pathname).toEndWith(`/tailnet/-${path}`);
      expect(calls.slice(1).every(({ init }) => !init?.method)).toBe(true);
    });
  }

  test("distinguishes unsupported audit, denied audit, and transient failures", async () => {
    const declaration = (await loadTailscaleProvider()).default;
    for (const [status, verdict] of [
      [404, { outcome: "unavailable-on-this-world" }],
      [403, { outcome: "refused", reason: "tailscale-enrollment-attribution-witnessing-403" }],
      [503, { outcome: "unable-to-answer", detail: "tailscale-enrollment-attribution-witnessing-503" }],
    ] as const) {
      stubFetch([tokenResponse(), credentialMetadata(["logs:configuration:read"]), new Response(null, { status })]);
      expect(await declaration.validateCapability("enrollment-attribution-witnessing", world))
        .toEqual(verdict);
    }
  });

  test("rejects a read-only issuance credential before probing keys", async () => {
    stubFetch([tokenResponse(), credentialMetadata(["auth_keys:read", "devices:core"])]);
    const declaration = (await loadTailscaleProvider()).default;
    expect(await declaration.validateCapability("device-enrollment-issuance", world))
      .toEqual({ outcome: "refused", reason: "tailscale-missing-scope-auth_keys" });
    expect(calls).toHaveLength(2);
  });

  test("names token and capability refusals without exposing world material", async () => {
    const sentinel = "never-disclose";
    const declaration = (await loadTailscaleProvider()).default;
    stubFetch([new Response(sentinel, { status: 401 })]);
    expect(await declaration.validateCapability("member-standing-governance", world))
      .toEqual({ outcome: "refused", reason: "tailscale-oauth-token-401" });
    stubFetch([tokenResponse(sentinel), credentialMetadata(["users"]), new Response(sentinel, { status: 403 })]);
    const result = await declaration.validateCapability("member-standing-governance", world);
    expect(result).toEqual({
      outcome: "refused",
      reason: "tailscale-member-standing-governance-403",
    });
    expect(JSON.stringify(result)).not.toContain(sentinel);
  });

  test("reports malformed testimony and transport failure as unable to answer", async () => {
    const declaration = (await loadTailscaleProvider()).default;
    stubFetch([Response.json({ expires_in: 3600 })]);
    expect((await declaration.validateCapability("access-policy-authorship", world)).outcome)
      .toBe("unable-to-answer");
    stubFetch([new Error("private transport detail")]);
    const result = await declaration.validateCapability("access-policy-authorship", world);
    expect(result.outcome).toBe("unable-to-answer");
    expect(JSON.stringify(result)).not.toContain("private transport detail");
  });
});


describe("tailscale private enrollment issuance", () => {
  const demand = {
    tailnet: "example.com", organizationId: "org", heldIdentityId: "identity", grantId: "grant",
    lifetimeSeconds: 60,
    marking: { mode: "baseline" as const, marker: "tag:sdlc", identityTag: "tag:sdlc-i-identity" },
  };
  const key = {
    id: "key-coordinate", key: "private-creation-secret",
    created: "2026-12-02T08:00:00Z", expires: "2026-12-02T08:01:00Z",
  };

  test("mints one bounded key with the applied marking and returns private creation testimony", async () => {
    const { issueTailscaleEnrollment, tailscaleEnrollmentDescription } = await loadTailscaleProvider();
    stubFetch([tokenResponse(), Response.json(key)]);
    expect(await issueTailscaleEnrollment(world, demand, new AbortController().signal)).toEqual({
      outcome: "issued", keyId: key.id, secret: key.key, created: key.created, expires: key.expires,
    });
    expect(calls).toHaveLength(2);
    expect(calls[1]?.url).toEndWith("/tailnet/example.com/keys");
    expect(calls[1]?.init?.method).toBe("POST");
    expect(calls[1]?.init?.redirect).toBe("error");
    const body = JSON.parse(String(calls[1]?.init?.body));
    expect(body).toEqual({
      keyType: "auth", expirySeconds: 60,
      description: await tailscaleEnrollmentDescription("org", "identity", "grant"),
      capabilities: { devices: { create: {
        reusable: false, ephemeral: false, preauthorized: true, tags: ["tag:sdlc", "tag:sdlc-i-identity"],
      } } },
    });
    expect(body.description).toMatch(/^sdlc-[0-9a-f]{45}$/);
  });

  test("refuses an unverified stamp demand by name before provider I/O", async () => {
    const { issueTailscaleEnrollment } = await loadTailscaleProvider();
    stubFetch([]);
    expect(await issueTailscaleEnrollment(world, {
      ...demand, marking: { mode: "grant-stamp" },
    }, new AbortController().signal)).toEqual({
      outcome: "world-refusal", reason: "tailscale-registration-stamp-unverified",
    });
    expect(calls).toHaveLength(0);
  });

  test("leaves a possibly committed mint uncertain and never retries it", async () => {
    const { issueTailscaleEnrollment } = await loadTailscaleProvider();
    stubFetch([tokenResponse(), Response.json({ ...key, expires: "2026-12-02T09:00:00Z" })]);
    await expect(issueTailscaleEnrollment(world, demand, new AbortController().signal))
      .rejects.toThrow("tailscale-enrollment-issuance-uncertain");
    expect(calls.filter(({ url }) => url.endsWith("/keys"))).toHaveLength(1);
  });
});
