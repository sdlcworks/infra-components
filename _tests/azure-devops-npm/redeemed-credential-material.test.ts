// sdlc:claim rel:providers/azure=redeemed-credential-material=env:deployment
import { afterEach, beforeAll, expect, test } from "bun:test";
import "../pulumi-cloud-mocks";

const ENTRA = "https://login.microsoftonline.com/organizations/oauth2/v2.0/token";
const ACCOUNTS = "https://app.vssps.visualstudio.com/_apis/accounts?memberId=me&api-version=7.1";
const PAT_PREFIX = "https://vssps.dev.azure.com/";
const DAY = 86_400_000;
const originalFetch = globalThis.fetch;
const redemptionInput = {
  code: "one-time-code",
  redirectUri: "https://platform.example/provider-grants/callback",
  codeVerifier: "proof-key-verifier",
  client: { shape: "confidential" as const, clientId: "client-id", clientSecret: "client-secret" },
};
const requests: Request[] = [];
let declaration: typeof import("../../providers/azure/index").default;

beforeAll(async () => {
  declaration = (await import("../../providers/azure/index")).default;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  requests.length = 0;
});

type Route = () => Response;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { "content-type": "application/json" },
});
const entraOk: Route = () => json({ access_token: "entra-access", token_type: "Bearer", expires_in: 3600 });
const oneOrg: Route = () => json({ count: 1, value: [{ accountId: "x", accountName: "acme org" }] });
const patOk: Route = () => json({ patToken: { token: "pat-minted", validTo: "2027-12-09T00:00:00Z" }, patTokenError: "none" });

function route(entra: Route, accounts: Route = oneOrg, pat: Route = patOk) {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    requests.push(request);
    if (request.url === ENTRA) return entra();
    if (request.url === ACCOUNTS) return accounts();
    if (request.url.startsWith(PAT_PREFIX)) return pat();
    throw new Error("unexpected request");
  }) as typeof fetch;
}

const patRequests = () => requests.filter((request) => request.url.startsWith(PAT_PREFIX));

test("mints an organization-scoped PAT for the single organization", async () => {
  route(entraOk);
  const before = Date.now();

  const result = await declaration.redeemAuthorizationCode(redemptionInput);

  expect(requests.length).toBe(3);
  const [entra, accounts, pat] = requests as [Request, Request, Request];
  expect(entra.method).toBe("POST");
  expect(new URLSearchParams(await entra.text())).toEqual(new URLSearchParams({
    client_id: "client-id",
    client_secret: "client-secret",
    grant_type: "authorization_code",
    code: "one-time-code",
    redirect_uri: "https://platform.example/provider-grants/callback",
    code_verifier: "proof-key-verifier",
    scope: "499b84ac-1321-427f-aa17-267ca6975798/.default",
  }));
  expect(accounts.method).toBe("GET");
  expect(accounts.headers.get("authorization")).toBe("Bearer entra-access");
  expect(pat.url).toBe("https://vssps.dev.azure.com/acme%20org/_apis/Tokens/Pats?api-version=7.1-preview.1");
  expect(pat.method).toBe("POST");
  expect(pat.headers.get("authorization")).toBe("Bearer entra-access");
  expect(pat.headers.get("content-type")).toBe("application/json");
  const body = await pat.json() as { displayName: string; scope: string; allOrgs: boolean; validTo: string };
  expect(body.displayName).toBe("sdlcworks-package-publish");
  expect(body.scope).toBe("vso.packaging_write vso.project");
  expect(body.allOrgs).toBe(false);
  const validTo = Date.parse(body.validTo);
  expect(validTo).toBeGreaterThan(before + 363 * DAY);
  expect(validTo).toBeLessThan(Date.now() + 365 * DAY);
  expect<unknown>(result).toEqual({
    outcome: "redeemed",
    material: { AZURE_DEVOPS_ORG: "acme org", AZURE_DEVOPS_PAT: "pat-minted" },
  });
  expect(JSON.stringify(result)).not.toContain("entra-access");
});

test("refuses ambiguous organizations by name", async () => {
  route(entraOk, () => json({ count: 2, value: [{ accountName: "a" }, { accountName: "b" }] }));
  await expect(declaration.redeemAuthorizationCode(redemptionInput))
    .resolves.toEqual({ outcome: "refused", reason: "azure-devops-organization-ambiguous" });
  expect(patRequests().length).toBe(0);
});

test("refuses absent organizations by name", async () => {
  route(entraOk, () => json({ count: 0, value: [] }));
  await expect(declaration.redeemAuthorizationCode(redemptionInput))
    .resolves.toEqual({ outcome: "refused", reason: "azure-devops-organization-absent" });
  expect(patRequests().length).toBe(0);
});

test.each([
  ["entra rejection", [() => json({ error: "invalid_grant", detail: "entra-response-body" }, 400)], "azure-credential-acquisition-refused"],
  ["entra without access token", [() => json({ token_type: "Bearer" })], "azure-credential-acquisition-refused"],
  ["entra unreachable", [() => { throw new Error("network-down-detail"); }], "azure-credential-acquisition-refused"],
  ["accounts rejection", [entraOk, () => new Response("accounts-response-body", { status: 401 })], "azure-devops-organization-discovery-refused"],
  ["accounts malformed", [entraOk, () => new Response("malformed-response-body")], "azure-devops-organization-discovery-refused"],
  ["account without name", [entraOk, () => json({ count: 1, value: [{ accountId: "x" }] })], "azure-devops-organization-discovery-refused"],
  ["pat rejection", [entraOk, oneOrg, () => new Response("pat-response-body", { status: 403 })], "azure-devops-pat-mint-refused"],
  ["pat error", [entraOk, oneOrg, () => json({ patToken: null, patTokenError: "accessDenied" })], "azure-devops-pat-mint-refused"],
  ["pat without token", [entraOk, oneOrg, () => json({ patToken: {}, patTokenError: "none" })], "azure-devops-pat-mint-refused"],
] as Array<[string, Route[], string]>)("refuses %s by stage without disclosure", async (_name, routes, reason) => {
  route(routes[0]!, routes[1], routes[2]);

  const result = await declaration.redeemAuthorizationCode(redemptionInput);

  expect(result).toEqual({ outcome: "refused", reason });
  const serialized = JSON.stringify(result);
  for (const secret of [
    "client-secret", "one-time-code", "proof-key-verifier", "entra-access", "entra-response-body",
    "accounts-response-body", "malformed-response-body", "pat-response-body", "network-down-detail",
  ]) {
    expect(serialized).not.toContain(secret);
  }
});
