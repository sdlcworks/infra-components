// sdlc:claim rel:providers/cloudflare=credential-material-succession=env:deployment
import { afterEach, beforeAll, expect, test } from "bun:test";
import "./load-cloudflare-dns";

const originalFetch = globalThis.fetch;
const context = {
  client: { shape: "confidential" as const, clientId: "client-id", clientSecret: "client-secret" },
};
const material = { CLOUDFLARE_OAUTH_REFRESH_TOKEN: "cf-old", CLOUDFLARE_ACCOUNT_ID: "acct" };
const requests: Request[] = [];
let declaration: typeof import("../../providers/cloudflare/index").default;

beforeAll(async () => {
  declaration = (await import("../../providers/cloudflare/index")).default;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  requests.length = 0;
});

function serve(queue: Array<Response | Error>) {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    requests.push(new Request(input, init));
    const response = queue.shift();
    if (response === undefined) throw new Error("fetch must not be called");
    if (response instanceof Error) throw response;
    return response;
  }) as typeof fetch;
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { "content-type": "application/json" },
});

function expectNoSecrets(result: unknown, extra: string[] = []) {
  const serialized = JSON.stringify(result);
  for (const secret of ["cf-old", "client-secret", ...extra]) {
    expect(serialized).not.toContain(secret);
  }
}

test("renews per act and declares the rotated handle as succession", async () => {
  serve([json({ access_token: "cf-new-access", refresh_token: "cf-new" })]);

  const result = await declaration.initialize(material, context);

  expect(requests.length).toBe(1);
  expect(requests[0]!.url).toBe("https://dash.cloudflare.com/oauth2/token");
  expect(requests[0]!.method).toBe("POST");
  expect(new URLSearchParams(await requests[0]!.text())).toEqual(new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: "cf-old",
    client_id: "client-id",
    client_secret: "client-secret",
  }));
  expect<unknown>(result).toEqual({
    outcome: "initialized",
    world: { CLOUDFLARE_API_TOKEN: "cf-new-access", CLOUDFLARE_ACCOUNT_ID: "acct" },
    succession: { CLOUDFLARE_OAUTH_REFRESH_TOKEN: "cf-new", CLOUDFLARE_ACCOUNT_ID: "acct" },
  });
  if (result.outcome !== "initialized") throw new Error("renewal was not initialized");
  expect("CLOUDFLARE_OAUTH_REFRESH_TOKEN" in result.world).toBe(false);
});

test.each([
  ["unchanged", { access_token: "cf-new-access", refresh_token: "cf-old" }],
  ["absent", { access_token: "cf-new-access" }],
])("initializes without succession when the handle is %s", async (_name, body) => {
  serve([json(body)]);

  const result = await declaration.initialize(material, context);

  expect(result.outcome).toBe("initialized");
  expect("succession" in result).toBe(false);
});

test("rejected or unreachable renewal is named", async () => {
  serve([new Response("renewal-response-body", { status: 400 })]);
  const rejected = await declaration.initialize(material, context);
  expect(rejected).toEqual({ outcome: "refused", reason: "cloudflare-credential-renewal-refused" });
  expectNoSecrets(rejected, ["renewal-response-body"]);

  serve([new Error("network-down-detail")]);
  const unreachable = await declaration.initialize(material, context);
  expect(unreachable).toEqual({ outcome: "unable-to-answer", detail: "cloudflare-credential-renewal-unreachable" });
  expectNoSecrets(unreachable, ["network-down-detail"]);

  serve([json({ access_token: "", refresh_token: "cf-new" })]);
  const blank = await declaration.initialize(material, context);
  expect(blank).toEqual({ outcome: "refused", reason: "cloudflare-credential-renewal-refused" });
  expectNoSecrets(blank, ["cf-new"]);
});

test("a rejected renewed grant is refused at validation", async () => {
  serve([new Response("private body", { status: 401 })]);
  await expect(declaration.validateCapability("workers", {
    CLOUDFLARE_API_TOKEN: "cf-new-access",
    CLOUDFLARE_ACCOUNT_ID: "acct",
  })).resolves.toEqual({ outcome: "refused", reason: "cloudflare-token-verify-401" });
});
