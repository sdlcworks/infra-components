import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import {
  loadGoogleWorkspaceProvider,
  resetCaptured,
} from "./load-google-workspace-domain";

const GOOGLE_OAUTH_TOKEN_URL = "https://oauth2.googleapis.com/token";
const GOOGLE_ACCOUNT_SCOPES = [
  "https://www.googleapis.com/auth/admin.directory.user",
  "https://www.googleapis.com/auth/admin.directory.orgunit",
] as const;
const GOOGLE_GROUP_SCOPES = [
  "https://www.googleapis.com/auth/admin.directory.group",
  "https://www.googleapis.com/auth/admin.directory.group.member",
] as const;
const GOOGLE_ENTITLEMENT_SCOPES = [
  "https://www.googleapis.com/auth/apps.licensing",
  "https://www.googleapis.com/auth/admin.directory.user.readonly",
] as const;

const originalFetch = globalThis.fetch;
const initializationContext = { client: null };
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const material = {
  GOOGLE_SA_KEY: JSON.stringify({
    client_email: "service-account@example-project.iam.gserviceaccount.com",
    private_key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    token_uri: GOOGLE_OAUTH_TOKEN_URL,
  }),
  GOOGLE_ADMIN_SUBJECT: "admin@example.com",
};

beforeEach(resetCaptured);
afterEach(() => { globalThis.fetch = originalFetch; });

function mockSequence(...responses: Array<Response | Error>) {
  const calls: Array<[RequestInfo | URL, RequestInit | undefined]> = [];
  globalThis.fetch = (async (input, init) => {
    calls.push([input, init]);
    const response = responses.shift();
    if (response instanceof Error) throw response;
    if (!response) throw new Error("unexpected fetch");
    return response;
  }) as typeof fetch;
  return calls;
}

const tokenResponse = (token = "delegated-token") =>
  new Response(JSON.stringify({ access_token: token }), { status: 200 });

describe("google workspace provider", () => {
  test("declares the exact credential and capability surface", async () => {
    const provider = (await loadGoogleWorkspaceProvider()).default;
    expect(provider.label).toBe("google-workspace");
    expect([...provider.declaredCapabilities].sort()).toEqual([
      "access-group-stewardship", "account-custody", "entitlement-assignment",
    ]);
    expect(provider.credentialElements).toEqual({
      GOOGLE_SA_KEY: expect.objectContaining({ required: true, confidential: true }),
      GOOGLE_ADMIN_SUBJECT: expect.objectContaining({ required: true, confidential: false }),
    });
  });

  test("initialization observes accepted delegated authority", async () => {
    const calls = mockSequence(tokenResponse(), new Response("{}", { status: 200 }));
    const provider = (await loadGoogleWorkspaceProvider()).default;
    await expect(provider.initialize({ ...material, metadata: "carried" }, initializationContext)).resolves.toEqual({
      outcome: "initialized",
      world: { ...material, metadata: "carried", GOOGLE_DELEGATED_AUTHORITY_OBSERVED: true },
    });
    expect(calls.map(([input]) => String(input))).toEqual([
      GOOGLE_OAUTH_TOKEN_URL,
      "https://admin.googleapis.com/admin/directory/v1/users/admin%40example.com?projection=basic",
    ]);
  });

  test("initialization refuses rejected grants and transport without disclosure", async () => {
    const provider = (await loadGoogleWorkspaceProvider()).default;
    const sentinel = "never-print-private-material";
    mockSequence(new Response("raw-secret-body", { status: 403 }));
    const rejected = await provider.initialize({ ...material, metadata: sentinel }, initializationContext);
    expect(rejected).toEqual({ outcome: "refused", reason: "google-workspace-initialization-delegation-refused-403" });
    expect(JSON.stringify(rejected)).not.toMatch(/never-print-private-material|raw-secret-body/);
    mockSequence(new Error("raw-transport-detail"));
    const unavailable = await provider.initialize(material, initializationContext);
    expect(unavailable).toEqual({ outcome: "refused", reason: "google-workspace-initialization-transport-unavailable" });
    expect(JSON.stringify(unavailable)).not.toContain("raw-transport-detail");
  });

  test("rejects malformed envelopes without contacting the world", async () => {
    let calls = 0;
    globalThis.fetch = (() => { calls++; throw new Error("must not fetch"); }) as unknown as typeof fetch;
    const provider = (await loadGoogleWorkspaceProvider()).default;
    const result = await provider.initialize({ GOOGLE_SA_KEY: 4, GOOGLE_ADMIN_SUBJECT: "admin@example.com", note: "sentinel" }, initializationContext);
    expect(result.outcome).toBe("refused");
    expect(JSON.stringify(result)).not.toContain("sentinel");
    expect(calls).toBe(0);
  });

  for (const [capability, scopes, probe] of [
    ["account-custody", GOOGLE_ACCOUNT_SCOPES, "users/admin%40example.com?projection=basic"],
    ["access-group-stewardship", GOOGLE_GROUP_SCOPES, "groups?userKey=admin%40example.com&maxResults=1"],
    ["entitlement-assignment", GOOGLE_ENTITLEMENT_SCOPES, "users/admin%40example.com?projection=basic"],
  ] as const) {
    test(`mints and probes ${capability} independently`, async () => {
      const calls = mockSequence(tokenResponse(), new Response("{}", { status: 200 }));
      const provider = (await loadGoogleWorkspaceProvider()).default;
      await expect(provider.validateCapability(capability, material)).resolves.toEqual({ outcome: "satisfied" });
      const body = calls[0]?.[1]?.body as URLSearchParams;
      expect(body.get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:jwt-bearer");
      const assertion = body.get("assertion")!;
      const [header, claims] = assertion.split(".", 2).map((part) =>
        JSON.parse(Buffer.from(part!, "base64url").toString()));
      expect(header).toMatchObject({ alg: "RS256" });
      expect(claims).toMatchObject({
        iss: "service-account@example-project.iam.gserviceaccount.com",
        sub: "admin@example.com", aud: GOOGLE_OAUTH_TOKEN_URL, scope: scopes.join(" "),
      });
      expect(claims.exp - claims.iat).toBe(3600);
      expect(String(calls[1]?.[0])).toContain(probe);
      expect((calls[1]?.[1]?.headers as Record<string, string>).authorization).toBe("Bearer delegated-token");
    });
  }

  test("returns stable credential-safe capability testimony", async () => {
    const provider = (await loadGoogleWorkspaceProvider()).default;
    for (const item of [
      { responses: [new Response("raw", { status: 401 })], expected: { outcome: "refused", reason: "google-workspace-account-custody-delegation-refused-401" } },
      { responses: [tokenResponse(), new Response("raw", { status: 403 })], expected: { outcome: "refused", reason: "google-workspace-account-custody-probe-refused-403" } },
      { responses: [new Response("raw", { status: 429 })], expected: { outcome: "unable-to-answer", detail: "google-workspace-account-custody-token-temporary-429" } },
      { responses: [new Error("raw-error")], expected: { outcome: "unable-to-answer", detail: "google-workspace-account-custody-transport-unavailable" } },
    ] as const) {
      mockSequence(...item.responses);
      const result = await provider.validateCapability("account-custody", material);
      expect(result).toEqual(item.expected);
      expect(JSON.stringify(result)).not.toMatch(/delegated-token|service-account@example|raw-error/);
    }
  });
});
