import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  loadSlackProvider,
  resetCaptured,
} from "./load-slack-workspace";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

beforeEach(resetCaptured);

async function loadProvider(handler?: (request: Request) => Promise<Response>) {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (!handler) throw new Error("fetch must not be called");
    return handler(input instanceof Request ? input : new Request(input, init));
  }) as typeof fetch;
  return (await loadSlackProvider()).default;
}

function authResponse(scopes: string, body: Record<string, unknown> = {}) {
  return new Response(JSON.stringify({ ok: true, user_id: "U-BOT", team_id: "T123", ...body }), {
    status: 200,
    headers: { "content-type": "application/json", "x-oauth-scopes": scopes },
  });
}

describe("slack provider declaration", () => {
  test("declares the credential envelope and exact capabilities", async () => {
    const declaration = await loadProvider();
    expect(declaration.label).toBe("slack");
    expect([...declaration.declaredCapabilities].sort()).toEqual([
      "channel-placement",
      "mention-group-stewardship",
      "workspace-membership-provisioning",
    ]);
    expect(declaration.credentialElements).toMatchObject({
      SLACK_BOT_TOKEN: { required: true, confidential: true },
      SLACK_SCIM_TOKEN: { required: false, confidential: true },
    });
  });

  test("authenticates supplied credential elements during initialization", async () => {
    const calls: string[] = [];
    const declaration = await loadProvider(async (request) => {
      calls.push(request.url);
      expect(request.headers.get("authorization")?.startsWith("Bearer ")).toBe(true);
      if (request.url.endsWith("auth.test")) return authResponse("channels:manage");
      return new Response("{}", { status: 200 });
    });
    const result = await declaration.initialize({
      SLACK_BOT_TOKEN: "bot-sentinel",
      SLACK_SCIM_TOKEN: "scim-sentinel",
      EXTRA: "carried",
    }, { client: null });
    expect(result).toEqual({
      outcome: "initialized",
      world: {
        SLACK_BOT_TOKEN: "bot-sentinel",
        SLACK_SCIM_TOKEN: "scim-sentinel",
        EXTRA: "carried",
        slackBotUserId: "U-BOT",
        slackTeamId: "T123",
        slackBotScopes: ["channels:manage"],
        scimLifecycleAuthority: true,
      },
    });
    expect(calls).toEqual([
      "https://slack.com/api/auth.test",
      "https://api.slack.com/scim/v2/ServiceProviderConfig",
    ]);
  });

  test("authenticates bot-only material and records absent lifecycle authority", async () => {
    const declaration = await loadProvider(async () => authResponse("users:read.email"));
    await expect(declaration.initialize({ SLACK_BOT_TOKEN: "bot" }, { client: null })).resolves.toEqual({
      outcome: "initialized",
      world: {
        SLACK_BOT_TOKEN: "bot",
        slackBotUserId: "U-BOT",
        slackTeamId: "T123",
        slackBotScopes: ["users:read.email"],
        scimLifecycleAuthority: false,
      },
    });
  });

  test("refuses malformed, rejected, and unreachable material without disclosure", async () => {
    const malformed = await loadProvider();
    const malformedResult = await malformed.initialize({ SLACK_BOT_TOKEN: 4, note: "secret-note" }, { client: null });
    expect(malformedResult).toEqual({ outcome: "refused", reason: "credential-material-nonconforming" });
    expect(JSON.stringify(malformedResult)).not.toContain("secret-note");
    await expect(malformed.initialize({ SLACK_BOT_TOKEN: "bot", SLACK_SCIM_TOKEN: 4 }, { client: null })).resolves.toEqual({
      outcome: "refused", reason: "credential-material-nonconforming",
    });

    const rejected = await loadProvider(async () => new Response(
      JSON.stringify({ ok: false, error: "invalid_auth", detail: "bot-sentinel" }),
      { status: 200 },
    ));
    const rejectedResult = await rejected.initialize({ SLACK_BOT_TOKEN: "bot-sentinel" }, { client: null });
    expect(rejectedResult).toEqual({ outcome: "refused", reason: "slack-auth-test-refused:invalid_auth" });
    expect(JSON.stringify(rejectedResult)).not.toContain("bot-sentinel");

    const unreachable = await loadProvider(async () => { throw new Error("scim-sentinel"); });
    const unreachableResult = await unreachable.initialize({ SLACK_BOT_TOKEN: "scim-sentinel" }, { client: null });
    expect(unreachableResult).toEqual({ outcome: "refused", reason: "slack-auth-test-transport-failure" });
    expect(JSON.stringify(unreachableResult)).not.toContain("scim-sentinel");
  });

  test("refuses a supplied lifecycle credential rejected by the world", async () => {
    const declaration = await loadProvider(async (request) => request.url.endsWith("auth.test")
      ? authResponse("users:read.email")
      : new Response("scim-sentinel", { status: 401 }));
    const result = await declaration.initialize({
      SLACK_BOT_TOKEN: "bot-sentinel", SLACK_SCIM_TOKEN: "scim-sentinel",
    }, { client: null });
    expect(result).toEqual({ outcome: "refused", reason: "slack-scim-service-provider-config-http-401" });
    expect(JSON.stringify(result)).not.toContain("bot-sentinel");
    expect(JSON.stringify(result)).not.toContain("scim-sentinel");
  });

  test("validates both Web API capabilities independently", async () => {
    const declaration = await loadProvider(async () => authResponse([
      "channels:manage", "channels:write", "groups:write", "users:read.email",
      "usergroups:read", "usergroups:write",
    ].join(",")));
    const world = { SLACK_BOT_TOKEN: "bot" };
    await expect(declaration.validateCapability("channel-placement", world)).resolves.toEqual({ outcome: "satisfied" });
    await expect(declaration.validateCapability("mention-group-stewardship", world)).resolves.toEqual({ outcome: "satisfied" });
  });

  test("names missing scopes and Slack refusals stably", async () => {
    const missing = await loadProvider(async () => authResponse("users:read.email"));
    await expect(missing.validateCapability("channel-placement", { SLACK_BOT_TOKEN: "bot" })).resolves.toEqual({
      outcome: "refused",
      reason: "slack-channel-placement-scopes-required:channels:manage,groups:write",
    });
    await expect(missing.validateCapability("mention-group-stewardship", { SLACK_BOT_TOKEN: "bot" })).resolves.toEqual({
      outcome: "refused",
      reason: "slack-mention-group-scopes-required:usergroups:read,usergroups:write",
    });

    const refused = await loadProvider(async () => new Response(JSON.stringify({ ok: false, error: "not_authed" }), { status: 200 }));
    await expect(refused.validateCapability("channel-placement", { SLACK_BOT_TOKEN: "bot" })).resolves.toEqual({
      outcome: "refused", reason: "slack-auth-test-refused:not_authed",
    });
    const http = await loadProvider(async () => new Response("denied", { status: 403 }));
    await expect(http.validateCapability("channel-placement", { SLACK_BOT_TOKEN: "bot" })).resolves.toEqual({
      outcome: "refused", reason: "slack-auth-test-http-403",
    });
  });

  test("reports Web API transport uncertainty without echoing credentials", async () => {
    const declaration = await loadProvider(async () => { throw new Error("bot-sentinel"); });
    const result = await declaration.validateCapability("channel-placement", { SLACK_BOT_TOKEN: "bot-sentinel" });
    expect(result).toEqual({ outcome: "unable-to-answer", detail: "slack-auth-test-transport-failure" });
    expect(JSON.stringify(result)).not.toContain("bot-sentinel");
  });

  test("adjudicates lifecycle authority through SCIM", async () => {
    const noScim = await loadProvider();
    await expect(noScim.validateCapability("workspace-membership-provisioning", { SLACK_BOT_TOKEN: "bot" })).resolves.toEqual({
      outcome: "refused", reason: "slack-scim-token-required",
    });
    const accepted = await loadProvider(async (request) => {
      expect(request.url).toBe("https://api.slack.com/scim/v2/ServiceProviderConfig");
      expect(request.method).toBe("GET");
      return new Response("{}", { status: 200 });
    });
    await expect(accepted.validateCapability("workspace-membership-provisioning", {
      SLACK_BOT_TOKEN: "bot", SLACK_SCIM_TOKEN: "scim",
    })).resolves.toEqual({ outcome: "satisfied" });
  });

  test("sanitizes SCIM HTTP and transport failures", async () => {
    for (const status of [401, 403, 500]) {
      const declaration = await loadProvider(async () => new Response("scim-sentinel", { status }));
      const result = await declaration.validateCapability("workspace-membership-provisioning", {
        SLACK_BOT_TOKEN: "bot", SLACK_SCIM_TOKEN: "scim-sentinel",
      });
      expect(result).toEqual({ outcome: "refused", reason: `slack-scim-service-provider-config-http-${status}` });
      expect(JSON.stringify(result)).not.toContain("scim-sentinel");
    }
    const unavailable = await loadProvider(async () => { throw new Error("scim-sentinel"); });
    await expect(unavailable.validateCapability("workspace-membership-provisioning", {
      SLACK_BOT_TOKEN: "bot", SLACK_SCIM_TOKEN: "scim-sentinel",
    })).resolves.toEqual({ outcome: "unable-to-answer", detail: "slack-scim-probe-transport-failure" });
  });
});
