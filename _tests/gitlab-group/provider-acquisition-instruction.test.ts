// sdlc:claim rel:env:deployment=credential-acquisition-instruction=providers/gitlab
import { afterEach, beforeAll, expect, test } from "bun:test";
import { loadGitlabProvider } from "./load-gitlab-group";

const originalFetch = globalThis.fetch;
let declaration: Awaited<ReturnType<typeof loadGitlabProvider>>["default"];

beforeAll(async () => {
  declaration = (await loadGitlabProvider()).default;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

test("constructs the gitlab authorization address from resolved scopes without network access", async () => {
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
      "group-membership-administration",
      "project-access-administration",
      "group-membership-administration",
    ] as const,
  };

  const result = await declaration.constructAuthorizationAddress(facts);

  expect(result.outcome).toBe("constructed");
  if (result.outcome !== "constructed") throw new Error("address was not constructed");
  const url = new URL(result.authorizationAddress);
  expect(url.origin + url.pathname).toBe("https://gitlab.com/oauth/authorize");
  expect(url.searchParams.get("client_id")).toBe(facts.clientId);
  expect(url.searchParams.get("redirect_uri")).toBe(facts.redirectUri);
  expect(url.searchParams.get("state")).toBe(facts.state);
  expect(url.searchParams.get("response_type")).toBe("code");
  expect(url.searchParams.get("code_challenge")).toBe(facts.codeChallenge);
  expect(url.searchParams.get("code_challenge_method")).toBe("S256");
  expect(url.searchParams.get("scope")).toBe("api");
  expect(fetchCalls).toBe(0);
});

test("declares the confidential dialect with api for both capabilities", () => {
  expect(declaration.acquisition).toMatchObject({
    method: "authorization-code",
    clientShape: "confidential",
    scopes: {
      "group-membership-administration": ["api"],
      "project-access-administration": ["api"],
    },
  });
});
