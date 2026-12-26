// sdlc:claim rel:env:deployment=credential-acquisition-instruction=providers/github
import { afterEach, beforeAll, expect, test } from "bun:test";
import { loadGithubProvider } from "./load-github-organization";

let declaration: Awaited<ReturnType<typeof loadGithubProvider>>["default"];

beforeAll(async () => {
  declaration = (await loadGithubProvider()).default;
});

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

test("constructs the github authorization address from resolved scopes without network access", async () => {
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
    requestedCapabilities: [
      "release-publish",
      "organization-settings",
      "organization-membership-invitations",
      "organization-settings",
    ] as const,
  };

  const result = await declaration.constructAuthorizationAddress(facts);

  expect(result.outcome).toBe("constructed");
  if (result.outcome !== "constructed") throw new Error("address was not constructed");
  const url = new URL(result.authorizationAddress);
  expect(url.origin + url.pathname).toBe("https://github.com/login/oauth/authorize");
  expect(url.searchParams.get("client_id")).toBe(facts.clientId);
  expect(url.searchParams.get("redirect_uri")).toBe(facts.redirectUri);
  expect(url.searchParams.get("state")).toBe(facts.state);
  expect(url.searchParams.get("code_challenge")).toBe(facts.codeChallenge);
  expect(url.searchParams.get("code_challenge_method")).toBe("S256");
  expect(new Set(url.searchParams.get("scope")!.split(" "))).toEqual(
    new Set(["admin:org", "repo"]),
  );
  expect(fetchCalls).toBe(0);
});
