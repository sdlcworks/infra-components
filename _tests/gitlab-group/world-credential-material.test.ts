// sdlc:claim rel:env:deployment=world-credential-material=providers/gitlab
import { afterEach, beforeAll, expect, test } from "bun:test";
import { loadGitlabProvider } from "./load-gitlab-group";

const originalFetch = globalThis.fetch;
const confidentialClient = {
  shape: "confidential" as const,
  clientId: "client-id",
  clientSecret: "client-secret",
};
let declaration: Awaited<ReturnType<typeof loadGitlabProvider>>["default"];
let fetchCalls = 0;

beforeAll(async () => {
  declaration = (await loadGitlabProvider()).default;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function serve(queue: Array<Response> = []) {
  fetchCalls = 0;
  globalThis.fetch = (async () => {
    fetchCalls += 1;
    const response = queue.shift();
    if (response === undefined) throw new Error("fetch must not be called");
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
    { GITLAB_TOKEN: "t-sentinel", GITLAB_OAUTH_REFRESH_TOKEN: "r-sentinel" },
    { client: null },
  );
  expect(result).toEqual({
    outcome: "refused",
    reason: "credential requirement not met: gitlab-credential-elements-both-supplied",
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
    reason: "credential requirement not met: gitlab-credential-element-missing",
  });
  expect(fetchCalls).toBe(0);
});

test("refuses renewal without client material", async () => {
  for (const client of [null, { shape: "public-with-proof-key" as const, clientId: "c" }]) {
    serve();
    const result = await declaration.initialize({ GITLAB_OAUTH_REFRESH_TOKEN: "r-sentinel" }, { client });
    expect(result).toEqual({ outcome: "refused", reason: "gitlab-renewal-client-material-absent" });
    expect(fetchCalls).toBe(0);
    expect(JSON.stringify(result)).not.toContain("r-sentinel");
  }
});

test("refuses renewal against a self-hosted address", async () => {
  serve();
  const result = await declaration.initialize(
    { GITLAB_OAUTH_REFRESH_TOKEN: "r", GITLAB_BASE_URL: "https://gitlab.example.com" },
    { client: confidentialClient },
  );
  expect(result).toEqual({ outcome: "refused", reason: "gitlab-renewal-handle-vendor-hosted-only" });
  expect(fetchCalls).toBe(0);
});

test("durable-token initialization is unchanged and never declares succession", async () => {
  serve([json({ id: 42, username: "service-account" }), json({ scopes: ["api"] })]);
  const result = await declaration.initialize({ GITLAB_TOKEN: "secret-token" }, { client: confidentialClient });
  expect(result.outcome).toBe("initialized");
  if (result.outcome !== "initialized") throw new Error("material was not initialized");
  expect("succession" in result).toBe(false);
  expect(result.world.GITLAB_GRANT_KIND).toBeUndefined();
  expect(result.world.GITLAB_TOKEN).toBe("secret-token");
});

test("admitted material round-trips through the credential requirement unchanged", async () => {
  const client = confidentialClient;
  serve([json({ access_token: "glo-new", refresh_token: "glr-next", scope: "api" }), json({ id: 42, username: "service-account" })]);
  const first = await declaration.initialize({ GITLAB_OAUTH_REFRESH_TOKEN: "glr-old" }, { client });
  expect(first.outcome).toBe("initialized");
  if (first.outcome !== "initialized") throw new Error("renewal was not initialized");
  expect(first.world.GITLAB_BASE_URL).toBe("https://gitlab.com/api/v4/");
  const successor = first.succession!;

  serve([json({ access_token: "glo-third", refresh_token: "glr-third", scope: "api" }), json({ id: 42, username: "service-account" })]);
  const second = await declaration.initialize(successor, { client });
  expect(second.outcome).toBe("initialized");
  if (second.outcome !== "initialized") throw new Error("successor was not admitted");
  expect<unknown>(second.succession).toEqual({ ...successor, GITLAB_OAUTH_REFRESH_TOKEN: "glr-third" });
  expect(second.world.GITLAB_BASE_URL).toBe("https://gitlab.com/api/v4/");

  for (const origin of ["https://gitlab.example.com", "https://gitlab.example.com/"]) {
    serve([json({ id: 42, username: "service-account" }), json({ scopes: ["api"] })]);
    const durable = await declaration.initialize({ GITLAB_TOKEN: "t", GITLAB_BASE_URL: origin }, { client: null });
    expect(durable.outcome).toBe("initialized");
  }
});
