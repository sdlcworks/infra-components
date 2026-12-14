import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  captured,
  loadGitlabGroup,
  loadGitlabProvider,
  namingTag,
  resetCaptured,
} from "./load-gitlab-group";

const providerWorld = {
  GITLAB_TOKEN: "never-print-this",
  GITLAB_BASE_URL: "https://gitlab.example.com/api/v4/",
  GITLAB_USER_ID: 42,
  GITLAB_USERNAME: "service-account",
  GITLAB_TOKEN_SCOPES: ["api"],
};

const originalFetch = globalThis.fetch;
const root = { id: 321, full_path: "systemsway", parent_id: null };
const routes = {
  "groups/systemsway": root,
  "groups/321": root,
  "groups/322": { id: 322, full_path: "systemsway/product", parent_id: 321 },
  "projects/systemsway%2Fproduct%2Fapi": {
    id: 44, path_with_namespace: "systemsway/product/api", namespace: { id: 322, kind: "group" },
  },
  "projects/systemsway%2Fwebsite": {
    id: 45, path_with_namespace: "systemsway/website", namespace: { id: 321, kind: "group" },
  },
};
const requests: string[] = [];
function mockGitLab(extra: Record<string, unknown> = {}) {
  const responses: Record<string, unknown> = { ...routes, ...extra };
  globalThis.fetch = (async (input: URL | string) => {
    const endpoint = String(input).replace(providerWorld.GITLAB_BASE_URL, "");
    requests.push(endpoint);
    return endpoint in responses ? Response.json(responses[endpoint]) : new Response(null, { status: 404 });
  }) as typeof fetch;
}
beforeEach(() => {
  resetCaptured();
  requests.length = 0;
  mockGitLab();
});
afterEach(() => { globalThis.fetch = originalFetch; });

const context = {
  organizationId: "platform-org",
  integrationName: "source-control",
  $: namingTag,
  provider: providerWorld,
};
const allocationContext = {
  ...context,
  memberId: "principal-123",
  state: { groupId: 321, groupPath: "systemsway" },
};
const projects = [
  { path: "systemsway/product/api", accessLevel: "developer" },
  { path: "systemsway/website", accessLevel: "maintainer" },
];
const allocation = { userId: 42, groupAccessLevel: "guest", projects };

async function testimony(outputs: Record<string, { promise(): Promise<unknown> }>) {
  return JSON.parse(JSON.stringify(Object.fromEntries(await Promise.all(
    Object.entries(outputs).map(async ([key, output]) => [key, await output.promise()]),
  ))));
}

describe("gitlab group integration", () => {
  test("declares closed configuration, allocation, and access-grade schemas", async () => {
    const integration = (await loadGitlabGroup()).default;
    expect(integration.opts.configurationSchema.parse({ groupPath: "systemsway" }))
      .toEqual({ groupPath: "systemsway" });
    for (const groupPath of ["", "   ", "systemsway/", "parent/child"]) {
      expect(() => integration.opts.configurationSchema.parse({ groupPath })).toThrow();
    }

    const admitted = {
      userId: 42,
      groupAccessLevel: "guest",
      projects: [
        { path: "systemsway/product/api", accessLevel: "developer" },
        { path: "systemsway/website", accessLevel: "maintainer" },
      ],
    } satisfies ReturnType<typeof integration.opts.memberScopeSchema.parse>;
    expect(integration.opts.memberScopeSchema.parse(admitted)).toEqual(admitted);
    expect(integration.opts.memberScopeSchema.parse({
      userId: 42,
      groupAccessLevel: "minimal",
    }).projects).toEqual([]);

    for (const level of [
      "minimal",
      "guest",
      "planner",
      "reporter",
      "developer",
      "maintainer",
      "owner",
    ]) {
      expect(integration.opts.memberScopeSchema.safeParse({
        userId: 42,
        groupAccessLevel: level,
      }).success).toBe(true);
    }
    for (const allocation of [
      { userId: 0, groupAccessLevel: "guest" },
      { userId: 1.5, groupAccessLevel: "guest" },
      { userId: 42, groupAccessLevel: "unknown" },
      { userId: 42, groupAccessLevel: "guest", projects: [{ path: "", accessLevel: "developer" }] },
      { userId: 42, groupAccessLevel: "guest", projects: [{ path: "website", accessLevel: "developer" }] },
      { userId: 42, groupAccessLevel: "guest", projects: [{ path: "/systemsway/api", accessLevel: "developer" }] },
      { userId: 42, groupAccessLevel: "guest", projects: [{ path: "systemsway/api", accessLevel: "unknown" }] },
      {
        userId: 42,
        groupAccessLevel: "guest",
        projects: [
          { path: "systemsway/api", accessLevel: "developer" },
          { path: "systemsway/api", accessLevel: "maintainer" },
        ],
      },
      { userId: 42, groupAccessLevel: "guest", projects: [{ path: "systemsway/api", accessLevel: "guest" }] },
      { userId: 42, groupAccessLevel: "developer", projects: [{ path: "systemsway/api", accessLevel: "reporter" }] },
      { userId: 42, groupAccessLevel: "owner", projects: [{ path: "systemsway/api", accessLevel: "maintainer" }] },
    ]) {
      expect(integration.opts.memberScopeSchema.safeParse(allocation).success).toBe(false);
    }
    for (const [groupAccessLevel, accessLevel] of [
      ["minimal", "guest"],
      ["reporter", "developer"],
    ]) {
      expect(integration.opts.memberScopeSchema.safeParse({
        userId: 42,
        groupAccessLevel,
        projects: [{ path: "systemsway/api", accessLevel }],
      }).success).toBe(true);
    }
  });

  test("binds only the gitlab declaration and exact capabilities", async () => {
    const integration = (await loadGitlabGroup()).default;
    const declaration = (await loadGitlabProvider()).default;
    expect(Object.keys(integration.realizations)).toEqual(["gitlab"]);
    expect(typeof integration.realizations["gitlab"]!.provision).toBe("function");
    expect(typeof integration.realizations["gitlab"]!.provisionMember).toBe("function");
    expect(integration.realizations["gitlab"]!.provisionBranch).toBeUndefined();
    expect(integration.opts.organizationScopeSchema).toBeUndefined();
    expect(integration.opts.branchScopeSchema).toBeUndefined();
    expect(integration.realizations.gitlab?.declaration).toBe(declaration);
    expect(integration.realizations.gitlab?.demandedCapabilities).toEqual([
      "group-membership-administration",
      "project-access-administration",
    ]);
  });

  test("provisions the retained group identity and emits JSON-safe testimony", async () => {
    const integration = (await loadGitlabGroup()).default;
    const state = {};
    const outputs = await integration.realizations.gitlab!.provision({
      ...context, configuration: { groupPath: "systemsway" }, state, memberScopes: {},
    });
    expect(requests).toEqual(["groups/systemsway"]);
    expect(state).toEqual({ groupId: 321, groupPath: "systemsway" });
    expect(captured.gitlabResources.map(resource => resource.name)).toEqual(["provider"]);
    const parsed = integration.opts.outputSchema.parse(await testimony(outputs));
    expect(parsed).toMatchObject({
      externalGroupId: 321, groupMembership: null, projectElevations: [], convergenceStanding: "converged",
    });
    await expect(integration.realizations.gitlab!.provision({
      ...context, configuration: { groupPath: "systemsway" },
      state: { groupId: 320, groupPath: "systemsway" }, memberScopes: {},
    })).rejects.toThrow("gitlab-stewarded-group-mismatch");
  });

  test("rejects a different member's out-of-scope project before registering grants", async () => {
    const integration = (await loadGitlabGroup()).default;
    await expect(integration.realizations.gitlab!.provision({
      ...context, configuration: { groupPath: "systemsway" }, state: {},
      memberScopes: {
        first: allocation,
        last: { ...allocation, projects: [{ path: "systemsway-other/api", accessLevel: "developer" }] },
      },
    })).rejects.toThrow("gitlab-project-outside-group");
    expect(requests).toEqual(["groups/systemsway"]);
    expect(captured.gitlabResources).toEqual([]);
  });

  test("rejects a shared project whose canonical namespace belongs to another group", async () => {
    const integration = (await loadGitlabGroup()).default;
    mockGitLab({
      "projects/systemsway%2Fwebsite": {
        id: 45, path_with_namespace: "systemsway/website", namespace: { id: 700, kind: "group" },
      },
      "groups/700": { id: 700, full_path: "foreign", parent_id: null },
    });
    await expect(integration.realizations.gitlab!.provisionMember({
      ...allocationContext, memberScope: allocation,
    })).rejects.toThrow("gitlab-project-outside-group");
    expect(captured.gitlabResources).toEqual([]);
  });

  test("refuses invalid path coordinates, duplicate project identities, and missing ancestry", async () => {
    const integration = (await loadGitlabGroup()).default;
    for (const path of [
      "systemsway/../api", "systemsway/a%2Fb", "systemsway/a\\b",
      "systemsway//api", "systemsway/api?x", "systemsway/api#x", "systemsway/api\n",
    ]) {
      await expect(integration.realizations.gitlab!.provisionMember({
        ...allocationContext,
        memberScope: { ...allocation, projects: [{ path, accessLevel: "developer" }] },
      })).rejects.toThrow();
    }
    expect(requests).toEqual([]);
    mockGitLab({
      "projects/systemsway%2Fwebsite": {
        ...routes["projects/systemsway%2Fwebsite"], id: 44,
      },
    });
    await expect(integration.realizations.gitlab!.provisionMember({
      ...allocationContext, memberScope: allocation,
    })).rejects.toThrow("gitlab-project-duplicate");
    mockGitLab({ "groups/322": { id: 322, full_path: "systemsway/product", parent_id: 999 } });
    await expect(integration.realizations.gitlab!.provisionMember({
      ...allocationContext, memberScope: allocation,
    })).rejects.toThrow("gitlab-project-scope-unavailable");
    expect(captured.gitlabResources).toEqual([]);
  });

  test("uses numeric project identity after a permutation and publishes observed roles", async () => {
    const integration = (await loadGitlabGroup()).default;
    const member = (grade: number, membership_state = "active") => ({
      id: 42, state: "active", access_level: grade, membership_state,
    });
    mockGitLab({
      "groups/321/members/42": member(10),
      "groups/321/members/all/42": member(10),
      "projects/44/members/42": member(20),
      "projects/44/members/all/42": member(40),
      "projects/45/members/42": member(40, "awaiting"),
    });
    for (const declarations of [projects, [...projects].reverse()]) {
      resetCaptured();
      const outputs = await integration.realizations.gitlab!.provisionMember({
        ...allocationContext, memberScope: { ...allocation, projects: declarations },
      });
      const evidence = integration.opts.outputSchema.parse(await testimony(outputs));
      expect(captured.gitlabResources.map(({ name }) => name)).toEqual([
        "provider", "member", "project-id-44", "project-id-45",
      ]);
      expect(captured.gitlabResources.slice(2).map(resource => resource.args.project)).toEqual(["44", "45"]);
      expect(evidence.convergenceReason).toBe("gitlab-standing-unavailable");
      expect(evidence.projectElevations).toMatchObject([
        { externalProjectId: 44, accessLevel: "reporter", effective: { kind: "held", accessLevel: "maintainer" } },
        { externalProjectId: 45, accessLevel: null, externalProjectMembershipId: null,
          direct: { kind: "pending" }, effective: { kind: "unavailable", reason: "gitlab-membership-not-visible" } },
      ]);
      expect(JSON.stringify(evidence)).not.toContain(providerWorld.GITLAB_TOKEN);
    }
  });
});
