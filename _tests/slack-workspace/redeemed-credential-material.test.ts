// sdlc:claim rel:providers/slack=redeemed-credential-material=env:deployment
import { afterEach, beforeAll, expect, test } from "bun:test";
import { loadSlackProvider } from "./load-slack-workspace";

let declaration: Awaited<ReturnType<typeof loadSlackProvider>>["default"];

beforeAll(async () => {
  declaration = (await loadSlackProvider()).default;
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

test("redeems a slack code into the acting-presence element only", async () => {
  let request: Request | undefined;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    request = new Request(input, init);
    return new Response(JSON.stringify({
      ok: true,
      access_token: "xoxb-acquired",
      token_type: "bot",
      scope: "channels:manage",
      bot_user_id: "U1",
      team: { id: "T1" },
    }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;

  const result = await declaration.redeemAuthorizationCode(redemptionInput);

  expect(String(request!.url)).toBe("https://slack.com/api/oauth.v2.access");
  expect(request!.method).toBe("POST");
  const form = new URLSearchParams(await request!.text());
  expect(form).toEqual(new URLSearchParams({
    code: "one-time-code",
    client_id: "client-id",
    client_secret: "client-secret",
    redirect_uri: "https://platform.example/provider-grants/callback",
  }));
  expect(form.has("code_verifier")).toBe(false);
  expect(result).toEqual({ outcome: "redeemed", material: { SLACK_BOT_TOKEN: "xoxb-acquired" } });
  if (result.outcome !== "redeemed") throw new Error("code was not redeemed");
  expect("SLACK_SCIM_TOKEN" in result.material).toBe(false);
});

test.each([
  ["non-success response", () => new Response("denied-response-body", { status: 500 })],
  ["slack error", () => new Response(JSON.stringify({ ok: false, error: "invalid_code" }))],
  ["missing access token", () => new Response(JSON.stringify({ ok: true }))],
  ["blank access token", () => new Response(JSON.stringify({ ok: true, access_token: "" }))],
  ["malformed json", () => new Response("malformed-response-body")],
  ["transport failure", () => { throw new Error("network-down-detail"); }],
])("refuses %s without disclosing acquisition material", async (_name, respond) => {
  globalThis.fetch = (async () => respond()) as unknown as typeof fetch;

  const result = await declaration.redeemAuthorizationCode(redemptionInput);

  expect(result).toEqual({ outcome: "refused", reason: "slack-credential-acquisition-refused" });
  const serialized = JSON.stringify(result);
  for (const secret of [
    "client-secret", "one-time-code", "proof-key-verifier",
    "denied-response-body", "malformed-response-body", "network-down-detail",
  ]) {
    expect(serialized).not.toContain(secret);
  }
});
