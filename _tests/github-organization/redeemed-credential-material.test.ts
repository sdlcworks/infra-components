// sdlc:claim rel:providers/github=redeemed-credential-material=env:deployment
import { afterEach, beforeAll, expect, test } from "bun:test";
import { loadGithubProvider } from "./load-github-organization";

let declaration: Awaited<ReturnType<typeof loadGithubProvider>>["default"];

beforeAll(async () => {
  declaration = (await loadGithubProvider()).default;
});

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

afterEach(() => {
  globalThis.fetch = originalFetch;
});

test("redeems a github code into the declaration credential shape", async () => {
  let request: Request | undefined;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    request = new Request(input, init);
    return new Response(JSON.stringify({
      access_token: "gho_acquired",
      scope: "admin:org,repo",
      token_type: "bearer",
    }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;

  const result = await declaration.redeemAuthorizationCode(redemptionInput);

  expect(request).toBeDefined();
  expect(String(request!.url)).toBe("https://github.com/login/oauth/access_token");
  expect(request!.method).toBe("POST");
  expect(request!.headers.get("accept")).toBe("application/json");
  expect(new URLSearchParams(await request!.text())).toEqual(new URLSearchParams({
    client_id: "client-id",
    client_secret: "client-secret",
    code: "one-time-code",
    redirect_uri: "https://platform.example/provider-grants/callback",
    code_verifier: "proof-key-verifier",
  }));
  expect(result).toEqual({ outcome: "redeemed", material: { GH_TOKEN: "gho_acquired" } });
  if (result.outcome !== "redeemed") throw new Error("code was not redeemed");
  globalThis.fetch = (async () => new Response('{"id":123,"login":"acquired-user"}', {
    status: 200,
    headers: { "content-type": "application/json", "x-oauth-scopes": "admin:org, repo" },
  })) as unknown as typeof fetch;
  const initialized = await declaration.initialize(result.material, { client: null });
  expect(initialized.outcome).toBe("initialized");
  if (initialized.outcome !== "initialized") throw new Error("material was not initialized");
  expect(initialized.world).toMatchObject({
    GH_TOKEN: "gho_acquired",
    GITHUB_BASE_URL: "https://api.github.com/",
    GITHUB_TOKEN_SCOPES: ["admin:org", "repo"],
  });
});

test.each([
  ["non-success response", new Response("denied-response-body", { status: 401 })],
  ["missing access token", new Response(JSON.stringify({ token_type: "bearer" }))],
  ["malformed json", new Response("malformed-response-body")],
  ["oauth error", new Response(JSON.stringify({ error: "bad_verification_code" }))],
])("refuses %s without disclosing acquisition material", async (_name, response) => {
  globalThis.fetch = (async () => response) as unknown as typeof fetch;

  const result = await declaration.redeemAuthorizationCode(redemptionInput);

  expect(result).toEqual({
    outcome: "refused",
    reason: "github-credential-acquisition-refused",
  });
  const serialized = JSON.stringify(result);
  for (const secret of [
    "client-secret",
    "one-time-code",
    "proof-key-verifier",
    "denied-response-body",
    "malformed-response-body",
    "gho_acquired",
  ]) {
    expect(serialized).not.toContain(secret);
  }
});
