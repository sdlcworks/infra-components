// sdlc:claim rel:providers/cloudflare=redeemed-credential-material=env:deployment
import { afterEach, beforeAll, expect, test } from "bun:test";
import "./load-cloudflare-dns";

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
let declaration: typeof import("../../providers/cloudflare/index").default;

beforeAll(async () => {
  declaration = (await import("../../providers/cloudflare/index")).default;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

test("redeems a cloudflare code into renewal-shaped material", async () => {
  let request: Request | undefined;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    request = new Request(input, init);
    return new Response(JSON.stringify({
      access_token: "cf-access",
      refresh_token: "cf-refresh",
      expires_in: 3600,
      token_type: "bearer",
      scope: "zone:read offline_access",
    }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;

  const result = await declaration.redeemAuthorizationCode(redemptionInput);

  expect(String(request!.url)).toBe("https://dash.cloudflare.com/oauth2/token");
  expect(request!.method).toBe("POST");
  expect(new URLSearchParams(await request!.text())).toEqual(new URLSearchParams({
    grant_type: "authorization_code",
    code: "one-time-code",
    redirect_uri: "https://platform.example/provider-grants/callback",
    client_id: "client-id",
    client_secret: "client-secret",
    code_verifier: "proof-key-verifier",
  }));
  expect<unknown>(result).toEqual({
    outcome: "redeemed",
    material: { CLOUDFLARE_OAUTH_REFRESH_TOKEN: "cf-refresh" },
  });
  expect(JSON.stringify(result)).not.toContain("cf-access");
});

test.each([
  ["non-success response", () => new Response("denied-response-body", { status: 401 })],
  ["oauth error", () => new Response(JSON.stringify({ error: "invalid_grant" }))],
  ["missing refresh token", () => new Response(JSON.stringify({ access_token: "cf-access" }))],
  ["blank refresh token", () => new Response(JSON.stringify({ access_token: "cf-access", refresh_token: "" }))],
  ["malformed json", () => new Response("malformed-response-body")],
  ["transport failure", () => { throw new Error("network-down-detail"); }],
])("refuses %s without disclosing acquisition material", async (_name, respond) => {
  globalThis.fetch = (async () => respond()) as unknown as typeof fetch;

  const result = await declaration.redeemAuthorizationCode(redemptionInput);

  expect(result).toEqual({ outcome: "refused", reason: "cloudflare-credential-acquisition-refused" });
  const serialized = JSON.stringify(result);
  for (const secret of [
    "client-secret", "one-time-code", "proof-key-verifier", "cf-access",
    "denied-response-body", "malformed-response-body", "network-down-detail",
  ]) {
    expect(serialized).not.toContain(secret);
  }
});
