import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { EMAIL_ADDRESS_PATTERN } from "../../_internal/email-address.ts";
import {
  captured,
  loadGithubOrganization,
  loadGithubProvider,
  namingTag,
  resetCaptured,
  resolveOutput,
} from "./load-github-organization";

const providerWorld = {
  GH_TOKEN: "secret-token",
  GITHUB_BASE_URL: "https://github.example.com/api/v3/",
  GITHUB_TOKEN_SCOPES: ["repo", "admin:org"],
};

const originalFetch = globalThis.fetch;
let reportingRequests: string[];

beforeEach(() => {
  resetCaptured();
  reportingRequests = [];
  globalThis.fetch = (async (input: URL) => {
    reportingRequests.push(input.pathname);
    if (input.pathname.includes("/memberships/")) {
      const login = input.pathname.split("/").pop();
      return Response.json({
        organization: { login: "systemsway" },
        user: { login },
        state: "active",
        role: login === "octocat" ? "admin" : "member",
      });
    }
    if (input.pathname.endsWith("/invitations")) return Response.json([]);
    if (input.pathname.includes("/docs/")) {
      return Response.json({ permission: "read", role_name: "read" });
    }
    return Response.json({ permission: "write", role_name: "maintain" });
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("github organization integration", () => {
  test("declares the closed entity schemas", async () => {
    const integration = (await loadGithubOrganization()).default;
    expect(integration.opts.configurationSchema.parse({
      organizationLogin: "systemsway",
      billingEmail: "billing@example.com",
      displayName: "Systemsway",
    })).toEqual({
      organizationLogin: "systemsway",
      billingEmail: "billing@example.com",
      displayName: "Systemsway",
    });
    expect(integration.opts.memberScopeSchema.parse({
      username: "octocat",
    })).toEqual({ username: "octocat", role: "member", repositories: [] });
    for (const permission of ["pull", "triage", "push", "maintain", "admin"] as const) {
      expect(integration.opts.memberScopeSchema.parse({
        username: "octocat",
        repositories: [{ name: `repo-${permission}`, permission }],
      }).repositories?.[0]).toEqual({ name: `repo-${permission}`, permission });
    }
    expect(() => integration.opts.memberScopeSchema.parse({
      username: "octocat",
      role: "outside-collaborator",
    })).toThrow();
    expect(() => integration.opts.memberScopeSchema.parse({
      username: "octocat",
      repositories: [{ name: "docs", permission: "write" }],
    })).toThrow();
    expect(() => integration.opts.memberScopeSchema.parse({
      username: "octocat",
      repositories: [
        { name: "docs", permission: "pull" },
        { name: "docs", permission: "push" },
      ],
    })).toThrow();
  });

  test("admits the first-owner observation document and the managed settings document", async () => {
    const integration = (await loadGithubOrganization()).default;
    const login = { organizationLogin: "systemsway" };
    expect(integration.opts.configurationSchema.parse(login)).toEqual(login);
    const managed = { ...login, billingEmail: "billing@example.com", displayName: "Systemsway" };
    expect(integration.opts.configurationSchema.parse(managed)).toEqual(managed);
    expect(integration.opts.configurationSchema.safeParse({ ...login, billingEmail: "billing@example.com" }).success).toBe(false);
    expect(integration.opts.configurationSchema.safeParse({ ...login, displayName: "Systemsway" }).success).toBe(false);
    expect(integration.opts.configurationSchema.safeParse({ ...login, extra: true }).success).toBe(false);
    const floor = {
      username: "octocat",
      role: "admin",
      mode: "nonexclusive-floor",
      repositories: [{ name: "docs", permission: "pull", mode: "nonexclusive-floor" }],
    } as const;
    expect(integration.opts.memberScopeSchema.parse(floor) as unknown).toEqual(floor);
    expect(integration.opts.memberScopeSchema.safeParse({ ...floor, mode: "exclusive" }).success).toBe(false);
    const schemas = integration.getPortableSchemas().schemas;
    expect(schemas.configuration).toMatchObject({
      required: ["organizationLogin"],
      oneOf: [
        { required: ["billingEmail", "displayName"] },
        { not: { anyOf: [{ required: ["billingEmail"] }, { required: ["displayName"] }] } },
      ],
    });
    expect(schemas.member_allocation.properties).toMatchObject({
      mode: { const: "nonexclusive-floor" },
      repositories: { items: { properties: { mode: { const: "nonexclusive-floor" } } } },
    });
  });

  test.each([
    ["admin", 789, 111, "admin", 200, "converged"],
    ["admin", 123, 111, "read", 200, "converged"],
    ["member", 789, 111, "admin", 200, "pending"],
    ["admin", 789, 999, "admin", 200, "pending"],
    ["admin", 789, 111, "admin", 403, "pending"],
    ["admin", 789, 111, "admin", 404, "pending"],
    ["admin", 789, 111, "admin", 429, "pending"],
    ["admin", 789, 111, "none", 200, "pending"],
    ["admin", 789, 111, "ambiguous", 200, "pending"],
  ] as const)("observes floors without registering grants (%s, %i, %i, %s, %i)", async (role, subjectId, mainId, grade, status, standing) => {
    const declaration = (await loadGithubProvider()).default;
    const integration = (await loadGithubOrganization()).default;
    const realization = integration.realizations.github!;
    const subject = { id: subjectId, login: "octocat" };
    const organization = { id: 456, login: "systemsway", type: "Organization" };
    const repositories = [{ name: "main", id: "111" }, { name: "infra-components", id: "222" }] as const;
    const requests: string[] = [];
    globalThis.fetch = (async (url: URL, init?: RequestInit) => {
      expect(url.origin).toBe("https://api.github.com");
      expect(init?.method ?? "GET").toBe("GET");
      requests.push(url.pathname);
      switch (url.pathname) {
        case "/user": return Response.json({ id: 123 }, { headers: { "x-oauth-scopes": "admin:org, repo" } });
        case "/orgs/systemsway": return Response.json(organization);
        case "/users/octocat": return Response.json(subject);
        case "/orgs/systemsway/memberships/octocat": return Response.json({ organization, user: subject, state: "active", role });
        case "/repos/systemsway/main": return Response.json({ id: mainId, name: "main", owner: organization });
        case "/repos/systemsway/infra-components": return Response.json({ id: 222, name: "infra-components", owner: organization });
        case "/repos/systemsway/main/collaborators/octocat/permission":
          return Response.json({ user: subject, permission: grade, role_name: grade }, { status });
        case "/repos/systemsway/infra-components/collaborators/octocat/permission":
          return Response.json({ user: subject, permission: "admin", role_name: "admin" });
        default: throw new Error("unexpected synthetic GET");
      }
    }) as typeof fetch;
    const initialized = await declaration.initialize({ GH_TOKEN: "secret-token" }, { client: null });
    if (initialized.outcome !== "initialized") throw new Error("initialization failed");
    const context = { organizationId: "org", integrationName: "github", memberId: "member", $: namingTag };
    const provider = await initialized.world.openOrganizationObservation!({
      organizationId: context.organizationId, integrationName: context.integrationName, memberId: context.memberId,
      actorId: "123", target: { id: "456", login: "systemsway" },
      subject: { id: String(subjectId), login: subject.login }, repositories: [...repositories],
    });
    const state = {};
    const allocation = {
      username: subject.login, role: "admin", mode: "nonexclusive-floor",
      repositories: repositories.map(({ name }) => ({ name, permission: "pull", mode: "nonexclusive-floor" })),
    };
    try {
      await expect(realization.provision({
        ...context, configuration: { organizationLogin: "systemsway" }, state, provider,
        memberScopes: { [context.memberId]: { ...allocation, repositories: [
          allocation.repositories[0], { ...allocation.repositories[0], name: "MAIN" },
        ] } },
      })).rejects.toThrow("github-observation-provision-refused");
      expect(requests).toEqual(["/user", "/user", "/user"]);
      const provisioned = await realization.provision({
        ...context, configuration: { organizationLogin: "systemsway" }, state, provider,
        memberScopes: { [context.memberId]: allocation },
      });
      expect(integration.opts.outputSchema.parse(resolveOutput(provisioned))).toMatchObject({
        externalOrganizationId: "456", externalMembershipId: null,
      });
      const observed = integration.opts.outputSchema.parse(resolveOutput(await realization.provisionMember({ ...context, state, memberScope: allocation, provider })));
      expect(observed).toMatchObject({
        externalPrincipalLogin: subject.login, externalMembershipId: null, convergenceStanding: standing,
        observation: { subject: { id: String(subjectId) }, repositories: repositories.map(({ name }) => ({
          name, direct: { presence: "unknown", grade: "unknown" },
        })) },
      });
      expect(JSON.stringify(observed)).not.toContain("secret-token");
      expect(state).toEqual({ organizationLogin: "systemsway", externalOrganizationId: "456" });
      expect(requests).toContain("/repos/systemsway/infra-components/collaborators/octocat/permission");
      const mainPermission = "/repos/systemsway/main/collaborators/octocat/permission";
      if (mainId === 111) expect(requests).toContain(mainPermission);
      else expect(requests).not.toContain(mainPermission);
      expect(observed.observation?.repositories?.[1]).toMatchObject({
        name: "infra-components",
        effective: { kind: "effective", roleName: "admin", basePermission: "admin" },
        satisfied: true,
        inherited: role === "admin" ? "organization-admin" : "unknown",
      });
      expect(captured.githubProviders).toEqual([]);
      expect(captured.githubOrganizationSettings).toEqual([]);
      expect(captured.githubMemberships).toEqual([]);
      expect(captured.githubRepositoryCollaborators).toEqual([]);
    } finally {
      provider.observation.close();
    }
  });

  test("projects the existing member allocation without requiring repositories", async () => {
    const integration = (await loadGithubOrganization()).default;
    const schema = integration.getPortableSchemas().schemas.member_allocation;
    expect(schema.required).toEqual(["username", "role"]);
    expect(schema.properties).toMatchObject({
      repositories: {
        type: "array",
        default: [],
        items: { required: ["name", "permission"] },
      },
    });
  });

  test("binds the root declaration and exact capability demand", async () => {
    const integration = (await loadGithubOrganization()).default;
    const declaration = (await loadGithubProvider()).default;
    expect(Object.keys(integration.realizations)).toEqual(["github"]);
    expect(typeof integration.realizations["github"]!.provision).toBe("function");
    expect(typeof integration.realizations["github"]!.provisionMember).toBe("function");
    expect(integration.realizations["github"]!.provisionBranch).toBeUndefined();
    expect(integration.opts.organizationScopeSchema).toBeUndefined();
    expect(integration.opts.branchScopeSchema).toBeUndefined();
    expect(integration.realizations.github?.declaration).toBe(declaration);
    expect(integration.realizations.github?.demandedCapabilities).toEqual([
      "organization-membership-invitations",
      "organization-settings",
      "repository-collaborator-administration",
    ]);
  });

  test("resolves distinct organization IDs through one authenticated actor", async () => {
    const integration = (await loadGithubOrganization()).default;
    const declaration = (await loadGithubProvider()).default;
    const requests: string[] = [];
    globalThis.fetch = (async (url: URL, init: RequestInit) => {
      requests.push(url.href);
      expect(new Headers(init.headers).get("authorization")).toBe("Bearer secret-token");
      expect(init.redirect).toBe("error");
      switch (url.pathname) {
        case "/api/v3/user": return Response.json({ id: 123 });
        case "/api/v3/orgs/first-org": return Response.json({ login: "First-Org", id: 456 });
        case "/api/v3/orgs/second-org": return Response.json({ login: "second-org", id: 789 });
        default: throw new Error("unexpected request");
      }
    }) as typeof fetch;

    const initialized = await declaration.initialize({
      GH_TOKEN: "secret-token",
      GITHUB_BASE_URL: "https://GITHUB.example.com:443/",
    }, { client: null });
    if (initialized.outcome !== "initialized") throw new Error("initialization failed");
    const service = "https://github.example.com/api/v3/";
    expect(initialized.bindingAuthority).toEqual({ service, subjectKind: "user", subjectId: "123" });
    const resolve = integration.realizations.github!.resolveWorldCoordinate!;
    for (const [organizationLogin, id] of [["first-org", "456"], ["second-org", "789"]]) {
      await expect(resolve({
        configuration: { organizationLogin, billingEmail: "billing@example.com", displayName: "Test" },
        provider: initialized.world,
      })).resolves.toEqual({ service, container_kind: "organization", container_id: id });
    }
    expect(requests).toEqual(["user", "orgs/first-org", "orgs/second-org"].map(path => service + path));
  });

  test.each([
    [Response.json({ login: "other-org", id: 456 }), "target-refused"],
    [Response.json({ login: "systemsway", id: "456" }), "target-unavailable"],
    [new Response("secret-token"), "target-unavailable"],
    [new Response("secret-token", { status: 404 }), "target-refused"],
    [new Response("secret-token", { status: 429 }), "target-unavailable"],
    [new Response("secret-token", { status: 503 }), "target-unavailable"],
    [new Error("secret-token"), "target-unavailable"],
  ] as const)("returns a fixed refusal for unusable organization evidence %#", async (evidence, refusal) => {
    const integration = (await loadGithubOrganization()).default;
    const transport: typeof fetch = Object.assign(
      async (): Promise<Response> => {
        if (evidence instanceof Error) throw evidence;
        return evidence;
      },
      { preconnect: originalFetch.preconnect },
    );
    globalThis.fetch = transport;
    await expect(integration.realizations.github!.resolveWorldCoordinate!({
      configuration: {
        organizationLogin: "systemsway",
        billingEmail: "billing@example.com",
        displayName: "Test",
      },
      provider: providerWorld,
    })).resolves.toEqual({ refusal });
  });

  test("refuses an invalid organization login before sending credentials", async () => {
    const integration = (await loadGithubOrganization()).default;
    await expect(integration.realizations.github!.resolveWorldCoordinate!({
      configuration: {
        organizationLogin: "../secret-token",
        billingEmail: "billing@example.com",
        displayName: "Test",
      },
      provider: providerWorld,
    })).resolves.toEqual({ refusal: "target-refused" });
    expect(reportingRequests).toEqual([]);
  });

  test("provisions organization settings and records external organization identity", async () => {
    const integration = (await loadGithubOrganization()).default;
    const realization = integration.realizations.github!;
    const state: Record<string, unknown> = {};
    const outputs = await realization.provision({
      organizationId: "platform-org",
      integrationName: "source-control",
      $: namingTag,
      configuration: {
        organizationLogin: "systemsway",
        billingEmail: "billing@example.com",
        displayName: "Systemsway",
      },
      state,
      provider: providerWorld,
      memberScopes: {},
    } as never);

    expect(captured.githubProviders).toHaveLength(1);
    expect(resolveOutput(captured.githubProviders[0]?.args)).toMatchObject({
      owner: "systemsway",
      baseUrl: "https://github.example.com/api/v3/",
    });
    expect(captured.githubOrganizationSettings).toHaveLength(1);
    expect(captured.githubOrganizationSettings[0]?.args).toEqual({
      billingEmail: "billing@example.com",
      name: "Systemsway",
    });
    expect(resolveOutput(outputs)).toEqual({
      externalOrganizationLogin: "systemsway",
      externalOrganizationId: expect.any(String),
      externalPrincipalLogin: null,
      externalMembershipId: null,
    });
    expect(resolveOutput(state)).toEqual({
      organizationLogin: "systemsway",
      organizationSettingsId: expect.any(String),
    });
  });

  test("allocates membership and one repository standing per declared grant", async () => {
    const integration = (await loadGithubOrganization()).default;
    const realization = integration.realizations.github!;
    const outputs = await realization.provisionMember({
      organizationId: "platform-org",
      integrationName: "source-control",
      memberId: "principal-123",
      $: namingTag,
      memberScope: {
        username: "octocat",
        role: "admin",
        repositories: [
          { name: "docs", permission: "pull" },
          { name: "platform", permission: "maintain" },
        ],
      },
      state: {
        organizationLogin: "systemsway",
        organizationSettingsId: "settings-123",
      },
      provider: providerWorld,
    } as never);

    expect(captured.githubProviders).toHaveLength(1);
    expect(captured.githubMemberships).toHaveLength(1);
    expect(captured.githubMemberships[0]?.args).toEqual({
      username: "octocat",
      role: "admin",
    });
    expect(captured.githubRepositoryCollaborators.map(({ name, args }) => ({ name, args })))
      .toEqual([
        {
          name: "repository-docs",
          args: { repository: "docs", username: "octocat", permission: "pull" },
        },
        {
          name: "repository-platform",
          args: {
            repository: "platform",
            username: "octocat",
            permission: "maintain",
          },
        },
      ]);
    for (const collaborator of captured.githubRepositoryCollaborators) {
      expect(collaborator.opts?.provider).toBeDefined();
      expect(collaborator.opts?.dependsOn).toBeDefined();
    }
    const resolved = Object.fromEntries(await Promise.all(
      Object.entries(outputs as Record<string, { promise(): Promise<unknown> }>).map(
        async ([key, value]) => [key, await value.promise()],
      ),
    ));
    expect(integration.opts.outputSchema.parse(resolved)).toEqual({
      externalOrganizationLogin: "systemsway",
      externalOrganizationId: "settings-123",
      externalPrincipalLogin: "octocat",
      externalMembershipId: "member-external-id",
      organizationMembership: { requestedRole: "admin", observed: { kind: "active", role: "admin" } },
      repositoryStandings: [
        {
          repository: "docs",
          grantResourceId: "repository-docs-external-id",
          requestedPermission: "pull",
          invitation: { kind: "no-open-invitation" },
          access: { kind: "effective", roleName: "read", basePermission: "read" },
        },
        {
          repository: "platform",
          grantResourceId: "repository-platform-external-id",
          requestedPermission: "maintain",
          invitation: { kind: "no-open-invitation" },
          access: { kind: "effective", roleName: "maintain", basePermission: "write" },
        },
      ],
      convergenceStanding: "converged",
      convergenceReason: "github-standing-matches",
    });
    expect(reportingRequests).toHaveLength(5);
  });

  test("allocates no repository standing when repositories default to empty", async () => {
    const integration = (await loadGithubOrganization()).default;
    const realization = integration.realizations.github!;
    const allocation = integration.opts.memberScopeSchema.parse({ username: "hubot" });
    const outputs = await realization.provisionMember({
      organizationId: "platform-org",
      integrationName: "source-control",
      memberId: "principal-456",
      $: namingTag,
      memberScope: allocation,
      state: {
        organizationLogin: "systemsway",
        organizationSettingsId: "settings-123",
      },
      provider: providerWorld,
    } as never);
    expect(captured.githubMemberships).toHaveLength(1);
    expect(captured.githubRepositoryCollaborators).toHaveLength(0);
    expect(await outputs?.repositoryStandings?.promise()).toEqual([]);
    expect(reportingRequests).toEqual(["/api/v3/orgs/systemsway/memberships/hubot"]);
  });
});

test("projects only RE2-safe email constraints", async () => {
  const integration = (await loadGithubOrganization()).default;
  const schemas = integration.getPortableSchemas().schemas as Record<string, unknown>;
  expect(JSON.stringify(schemas)).not.toMatch(/\(\?(?:=|!|<=|<!)/);
  for (const path of [
    "configuration.properties.billingEmail",
  ]) {
    const node = path.split(".").reduce<any>((value, key) => value?.[key], schemas);
    expect(node?.pattern).toBe(EMAIL_ADDRESS_PATTERN.source);
  }
  for (const address of ["billing@example.com", "first.last+tag@sub.example.co"]) {
    expect(EMAIL_ADDRESS_PATTERN.test(address)).toBe(true);
    expect(integration.opts.configurationSchema.safeParse({ organizationLogin: "systemsway", billingEmail: address, displayName: "Systemsway" }).success).toBe(true);
  }
  for (const junk of ["not-an-email", "a@b", "@example.com", "a b@example.com", "a@-example.com", "a@example..com"]) {
    expect(EMAIL_ADDRESS_PATTERN.test(junk)).toBe(false);
    expect(integration.opts.configurationSchema.safeParse({ organizationLogin: "systemsway", billingEmail: junk, displayName: "Systemsway" }).success).toBe(false);
  }
});
