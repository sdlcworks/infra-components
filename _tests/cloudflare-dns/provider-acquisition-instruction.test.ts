// sdlc:claim rel:env:deployment=credential-acquisition-instruction=providers/cloudflare
import { afterEach, beforeAll, expect, test } from "bun:test";
import "./load-cloudflare-dns";

const originalFetch = globalThis.fetch;
let declaration: typeof import("../../providers/cloudflare/index").default;
let fetchCalls = 0;

beforeAll(async () => {
  declaration = (await import("../../providers/cloudflare/index")).default;
});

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

test("constructs the cloudflare authorization address with offline access without network access", async () => {
  forbidFetch();
  const result = await declaration.constructAuthorizationAddress({
    ...facts,
    requestedCapabilities: ["name-registration", "workers", "object-store", "d1-database", "workers"],
  });

  expect(result.outcome).toBe("constructed");
  if (result.outcome !== "constructed") throw new Error("address was not constructed");
  const url = new URL(result.authorizationAddress);
  expect(url.origin + url.pathname).toBe("https://dash.cloudflare.com/oauth2/auth");
  expect(url.searchParams.get("client_id")).toBe(facts.clientId);
  expect(url.searchParams.get("redirect_uri")).toBe(facts.redirectUri);
  expect(url.searchParams.get("state")).toBe(facts.state);
  expect(url.searchParams.get("response_type")).toBe("code");
  expect(url.searchParams.get("code_challenge")).toBe(facts.codeChallenge);
  expect(url.searchParams.get("code_challenge_method")).toBe("S256");
  const scopes = url.searchParams.get("scope")!.split(" ");
  expect(scopes.length).toBe(7);
  expect(new Set(scopes)).toEqual(new Set([
    "d1.write", "dns.write", "offline_access", "workers-r2.write",
    "workers-routes.write", "workers-scripts.write", "zone.read",
  ]));
  expect(fetchCalls).toBe(0);
});

test("adds offline access to a single capability's scopes", async () => {
  forbidFetch();
  const result = await declaration.constructAuthorizationAddress({
    ...facts,
    requestedCapabilities: ["name-registration"],
  });
  if (result.outcome !== "constructed") throw new Error("address was not constructed");
  const scopes = new URL(result.authorizationAddress).searchParams.get("scope")!.split(" ");
  expect(new Set(scopes)).toEqual(new Set(["zone.read", "dns.write", "offline_access"]));
  expect(scopes.length).toBe(3);
});

test("declares the confidential dialect without offline access in the scope map", () => {
  expect(declaration.acquisition).toMatchObject({
    method: "authorization-code",
    clientShape: "confidential",
    scopes: {
      "name-registration": ["dns.write", "zone.read"],
      workers: ["workers-routes.write", "workers-scripts.write", "zone.read"],
      "object-store": ["workers-r2.write"],
      "d1-database": ["d1.write"],
    },
  });
  for (const scopes of Object.values(declaration.acquisition!.scopes)) {
    expect(scopes).not.toContain("offline_access");
  }
});
