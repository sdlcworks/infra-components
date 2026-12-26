// sdlc:claim rel:providers/gitlab=redeemed-credential-material=env:deployment
import { afterEach, beforeAll, expect, test } from "bun:test";
import { loadGitlabProvider } from "./load-gitlab-group";

const originalFetch = globalThis.fetch;
const redemptionInput = {
  code: "one-time-code",
  redirectUri: "https://platform.example/provider-grants/callback",
  codeVerifier: "proof-key-verifier",
  client: {
    shape: "confidential" as const,
    clientId: "client-id",
    clientSecret: "client-secret",
  },
};
let declaration: Awaited<ReturnType<typeof loadGitlabProvider>>["default"];

beforeAll(async () => {
  declaration = (await loadGitlabProvider()).default;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

test("redeems a gitlab code into renewal-shaped material", async () => {
  let request: Request | undefined;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    request = new Request(input, init);
    return new Response(JSON.stringify({
      access_token: "glo-access",
      token_type: "Bearer",
      expires_in: 7200,
      refresh_token: "glr-acquired",
      scope: "api",
      created_at: 1,
    }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;

  const result = await declaration.redeemAuthorizationCode(redemptionInput);

  expect(String(request!.url)).toBe("https://gitlab.com/oauth/token");
  expect(request!.method).toBe("POST");
  expect(new URLSearchParams(await request!.text())).toEqual(new URLSearchParams({
    client_id: "client-id",
    client_secret: "client-secret",
    code: "one-time-code",
    grant_type: "authorization_code",
    redirect_uri: "https://platform.example/provider-grants/callback",
    code_verifier: "proof-key-verifier",
  }));
  expect<unknown>(result).toEqual({
    outcome: "redeemed",
    material: { GITLAB_OAUTH_REFRESH_TOKEN: "glr-acquired", GITLAB_BASE_URL: "https://gitlab.com" },
  });
  expect(JSON.stringify(result)).not.toContain("glo-access");
  expect(JSON.stringify(result)).not.toContain("GITLAB_TOKEN\"");
});

test.each([
  ["non-success response", () => new Response("denied-response-body", { status: 401 })],
  ["oauth error", () => new Response(JSON.stringify({ error: "invalid_grant" }))],
  ["missing refresh token", () => new Response(JSON.stringify({ access_token: "glo-access" }))],
  ["blank refresh token", () => new Response(JSON.stringify({ access_token: "glo-access", refresh_token: "" }))],
  ["malformed json", () => new Response("malformed-response-body")],
  ["transport failure", () => { throw new Error("network-down-detail"); }],
])("refuses %s without disclosing acquisition material", async (_name, respond) => {
  globalThis.fetch = (async () => respond()) as unknown as typeof fetch;

  const result = await declaration.redeemAuthorizationCode(redemptionInput);

  expect(result).toEqual({ outcome: "refused", reason: "gitlab-credential-acquisition-refused" });
  const serialized = JSON.stringify(result);
  for (const secret of [
    "client-secret", "one-time-code", "proof-key-verifier", "glo-access",
    "denied-response-body", "malformed-response-body", "network-down-detail",
  ]) {
    expect(serialized).not.toContain(secret);
  }
});
