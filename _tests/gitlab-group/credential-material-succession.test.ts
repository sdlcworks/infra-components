// sdlc:claim rel:providers/gitlab=credential-material-succession=env:deployment
import { afterEach, beforeAll, expect, test } from "bun:test";
import { loadGitlabProvider } from "./load-gitlab-group";

const originalFetch = globalThis.fetch;
const context = {
  client: { shape: "confidential" as const, clientId: "client-id", clientSecret: "client-secret" },
};
const material = { GITLAB_OAUTH_REFRESH_TOKEN: "glr-old" };
const requests: Request[] = [];
let declaration: Awaited<ReturnType<typeof loadGitlabProvider>>["default"];

beforeAll(async () => {
  declaration = (await loadGitlabProvider()).default;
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
const renewed = (overrides: Record<string, unknown> = {}) => json({
  access_token: "glo-new",
  refresh_token: "glr-new",
  scope: "api",
  token_type: "Bearer",
  expires_in: 7200,
  ...overrides,
});
const user = () => json({ id: 42, username: "service-account" });

function expectNoSecrets(result: unknown, extra: string[] = []) {
  const serialized = JSON.stringify(result);
  for (const secret of ["glr-old", "client-secret", ...extra]) {
    expect(serialized).not.toContain(secret);
  }
}

test("renews per act and declares the rotated handle as succession", async () => {
  serve([renewed(), user()]);

  const result = await declaration.initialize(material, context);

  expect(requests.length).toBe(2);
  expect(requests[0]!.url).toBe("https://gitlab.com/oauth/token");
  expect(requests[0]!.method).toBe("POST");
  expect(new URLSearchParams(await requests[0]!.text())).toEqual(new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: "glr-old",
    client_id: "client-id",
    client_secret: "client-secret",
  }));
  expect(requests[1]!.url).toBe("https://gitlab.com/api/v4/user");
  expect(requests[1]!.headers.get("authorization")).toBe("Bearer glo-new");
  expect(requests.some((request) => request.url.includes("personal_access_tokens/self"))).toBe(false);
  expect<unknown>(result).toEqual({
    outcome: "initialized",
    world: {
      GITLAB_TOKEN: "glo-new",
      GITLAB_BASE_URL: "https://gitlab.com/api/v4/",
      GITLAB_GRANT_KIND: "renewal-grant",
      GITLAB_USER_ID: 42,
      GITLAB_USERNAME: "service-account",
      GITLAB_TOKEN_SCOPES: ["api"],
    },
    succession: { GITLAB_OAUTH_REFRESH_TOKEN: "glr-new", GITLAB_BASE_URL: "https://gitlab.com" },
  });
});

test("false-succession guard", async () => {
  serve([renewed({ refresh_token: "glr-old" }), user()]);

  const result = await declaration.initialize(material, context);

  expect(result.outcome).toBe("initialized");
  expect("succession" in result).toBe(false);
});

test("missing successor is a renewal refusal", async () => {
  serve([renewed({ refresh_token: undefined })]);

  const result = await declaration.initialize(material, context);

  expect(result).toEqual({ outcome: "refused", reason: "gitlab-credential-renewal-refused" });
  expectNoSecrets(result, ["glo-new"]);
});

test("rejected renewal is refused by name, unreachable renewal is unable-to-answer", async () => {
  serve([new Response(JSON.stringify({ error: "invalid_grant", detail: "renewal-response-body" }), { status: 400 })]);
  const rejected = await declaration.initialize(material, context);
  expect(rejected).toEqual({ outcome: "refused", reason: "gitlab-credential-renewal-refused" });
  expectNoSecrets(rejected, ["renewal-response-body"]);

  serve([new Error("network-down-detail")]);
  const unreachable = await declaration.initialize(material, context);
  expect(unreachable).toEqual({ outcome: "unable-to-answer", detail: "gitlab-credential-renewal-unreachable" });
  expectNoSecrets(unreachable, ["network-down-detail"]);
});

test("a successful renewal keeps its successor even when the renewed grant lacks api", async () => {
  serve([renewed({ scope: "read_api" }), user()]);

  const result = await declaration.initialize(material, context);

  expect(result.outcome).toBe("initialized");
  if (result.outcome !== "initialized") throw new Error("renewal was not initialized");
  expect<unknown>(result.succession).toEqual({ GITLAB_OAUTH_REFRESH_TOKEN: "glr-new", GITLAB_BASE_URL: "https://gitlab.com" });
  expect(result.world.GITLAB_TOKEN_SCOPES).toEqual(["read_api"]);

  serve([user()]);
  await expect(declaration.validateCapability("group-membership-administration", result.world))
    .resolves.toEqual({ outcome: "refused", reason: "gitlab-api-scope-required" });
});

test("a successful renewal keeps its successor when the identity probe fails", async () => {
  for (const probe of [new Response("private body", { status: 401 }), new Error("network-down-detail")]) {
    serve([renewed(), probe]);

    const result = await declaration.initialize(material, context);

    expect(result.outcome).toBe("initialized");
    if (result.outcome !== "initialized") throw new Error("renewal was not initialized");
    expect<unknown>(result.succession).toEqual({ GITLAB_OAUTH_REFRESH_TOKEN: "glr-new", GITLAB_BASE_URL: "https://gitlab.com" });
    expect(result.world.GITLAB_USER_ID).toBeUndefined();
    expectNoSecrets(result, ["private body", "network-down-detail"]);
  }
});

test("validates capabilities of a renewal-grant world without token introspection", async () => {
  const world = {
    GITLAB_TOKEN: "glo-new",
    GITLAB_BASE_URL: "https://gitlab.com/api/v4/",
    GITLAB_GRANT_KIND: "renewal-grant" as const,
    GITLAB_USER_ID: 42,
    GITLAB_USERNAME: "service-account",
    GITLAB_TOKEN_SCOPES: ["api"],
  };

  serve([user()]);
  await expect(declaration.validateCapability("group-membership-administration", world))
    .resolves.toEqual({ outcome: "satisfied" });
  expect(requests.map((request) => request.url)).toEqual(["https://gitlab.com/api/v4/user"]);

  serve([user()]);
  await expect(declaration.validateCapability("group-membership-administration", {
    ...world,
    GITLAB_TOKEN_SCOPES: ["read_api"],
  })).resolves.toEqual({ outcome: "refused", reason: "gitlab-api-scope-required" });

  serve([new Response("private body", { status: 401 })]);
  await expect(declaration.validateCapability("group-membership-administration", world))
    .resolves.toEqual({ outcome: "refused", reason: "gitlab-token-verify-401" });
});
