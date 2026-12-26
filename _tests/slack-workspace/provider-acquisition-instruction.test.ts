// sdlc:claim rel:env:deployment=credential-acquisition-instruction=providers/slack
import { afterEach, beforeAll, expect, test } from "bun:test";
import { loadSlackProvider } from "./load-slack-workspace";

let declaration: Awaited<ReturnType<typeof loadSlackProvider>>["default"];

beforeAll(async () => {
  declaration = (await loadSlackProvider()).default;
});

const originalFetch = globalThis.fetch;
let fetchCalls = 0;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function forbidFetch() {
  fetchCalls = 0;
  globalThis.fetch = (async () => {
    fetchCalls += 1;
    throw new Error("fetch must not be called");
  }) as unknown as typeof fetch;
}

const facts = {
  clientId: "client/id?x=1",
  redirectUri: "https://platform.example/provider-grants/callback?next=/org/acme",
  state: "state/+?=",
  codeChallenge: "challenge/+?=",
};

test("constructs the slack authorization address from resolved scopes without network access", async () => {
  forbidFetch();
  const result = await declaration.constructAuthorizationAddress({
    ...facts,
    requestedCapabilities: ["channel-placement", "mention-group-stewardship", "channel-placement"],
  });

  expect(result.outcome).toBe("constructed");
  if (result.outcome !== "constructed") throw new Error("address was not constructed");
  const url = new URL(result.authorizationAddress);
  expect(url.origin + url.pathname).toBe("https://slack.com/oauth/v2/authorize");
  expect(url.searchParams.get("client_id")).toBe(facts.clientId);
  expect(url.searchParams.get("redirect_uri")).toBe(facts.redirectUri);
  expect(url.searchParams.get("state")).toBe(facts.state);
  const scopes = url.searchParams.get("scope")!.split(",");
  expect(scopes.length).toBe(8);
  expect(new Set(scopes)).toEqual(new Set([
    "channels:manage", "channels:read", "groups:read", "groups:write",
    "usergroups:read", "usergroups:write", "users:read", "users:read.email",
  ]));
  expect(scopes).not.toContain("channels:write");
  expect(url.searchParams.has("code_challenge")).toBe(false);
  expect(url.searchParams.has("code_challenge_method")).toBe(false);
  expect(url.searchParams.has("user_scope")).toBe(false);
  expect(fetchCalls).toBe(0);
});

test("refuses by name when only lifecycle provisioning is requested", async () => {
  forbidFetch();
  const result = await declaration.constructAuthorizationAddress({
    ...facts,
    requestedCapabilities: ["workspace-membership-provisioning"],
  });

  expect(result).toEqual({ outcome: "refused", reason: "slack-requested-capabilities-unacquirable" });
  expect(fetchCalls).toBe(0);
});

test("declares the confidential dialect with a scope entry for every capability", () => {
  expect(declaration.acquisition).toMatchObject({ method: "authorization-code", clientShape: "confidential" });
  expect(Object.keys(declaration.acquisition!.scopes).sort()).toEqual([
    "channel-placement", "mention-group-stewardship", "workspace-membership-provisioning",
  ]);
  expect(declaration.acquisition!.scopes["workspace-membership-provisioning"]).toEqual([]);
});
