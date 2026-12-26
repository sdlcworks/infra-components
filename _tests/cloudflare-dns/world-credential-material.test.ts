// sdlc:claim rel:env:deployment=world-credential-material=providers/cloudflare
import { afterEach, beforeAll, expect, test } from "bun:test";
import "./load-cloudflare-dns";

const originalFetch = globalThis.fetch;
const confidentialClient = {
  shape: "confidential" as const,
  clientId: "client-id",
  clientSecret: "client-secret",
};
let declaration: typeof import("../../providers/cloudflare/index").default;
let fetchCalls = 0;

beforeAll(async () => {
  declaration = (await import("../../providers/cloudflare/index")).default;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function serve(queue: Array<Response | Error> = []) {
  fetchCalls = 0;
  globalThis.fetch = (async () => {
    fetchCalls += 1;
    const response = queue.shift();
    if (response === undefined) throw new Error("fetch must not be called");
    if (response instanceof Error) throw response;
    return response;
  }) as unknown as typeof fetch;
}

const json = (body: unknown) => new Response(JSON.stringify(body), {
  status: 200,
  headers: { "content-type": "application/json" },
});

test("refuses both elements by name", async () => {
  serve();
  const result = await declaration.initialize(
    { CLOUDFLARE_API_TOKEN: "t-sentinel", CLOUDFLARE_OAUTH_REFRESH_TOKEN: "r-sentinel" },
    { client: null },
  );
  expect(result).toEqual({
    outcome: "refused",
    reason: "credential requirement not met: cloudflare-credential-elements-both-supplied",
  });
  expect(fetchCalls).toBe(0);
  expect(JSON.stringify(result)).not.toContain("t-sentinel");
  expect(JSON.stringify(result)).not.toContain("r-sentinel");
});

test("refuses absent elements by name", async () => {
  serve();
  const result = await declaration.initialize({}, { client: null });
  expect(result).toEqual({
    outcome: "refused",
    reason: "credential requirement not met: cloudflare-credential-element-missing",
  });
  expect(fetchCalls).toBe(0);
});

test("refuses renewal without client material", async () => {
  for (const client of [null, { shape: "public-with-proof-key" as const, clientId: "c" }]) {
    serve();
    const result = await declaration.initialize({ CLOUDFLARE_OAUTH_REFRESH_TOKEN: "r-sentinel" }, { client });
    expect(result).toEqual({ outcome: "refused", reason: "cloudflare-renewal-client-material-absent" });
    expect(fetchCalls).toBe(0);
    expect(JSON.stringify(result)).not.toContain("r-sentinel");
  }
});

test("durable-token initialization is unchanged and never declares succession", async () => {
  serve();
  const result = await declaration.initialize(
    { CLOUDFLARE_API_TOKEN: "t", CLOUDFLARE_ACCOUNT_ID: "a" },
    { client: confidentialClient },
  );
  expect<unknown>(result).toEqual({
    outcome: "initialized",
    world: { CLOUDFLARE_API_TOKEN: "t", CLOUDFLARE_ACCOUNT_ID: "a" },
  });
  expect(fetchCalls).toBe(0);
});

test("capability validation reports an unreachable verify as unable to answer", async () => {
  serve([new Error("network-down-detail")]);
  const result = await declaration.validateCapability("workers", { CLOUDFLARE_API_TOKEN: "t-sentinel" });
  expect(result).toEqual({ outcome: "unable-to-answer", detail: "cloudflare-token-verify-unreachable" });
  expect(JSON.stringify(result)).not.toContain("t-sentinel");
});

test("admitted material round-trips through the credential requirement unchanged", async () => {
  serve([json({ access_token: "cf-access-1", refresh_token: "cf-next" })]);
  const first = await declaration.initialize(
    { CLOUDFLARE_OAUTH_REFRESH_TOKEN: "cf-old", CLOUDFLARE_ACCOUNT_ID: "acct" },
    { client: confidentialClient },
  );
  if (first.outcome !== "initialized") throw new Error("renewal was not initialized");
  const successor = first.succession!;

  serve([json({ access_token: "cf-access-2", refresh_token: "cf-third" })]);
  const second = await declaration.initialize(successor, { client: confidentialClient });
  if (second.outcome !== "initialized") throw new Error("successor was not admitted");
  expect<unknown>(second.succession).toEqual({ ...successor, CLOUDFLARE_OAUTH_REFRESH_TOKEN: "cf-third" });
  expect<unknown>(second.world).toEqual({ CLOUDFLARE_API_TOKEN: "cf-access-2", CLOUDFLARE_ACCOUNT_ID: "acct" });

  serve([json({ access_token: "cf-access", refresh_token: "cf-refresh" })]);
  const redeemed = await declaration.redeemAuthorizationCode({
    code: "c", redirectUri: "https://platform.example/cb", codeVerifier: "v", client: confidentialClient,
  });
  if (redeemed.outcome !== "redeemed") throw new Error("code was not redeemed");
  serve([json({ access_token: "cf-access-3", refresh_token: "cf-refresh" })]);
  await expect(declaration.initialize(redeemed.material, { client: confidentialClient }))
    .resolves.toMatchObject({ outcome: "initialized" });
});
