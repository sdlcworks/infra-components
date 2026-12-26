import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { EMAIL_ADDRESS_PATTERN } from "../../_internal/email-address.ts";
import { generateKeyPairSync } from "node:crypto";
import {
  captured,
  loadGoogleWorkspaceDomain,
  loadGoogleWorkspaceProvider,
  namingTag,
  resetCaptured,
  resolveOutput,
} from "./load-google-workspace-domain";

const originalFetch = globalThis.fetch;
const world = {
  GOOGLE_SA_KEY: "sentinel-service-account",
  GOOGLE_ADMIN_SUBJECT: "admin@example.com",
};

beforeEach(resetCaptured);
afterEach(() => { globalThis.fetch = originalFetch; });

describe("google workspace domain integration", () => {
  test("declares closed schemas and the exact binding", async () => {
    const integration = (await loadGoogleWorkspaceDomain()).default;
    expect(integration.opts.configurationSchema.parse({ domain: "Example.COM" }))
      .toEqual({ domain: "Example.COM", orgUnitBase: "/SDLC", ownedGroups: [] });
    expect(integration.opts.memberScopeSchema.parse({
      primaryEmail: "Person@Example.com", givenName: "Person",
      familyName: "Example", orgUnitPath: "/SDLC",
    })).toMatchObject({ groups: [], licenseSkus: [], suspended: false });
    for (const domain of ["https://example.com", "example.com/path", "example.com:443", " example.com", ".example.com", "-bad.example"]) {
      expect(() => integration.opts.configurationSchema.parse({ domain })).toThrow();
    }
    expect(Object.keys(integration.realizations)).toEqual(["google-workspace"]);
    expect(typeof integration.realizations["google-workspace"]!.provision).toBe("function");
    expect(typeof integration.realizations["google-workspace"]!.provisionMember).toBe("function");
    expect(integration.realizations["google-workspace"]!.provisionBranch).toBeUndefined();
    expect(integration.opts.organizationScopeSchema).toBeUndefined();
    expect(integration.opts.branchScopeSchema).toBeUndefined();
    expect(integration.realizations["google-workspace"]?.declaration)
      .toBe((await loadGoogleWorkspaceProvider()).default);
    expect(integration.realizations["google-workspace"]?.demandedCapabilities).toEqual([
      "access-group-stewardship", "account-custody", "entitlement-assignment",
    ]);
  });

  test("provision captures normalized domain-container stewardship and credential-free public state", async () => {
    const integration = (await loadGoogleWorkspaceDomain()).default;
    const state: Record<string, unknown> = {};
    const outputs = await integration.realizations["google-workspace"]!.provision({
      organizationId: "org", integrationName: "workspace", $: namingTag,
      configuration: {
        domain: "Example.COM", customerId: "C0123", orgUnitBase: "/SDLC",
        ownedGroups: [
          { email: "Security@Example.COM", name: "Security" },
          { email: "engineering@example.com", name: "Engineering" },
        ],
      }, state, provider: world,
    } as never);

    expect(captured.dynamicResources).toHaveLength(1);
    expect(resolveOutput(captured.dynamicResources[0])).toMatchObject({
      kind: "GoogleWorkspaceDomainResource", name: "domain",
      args: {
        domain: "example.com", customerId: "C0123", orgUnitBase: "/SDLC",
        ownedGroups: [
          { email: "engineering@example.com", name: "Engineering" },
          { email: "security@example.com", name: "Security" },
        ],
        adminSubject: "admin@example.com",
      },
      opts: { additionalSecretOutputs: ["serviceAccountKey"] },
    });
    expect(resolveOutput(captured.dynamicResources[0]?.args.serviceAccountKey))
      .toBe("sentinel-service-account");
    expect(Object.keys(outputs).sort()).toEqual([
      "accountStanding", "commercialStanding", "convergenceReason", "convergenceStanding",
      "externalCustomerId", "externalDomain",
      "externalGroupIds", "externalPrimaryEmail", "externalPrincipalId", "groupMemberships",
      "licenseAssignments", "orgUnitPath",
    ].sort());
    expect(Object.keys(state).sort()).toEqual(["customerId", "domain", "orgUnitBase", "ownedGroupIds"].sort());
    expect(JSON.stringify({ outputs: resolveOutput(outputs), state: resolveOutput(state) }))
      .not.toContain("sentinel-service-account");
  });

  test("allocation captures account custody, OU placement, groups, and licenses", async () => {
    const integration = (await loadGoogleWorkspaceDomain()).default;
    const state = {
      domain: "example.com", customerId: "C0123", orgUnitBase: "/SDLC",
      ownedGroupIds: { "engineering@example.com": "g1", "security@example.com": "g2" },
    };
    const originalState = structuredClone(state);
    const outputs = await integration.realizations["google-workspace"]!.provisionMember({
      organizationId: "org", integrationName: "workspace", memberId: "member-1", $: namingTag,
      state, provider: world,
      memberScope: {
        primaryEmail: "Person@Example.com", givenName: "Person", familyName: "Example",
        orgUnitPath: "/SDLC/Engineering",
        groups: ["security@example.com", "engineering@example.com"],
        licenseSkus: [{ productId: "Google-Apps", skuId: "1010020027" }], suspended: false,
      },
    } as never);

    expect(captured.dynamicResources).toHaveLength(1);
    expect(resolveOutput(captured.dynamicResources[0])).toMatchObject({
      kind: "GoogleWorkspaceAccountResource", name: "member",
      args: {
        domain: "example.com", customerId: "C0123", orgUnitBase: "/SDLC",
        ownedGroupEmails: ["engineering@example.com", "security@example.com"],
        primaryEmail: "person@example.com", givenName: "Person", familyName: "Example",
        orgUnitPath: "/SDLC/Engineering",
        groups: ["engineering@example.com", "security@example.com"],
        licenseSkus: [{ productId: "Google-Apps", skuId: "1010020027" }],
        suspended: false, adminSubject: "admin@example.com",
      },
      opts: { additionalSecretOutputs: ["serviceAccountKey"] },
    });
    expect(JSON.stringify(resolveOutput(captured.dynamicResources[0]?.args))).not.toMatch(/password/i);
    expect(state).toEqual(originalState);
    expect(Object.keys(outputs).sort()).toEqual([
      "accountStanding", "commercialStanding", "convergenceReason", "convergenceStanding",
      "externalCustomerId", "externalDomain",
      "externalGroupIds", "externalPrimaryEmail", "externalPrincipalId", "groupMemberships",
      "licenseAssignments", "orgUnitPath",
    ].sort());
    expect(JSON.stringify(resolveOutput(outputs))).not.toContain("sentinel-service-account");
  });
});

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const credentials = {
  serviceAccountKey: JSON.stringify({
    client_email: "service@example.iam.gserviceaccount.com",
    private_key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    token_uri: "https://oauth2.googleapis.com/token",
  }), adminSubject: "admin@example.com",
};
const domainInput = {
  ...credentials, domain: "example.com", customerId: "C0123",
  orgUnitBase: "/SDLC", ownedGroups: [{ email: "engineering@example.com", name: "Engineering" }],
};
const accountInput = {
  ...credentials, domain: "example.com", customerId: "C0123", orgUnitBase: "/SDLC",
  ownedGroupEmails: ["engineering@example.com"], primaryEmail: "person@example.com",
  givenName: "Person", familyName: "Example", orgUnitPath: "/SDLC/Engineering",
  groups: ["engineering@example.com"], licenseSkus: [], suspended: false,
};

function worldRouter(route: (url: string, method: string, body?: string) => Response) {
  globalThis.fetch = (async (input, init) => {
    const url = String(input);
    if (url === "https://oauth2.googleapis.com/token") {
      return new Response(JSON.stringify({ access_token: "token" }), { status: 200 });
    }
    return route(url, init?.method ?? "GET", init?.body?.toString());
  }) as typeof fetch;
}

describe("google workspace reconciliation mechanics", () => {
  test("records whether stewarded containers were created or adopted", async () => {
    const { GoogleWorkspaceDomainProvider } = await loadGoogleWorkspaceDomain();
    let orgUnitCreated = false;
    let groupCreated = false;
    worldRouter((url, method) => {
      if (url.includes("/orgunits/")) return orgUnitCreated
        ? Response.json({ orgUnitId: "ou-created" }) : new Response(null, { status: 404 });
      if (url.endsWith("/orgunits") && method === "POST") {
        orgUnitCreated = true;
        return Response.json({});
      }
      if (url.includes("/groups/engineering%40example.com")) return groupCreated
        ? Response.json({ id: "group-observed", name: "Engineering" }) : new Response(null, { status: 404 });
      if (url.endsWith("/groups") && method === "POST") {
        groupCreated = true;
        return Response.json({ id: "ignored-write-response" });
      }
      throw new Error(`unexpected ${method} ${url}`);
    });
    const created = await new GoogleWorkspaceDomainProvider().create(domainInput);
    expect(created.outs).toMatchObject({
      orgUnitCreated: true, groupCreated: { "engineering@example.com": true },
      externalGroupIds: { "engineering@example.com": "group-observed" }, convergenceStanding: "converged",
    });

    worldRouter((url, method) => {
      if (url.includes("/orgunits/")) return new Response("{}", { status: 200 });
      if (url.includes("/groups/engineering%40example.com") && method === "GET") {
        return new Response(JSON.stringify({ id: "group-adopted" }), { status: 200 });
      }
      if (url.includes("/groups/engineering%40example.com") && method === "PATCH") {
        return new Response("{}", { status: 200 });
      }
      throw new Error(`unexpected ${method} ${url}`);
    });
    const adopted = await new GoogleWorkspaceDomainProvider().create(domainInput);
    expect(adopted.outs).toMatchObject({
      orgUnitCreated: false, groupCreated: { "engineering@example.com": false },
    });
  });

  test("rejects allocation boundary escapes before world access", async () => {
    let calls = 0;
    globalThis.fetch = (async () => { calls++; throw new Error("must not fetch"); }) as unknown as typeof fetch;
    const { GoogleWorkspaceAccountProvider } = await loadGoogleWorkspaceDomain();
    const provider = new GoogleWorkspaceAccountProvider();
    await expect(provider.create({ ...accountInput, primaryEmail: "person@notexample.com" }))
      .rejects.toThrow("google-workspace-primary-email-outside-domain");
    await expect(provider.create({ ...accountInput, orgUnitPath: "/Other" }))
      .rejects.toThrow("google-workspace-org-unit-outside-base");
    await expect(provider.create({ ...accountInput, groups: ["unmanaged@example.com"] }))
      .rejects.toThrow("google-workspace-group-not-owned");
    expect(calls).toBe(0);
  });

  const sku = { productId: "Google-Apps", skuId: "1010020027" };
  const user = {
    id: "immutable-123", primaryEmail: accountInput.primaryEmail,
    orgUnitPath: accountInput.orgUnitPath, suspended: false,
    name: { givenName: accountInput.givenName, familyName: accountInput.familyName },
  };

  test.each([true, false])("observes post-write account and entitlement standing (created: %s)", async (created) => {
    const { GoogleWorkspaceAccountProvider } = await loadGoogleWorkspaceDomain();
    const writes: string[] = [];
    let groupReads = 0;
    let licenseReads = 0;
    worldRouter((url, method) => {
      if (method !== "GET") writes.push(`${method} ${url}`);
      if (url.includes("/users/person%40example.com")) return created
        ? new Response(null, { status: 404 }) : Response.json(user);
      if (url.endsWith("/users") && method === "POST") return Response.json({ id: user.id });
      if (url.endsWith("/users/immutable-123") && method === "PATCH") return Response.json({});
      if (url.includes("/users/immutable-123?")) return Response.json(user);
      if (url.includes("/members/immutable-123")) return ++groupReads === 1 || !created
        ? new Response(null, { status: 404 }) : Response.json({ id: user.id });
      if (url.includes("/sku/") && method === "GET") {
        if (++licenseReads === 1) return new Response(null, { status: 404 });
        return created ? Response.json({ ...sku, userId: user.primaryEmail }) : new Response(null, { status: 503 });
      }
      if (method === "POST" && (url.endsWith("/members") || url.endsWith("/user"))) return new Response(null, { status: 409 });
      throw new Error(`unexpected ${method} ${url}`);
    });
    const result = await new GoogleWorkspaceAccountProvider().create({ ...accountInput, licenseSkus: [sku] });
    expect(result.id).toBe(user.id);
    expect(result.outs).toMatchObject({
      accountCreated: created, externalPrimaryEmail: user.primaryEmail, observedOrgUnitPath: user.orgUnitPath,
      accountStanding: "active", commercialStanding: created ? "seat" : null,
      groupMemberships: created ? accountInput.groups : [], licenseAssignments: created ? [sku] : [],
      convergenceStanding: created ? "converged" : "pending",
      convergenceReason: created ? null : "google-workspace-standing-unavailable",
    });
    expect(writes.filter((write) => write.endsWith("/users"))).toHaveLength(created ? 1 : 0);
    expect([groupReads, licenseReads]).toEqual([2, 2]);
  });

  test.each([true, false])("cessation uses current identity and confirmed managed access (available: %s)", async (available) => {
    const mutations: Array<{ url: string; method: string; body?: string }> = [];
    worldRouter((url, method, body) => {
      if (method !== "GET") {
        mutations.push({ url, method, body });
        return new Response(null, { status: 204 });
      }
      if (url.includes("/users/immutable-123?")) return Response.json({ ...user, primaryEmail: "renamed@example.com" });
      if (url.includes("/members/immutable-123")) return Response.json({ id: user.id });
      if (url.endsWith("/1010020027/user/renamed%40example.com")) return available
        ? Response.json({ ...sku, userId: "renamed@example.com" }) : new Response(null, { status: 403 });
      if (url.endsWith("/absent/user/renamed%40example.com")) return new Response(null, { status: 404 });
      throw new Error(`unexpected ${method} ${url}`);
    });
    const { GoogleWorkspaceAccountProvider } = await loadGoogleWorkspaceDomain();
    const deletion = new GoogleWorkspaceAccountProvider().delete(user.id, {
      ...accountInput, licenseSkus: [sku, { ...sku, skuId: "absent" }],
    });
    if (!available) {
      await expect(deletion).rejects.toThrow("google-workspace-deallocation-standing-unavailable");
      expect(mutations).toEqual([]);
      return;
    }
    await deletion;
    expect(mutations.map(({ method }) => method)).toEqual(["DELETE", "DELETE", "PATCH"]);
    expect(mutations[0]?.url).toContain("/groups/engineering%40example.com/members/immutable-123");
    expect(mutations[1]?.url).toContain("/1010020027/user/renamed%40example.com");
    expect(mutations[2]).toEqual(expect.objectContaining({
      url: expect.stringContaining("users/immutable-123"),
      body: JSON.stringify({ suspended: true }),
    }));
  });

  test("releases adopted containers in place", async () => {
    let calls = 0;
    globalThis.fetch = (async () => { calls++; throw new Error("must not fetch"); }) as unknown as typeof fetch;
    const { GoogleWorkspaceDomainProvider } = await loadGoogleWorkspaceDomain();
    await new GoogleWorkspaceDomainProvider().delete("C0123:example.com", {
      ...domainInput, orgUnitCreated: false,
      groupCreated: { "engineering@example.com": false },
    });
    expect(calls).toBe(0);
  });
});

test("projects only RE2-safe email constraints", async () => {
  const integration = (await loadGoogleWorkspaceDomain()).default;
  const schemas = integration.getPortableSchemas().schemas as Record<string, unknown>;
  expect(JSON.stringify(schemas)).not.toMatch(/\(\?(?:=|!|<=|<!)/);
  for (const path of [
    "configuration.properties.ownedGroups.items.properties.email",
    "member_allocation.properties.primaryEmail",
    "member_allocation.properties.groups.items",
  ]) {
    const node = path.split(".").reduce<any>((value, key) => value?.[key], schemas);
    expect(node?.pattern).toBe(EMAIL_ADDRESS_PATTERN.source);
  }
});
