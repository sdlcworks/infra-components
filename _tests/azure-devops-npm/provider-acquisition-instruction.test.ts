// sdlc:claim rel:env:deployment=credential-acquisition-instruction=providers/azure
import { afterEach, beforeAll, expect, test } from "bun:test";
import "../pulumi-cloud-mocks";

const originalFetch = globalThis.fetch;
let declaration: typeof import("../../providers/azure/index").default;

beforeAll(async () => {
  declaration = (await import("../../providers/azure/index")).default;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

test("constructs the entra authorization address without network access", async () => {
  let fetchCalls = 0;
  globalThis.fetch = (async () => {
    fetchCalls += 1;
    throw new Error("fetch must not be called");
  }) as unknown as typeof fetch;
  const facts = {
    clientId: "client/id?x=1",
    redirectUri: "https://platform.example/provider-grants/callback?next=/org/acme",
    state: "state/+?=",
    codeChallenge: "challenge/+?=",
    requestedCapabilities: ["package-publish", "package-publish"] as const,
  };

  const result = await declaration.constructAuthorizationAddress(facts);

  expect(result.outcome).toBe("constructed");
  if (result.outcome !== "constructed") throw new Error("address was not constructed");
  const url = new URL(result.authorizationAddress);
  expect(url.origin + url.pathname).toBe("https://login.microsoftonline.com/organizations/oauth2/v2.0/authorize");
  expect(url.searchParams.get("client_id")).toBe(facts.clientId);
  expect(url.searchParams.get("redirect_uri")).toBe(facts.redirectUri);
  expect(url.searchParams.get("state")).toBe(facts.state);
  expect(url.searchParams.get("response_type")).toBe("code");
  expect(url.searchParams.get("response_mode")).toBe("query");
  expect(url.searchParams.get("scope")).toBe("499b84ac-1321-427f-aa17-267ca6975798/.default");
  expect(url.searchParams.get("code_challenge")).toBe(facts.codeChallenge);
  expect(url.searchParams.get("code_challenge_method")).toBe("S256");
  expect(fetchCalls).toBe(0);
});

test("declares the confidential dialect with the delegated devops scope", () => {
  expect(declaration.acquisition).toMatchObject({
    method: "authorization-code",
    clientShape: "confidential",
    scopes: { "package-publish": ["499b84ac-1321-427f-aa17-267ca6975798/.default"] },
  });
});
