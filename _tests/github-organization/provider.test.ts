// sdlc:claim node:providers/github
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { loadGithubProvider } from "./load-github-organization";

const originalFetch = globalThis.fetch;
const calls: string[] = [];
const initializationContext = { client: null };

afterEach(() => {
  globalThis.fetch = originalFetch;
  calls.length = 0;
});

async function loadProvider(response?: Response | Error) {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    calls.push(String(input));
    if (response === undefined) throw new Error("fetch must not be called");
    if (response instanceof Error) throw response;
    return response.clone();
  }) as typeof fetch;
  return (await loadGithubProvider()).default;
}

const githubWorld = (overrides: Partial<{
  GH_TOKEN: string;
  GITHUB_BASE_URL: string;
  GITHUB_TOKEN_SCOPES: string[];
}> = {}) => ({
  GH_TOKEN: "secret-token",
  GITHUB_BASE_URL: "https://api.github.com/",
  GITHUB_TOKEN_SCOPES: ["repo", "admin:org"],
  ...overrides,
});

describe("github provider declaration", () => {
  test("declares release publication and the organization abilities the integration demands", async () => {
    const declaration = await loadProvider();
    expect(declaration.label).toBe("github");
    expect([...declaration.declaredCapabilities].sort()).toEqual([
      "organization-membership-invitations",
      "organization-settings",
      "release-publish",
      "repository-collaborator-administration",
    ]);
    expect(Object.keys(declaration.credentialElements).sort()).toEqual([
      "GH_TOKEN",
      "GITHUB_BASE_URL",
    ]);
    expect(declaration.credentialElements.GH_TOKEN).toMatchObject({
      required: true,
      confidential: true,
    });
    expect(declaration.credentialElements.GITHUB_BASE_URL).toMatchObject({
      required: false,
      confidential: false,
    });
    expect(declaration.acquisition).toMatchObject({
      method: "authorization-code",
      clientShape: "confidential",
      scopes: {
        "organization-membership-invitations": ["admin:org"],
        "organization-settings": ["admin:org"],
        "release-publish": ["repo"],
        "repository-collaborator-administration": ["repo"],
      },
    });
  });

  test("initializes from authenticated testimony and normalizes public and enterprise addresses", async () => {
    const declaration = await loadProvider(new Response('{"id":123,"login":"mutable-name"}', {
      status: 200,
      headers: { "x-oauth-scopes": "repo, admin:org" },
    }));
    await expect(declaration.initialize({
      GH_TOKEN: "secret-token",
      EXTRA: "carried",
    }, initializationContext)).resolves.toEqual({
      outcome: "initialized",
      bindingAuthority: {
        service: "https://api.github.com/",
        subjectKind: "user",
        subjectId: "123",
      },
      world: {
        GH_TOKEN: "secret-token",
        GITHUB_BASE_URL: "https://api.github.com/",
        GITHUB_TOKEN_SCOPES: ["repo", "admin:org"],
        EXTRA: "carried",
        openOrganizationObservation: expect.any(Function),
      },
    });
    await expect(declaration.initialize({
      GH_TOKEN: "secret-token",
      GITHUB_BASE_URL: "https://GITHUB.example.com:443/",
    }, initializationContext)).resolves.toMatchObject({
      outcome: "initialized",
      bindingAuthority: {
        service: "https://github.example.com/api/v3/",
        subjectKind: "user",
        subjectId: "123",
      },
      world: {
        GITHUB_BASE_URL: "https://github.example.com/api/v3/",
        GITHUB_TOKEN_SCOPES: ["repo", "admin:org"],
      },
    });
    expect(calls).toEqual([
      "https://api.github.com/user",
      "https://github.example.com/api/v3/user",
    ]);
  });

  test.each(["{}", "{", '{"id":-1}', '{"id":"123"}', '{"id":9007199254740992}'])(
    "refuses unusable authenticated actor evidence %s",
    async (body) => {
      const declaration = await loadProvider(new Response(body));
      await expect(declaration.initialize({ GH_TOKEN: "secret-token" }, initializationContext))
        .resolves.toEqual({ outcome: "refused", reason: "github-user-identity-invalid" });
    },
  );

  test("opens only the admitted GET coordinates and revokes the context on close", async () => {
    const declaration = await loadProvider(Response.json({ id: 123 }, { headers: { "x-oauth-scopes": "repo, admin:org" } }));
    const initialized = await declaration.initialize({ GH_TOKEN: "secret-token" }, initializationContext);
    if (initialized.outcome !== "initialized") throw new Error("initialization failed");
    const scope = {
      organizationId: "org", integrationName: "github", memberId: "member", actorId: "123",
      target: { id: "456", login: "systemsway" }, subject: { id: "789", login: "octocat" },
      repositories: [{ id: "111", name: "main" }, { id: "222", name: "infra-components" }],
    } as const;
    const request = { ...scope, repositories: [...scope.repositories] };
    const open = initialized.world.openOrganizationObservation!;
    await expect(open({ ...request, actorId: "124" })).rejects.toThrow("github-observation-authority-mismatch");
    const { observation, ...visible } = await open(request);
    expect(visible).toEqual({ GITHUB_BASE_URL: "https://api.github.com/" });
    const signal = new AbortController().signal;
    expect(() => observation.get("repos/systemsway/other", signal)).toThrow("github-observation-read-refused");
    await observation.get("orgs/systemsway", signal);
    observation.close();
    expect(() => observation.get("orgs/systemsway", signal)).toThrow("github-observation-read-refused");
    expect(calls).toEqual(["user", "user", "user", "orgs/systemsway"].map(path => "https://api.github.com/" + path));
  });

  test("refuses rejected and unreachable initialization without disclosure", async () => {
    const token = "never-print-this";
    for (const { response, reason } of [
      {
        response: new Response("private body", { status: 401 }),
        reason: "github-token-verify-401",
      },
      {
        response: new Error("network unavailable"),
        reason: "github-user-probe-unreachable",
      },
    ]) {
      const declaration = await loadProvider(response);
      const result = await declaration.initialize({ GH_TOKEN: token }, initializationContext);
      expect(result).toEqual({ outcome: "refused", reason });
      expect(JSON.stringify(result)).not.toContain(token);
      expect(JSON.stringify(result)).not.toContain("private body");
      expect(JSON.stringify(result)).not.toContain("network unavailable");
    }
  });

  test("refuses malformed material without disclosing it", async () => {
    const declaration = await loadProvider();
    const token = "never-print-this";
    const result = await declaration.initialize({ GH_TOKEN: 4, note: token }, initializationContext);
    expect(result.outcome).toBe("refused");
    expect(JSON.stringify(result)).not.toContain(token);
  });

  test("validates admin:org independently for both organization capabilities", async () => {
    const declaration = await loadProvider(new Response("{}", {
      status: 200,
      headers: { "x-oauth-scopes": "repo, admin:org" },
    }));
    const world = githubWorld();
    await expect(declaration.validateCapability(
      "organization-settings",
      world,
    )).resolves.toEqual({ outcome: "satisfied" });
    await expect(declaration.validateCapability(
      "organization-membership-invitations",
      world,
    )).resolves.toEqual({ outcome: "satisfied" });
  });

  test("names the missing-scope refusal for both organization capabilities", async () => {
    const declaration = await loadProvider(new Response("{}", {
      status: 200,
      headers: { "x-oauth-scopes": "repo" },
    }));
    const world = githubWorld();
    for (const capability of ["organization-settings", "organization-membership-invitations"] as const) {
      await expect(declaration.validateCapability(capability, world)).resolves.toEqual({
        outcome: "refused",
        reason: "github-admin-org-scope-required",
      });
    }
  });

  test("validates repository collaborator administration from attested repo scope", async () => {
    const declaration = await loadProvider(new Response("{}", {
      status: 200,
      headers: { "x-oauth-scopes": "repo" },
    }));
    await expect(declaration.validateCapability(
      "repository-collaborator-administration",
      githubWorld({ GITHUB_BASE_URL: "https://github.example.com/api/v3/" }),
    )).resolves.toEqual({ outcome: "satisfied" });
    expect(calls).toEqual(["https://github.example.com/api/v3/user"]);
  });

  test("names the missing repo-scope refusal without disclosing the token", async () => {
    const declaration = await loadProvider(new Response("{}", {
      status: 200,
      headers: { "x-oauth-scopes": "admin:org" },
    }));
    const token = "never-print-this";
    const result = await declaration.validateCapability(
      "repository-collaborator-administration",
      githubWorld({ GH_TOKEN: token }),
    );
    expect(result).toEqual({
      outcome: "refused",
      reason: "github-repo-scope-required",
    });
    expect(JSON.stringify(result)).not.toContain(token);
  });

  test("names the token refusal without disclosing the token", async () => {
    const declaration = await loadProvider(new Response("denied", { status: 401 }));
    const token = "never-print-this";
    const result = await declaration.validateCapability(
      "repository-collaborator-administration",
      githubWorld({ GH_TOKEN: token }),
    );
    expect(result).toEqual({ outcome: "refused", reason: "github-token-verify-401" });
    expect(JSON.stringify(result)).not.toContain(token);
  });

  test("validates release publication by token acceptance alone", async () => {
    const declaration = await loadProvider(new Response("{}", {
      status: 200,
      headers: { "x-oauth-scopes": "repo" },
    }));
    await expect(declaration.validateCapability(
      "release-publish",
      githubWorld(),
    )).resolves.toEqual({ outcome: "satisfied" });
  });

  test("reports transport failures as unable to answer", async () => {
    const declaration = await loadProvider(new Error("network unavailable"));
    const result = await declaration.validateCapability(
      "repository-collaborator-administration",
      githubWorld(),
    );
    expect(result.outcome).toBe("unable-to-answer");
  });
});

describe("GitHub member standing", () => {
  const grant = { repository: "docs", grantResourceId: "managed-docs", requestedPermission: "pull" as const };
  const membership = (state: string, role: string) => Response.json({
    state, role, organization: { login: "ORG" }, user: { login: "CAT" },
  });
  const invitation = { id: 42, invitee: { login: "CAT" }, permissions: "read" };

  async function observe(responses: Array<Response | Error>, grants = [grant]) {
    const world = githubWorld({ GITHUB_BASE_URL: "https://example.com/api/v3/" });
    globalThis.fetch = (async (url: URL, init: RequestInit) => {
      calls.push(url.href);
      expect(url.origin).toBe("https://example.com");
      expect(url.pathname.startsWith("/api/v3/")).toBe(true);
      expect(init.redirect).toBe("error");
      expect(new Headers(init.headers).get("authorization")).toBe("Bearer secret-token");
      const response = responses.shift();
      if (!response) throw new Error("unexpected request");
      if (response instanceof Error) throw response;
      return response;
    }) as typeof fetch;
    const { readMemberEvidence } = await import("../../providers/github/member-standing");
    const result = await readMemberEvidence(world, "org", "cat", "member", grants);
    expect(responses).toHaveLength(0);
    expect(JSON.stringify(result)).not.toContain("secret-token");
    return result;
  }

  test.each([
    ["active", "admin", { kind: "active", role: "admin" }],
    ["active", "member", { kind: "active", role: "member" }],
    ["pending", "admin", { kind: "pending" }],
  ] as const)("keeps organization standing independent of repository standing (%s %s)", async (state, role, observed) => {
    const result = await observe([
      membership(state, role),
      Response.json([invitation]),
      Response.json({ permission: "read", role_name: "triage", user: { login: "cat" } }),
    ]);
    expect(result.organizationMembership.observed).toEqual(observed);
    expect(result.repositoryStandings[0]).toMatchObject({
      invitation: { kind: "open", id: 42, permissions: "read" },
      access: { kind: "effective", roleName: "triage", basePermission: "read" },
    });
    expect(result.convergenceReason).toBe("github-invitation-pending");
  });

  test.each([
    ["pull", "read", "read"],
    ["push", "write", "write"],
    ["write", "maintain", "write"],
    ["read", "Custom role", "read"],
  ] satisfies [string, string, "read" | "write"][])("preserves role %s / %s", async (permission, roleName, basePermission) => {
    const result = await observe([
      membership("active", "member"), Response.json([]),
      Response.json({ permission, role_name: roleName }),
    ]);
    expect(result.repositoryStandings[0]?.access).toEqual({ kind: "effective", roleName, basePermission });
  });

  test.each([
    [401, "unauthorized"], [403, "forbidden"], [404, "not-found"], [429, "rate-limited"],
  ])("keeps HTTP %i unavailable and sanitizes the response", async (status, reason) => {
    const result = await observe([
      new Response("secret-token", { status, headers: { "x-ignored": "secret-token" } }),
      Response.json([]), Response.json({ permission: "none", role_name: "none", user: null }),
    ]);
    expect(result.organizationMembership.observed).toEqual({ kind: "unavailable", reason: `github-read-${reason}` });
    expect(result.repositoryStandings[0]?.access).toEqual({ kind: "none" });
  });

  test("uses the admitted named path for a numeric continuation", async () => {
    const result = await observe([
      membership("active", "member"),
      Response.json([], { headers: { link: '<https://example.com/api/v3/repositories/123/invitations?per_page=100&page=2>; rel="next"' } }),
      Response.json([{}, invitation]),
      Response.json({ permission: "none", role_name: "none" }),
    ]);
    expect(calls[2]).toBe("https://example.com/api/v3/repos/org/docs/invitations?per_page=100&page=2");
    expect(result.repositoryStandings[0]?.invitation.kind).toBe("open");
    expect(result.repositoryStandings[0]?.access.kind).toBe("none");
  });

  test.each([
    "https://elsewhere.example/api/v3/repositories/123/invitations",
    "https://example.com/repositories/123/invitations",
    "https://example.com/api/v3/repos/org/another/invitations",
  ])("rejects an unsafe continuation %s", async (url) => {
    const result = await observe([
      membership("active", "member"),
      Response.json([], { headers: { link: `<${url}?per_page=100&page=2>; rel="next"` } }),
      Response.json({ permission: "read", role_name: "secret-token" }),
    ]);
    expect(calls).toHaveLength(3);
    expect(calls[2]).toEndWith("/collaborators/cat/permission");
    expect(result.repositoryStandings[0]).toMatchObject({
      invitation: { kind: "unavailable" }, access: { kind: "unavailable" },
    });
  });

  test("caps pagination while retaining independent access", async () => {
    const pages = [2, 3, 4].map(page => Response.json([], { headers: {
      link: `<?per_page=100&page=${page}>; rel="next"`,
    } }));
    const result = await observe([
      membership("active", "member"), ...pages, Response.json({
        permission: "read", role_name: "read", ignored: "secret-token",
      }),
    ]);
    expect(calls).toHaveLength(5);
    expect(result.repositoryStandings[0]).toMatchObject({
      invitation: { kind: "unavailable", reason: "github-read-incomplete" },
      access: { kind: "effective" },
    });
  });

  test("marks a body read that runs past its deadline unavailable", async () => {
    const controller = new AbortController();
    const timeout = spyOn(AbortSignal, "timeout").mockReturnValueOnce(controller.signal);
    const body = new ReadableStream<Uint8Array>({
      pull() { controller.abort(); },
    }, { highWaterMark: 0 });
    try {
      const result = await observe([new Response(body)], []);
      expect(result.organizationMembership.observed).toEqual({
        kind: "unavailable", reason: "github-read-deadline",
      });
    } finally {
      timeout.mockRestore();
    }
  });

  test("reports malformed and mismatched responses independently", async () => {
    const result = await observe([
      new Response("{"),
      new Error("redirect failed: secret-token"),
      Response.json({ permission: "read", role_name: "read", user: { login: "someone-else" } }),
    ]);
    expect(result.organizationMembership.observed.kind).toBe("unavailable");
    expect(result.repositoryStandings[0]).toMatchObject({
      invitation: { kind: "unavailable" }, access: { kind: "unavailable" },
    });
  });
});
