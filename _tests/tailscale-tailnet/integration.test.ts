import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { EMAIL_ADDRESS_PATTERN } from "../../_internal/email-address.ts";
import {
  captured,
  loadTailscaleProvider,
  loadTailscaleTailnet,
  namingTag,
  resetCaptured,
  resolveOutput,
} from "./load-tailscale-tailnet";

const originalFetch = globalThis.fetch;
const providerWorld = {
  TS_OAUTH_CLIENT_ID: "client-id",
  TS_OAUTH_CLIENT_SECRET: "never-disclose",
  authenticated: true as const,
};
const credentials = { clientId: "client-id", clientSecret: "client-secret" };

beforeEach(resetCaptured);
afterEach(() => { globalThis.fetch = originalFetch; });

describe("tailscale tailnet integration", () => {
  test("declares closed schemas and exact realization binding", async () => {
    const module = await loadTailscaleTailnet();
    const integration = module.default;
    expect(integration.opts.configurationSchema.parse({
      tailnet: "example.com", policyOwnership: "external", policy: {},
    })).toEqual({
      tailnet: "example.com", managedTag: "tag:sdlc",
      policyOwnership: "external", policy: {},
    });
    expect(integration.opts.memberScopeSchema.parse({
      loginEmail: "alice@example.com",
    })).toEqual({
      loginEmail: "alice@example.com", role: "member", approved: true, groups: [],
      deviceEnrollment: { expirySeconds: 86_400 },
    });
    expect(() => integration.opts.memberScopeSchema.parse({
      loginEmail: "alice@example.com",
      deviceEnrollment: { expirySeconds: module.MAX_AUTH_KEY_EXPIRY_SECONDS + 1 },
    })).toThrow();
    expect(Object.keys(integration.realizations)).toEqual(["tailscale"]);
    expect(typeof integration.realizations["tailscale"]!.provision).toBe("function");
    expect(typeof integration.realizations["tailscale"]!.provisionMember).toBe("function");
    expect(integration.realizations["tailscale"]!.provisionBranch).toBeUndefined();
    expect(integration.opts.organizationScopeSchema).toBeUndefined();
    expect(integration.opts.branchScopeSchema).toBeUndefined();
    expect(integration.realizations.tailscale?.declaration)
      .toBe((await loadTailscaleProvider()).default);
    expect(integration.realizations.tailscale?.demandedCapabilities).toEqual([
      "access-policy-authorship",
      "device-enrollment-issuance",
      "enrollment-attribution-witnessing",
      "member-standing-governance",
    ]);
  });

  test("provisions guarded whole-document authorship and credential-free standing", async () => {
    const integration = (await loadTailscaleTailnet()).default;
    const state: Record<string, unknown> = {};
    const outputs = await integration.realizations.tailscale!.provision({
      organizationId: "platform-org", integrationName: "private-network", $: namingTag,
      configuration: {
        tailnet: "example.com", managedTag: "tag:sdlc", policyOwnership: "external",
        policy: { grants: [{ src: ["*"], dst: ["*"] }] },
      },
      state,
      memberScopes: {},
      provider: providerWorld,
    } as never);

    expect(captured.tailscaleResources.map(({ kind }) => kind)).toEqual([
      "Provider", "TailnetSettings",
    ]);
    expect(captured.tailscaleResources[1]?.args).toEqual({
      aclsExternallyManagedOn: true,
      usersApprovalOn: true,
    });
    expect(captured.dynamicResources).toHaveLength(1);
    expect(resolveOutput(captured.dynamicResources[0])).toMatchObject({
      kind: "TailnetPolicyResource",
      name: "policy",
      args: {
        tailnet: "example.com",
        admission: {
          tailnet: "example.com", policyOwnership: "external", capability: "access-policy-authorship",
        },
        policyJson: "{\"grants\":[{\"dst\":[\"*\"],\"src\":[\"*\"]}],\"groups\":{},\"tagOwners\":{\"tag:sdlc\":[]}}",
      },
    });
    expect(captured.dynamicResources[0]?.opts?.additionalSecretOutputs).toEqual([
      "clientId", "clientSecret",
    ]);
    expect(JSON.stringify(resolveOutput(state))).not.toContain("never-disclose");
    expect(JSON.stringify(resolveOutput(outputs))).not.toContain("never-disclose");
  });

  test("refuses a legacy runner before registering any resources", async () => {
    const integration = (await loadTailscaleTailnet()).default;
    await expect(integration.realizations.tailscale!.provision({
      organizationId: "platform-org", integrationName: "private-network", $: namingTag,
      configuration: { tailnet: "example.com", managedTag: "tag:sdlc", policyOwnership: "external", policy: {} },
      state: {}, provider: providerWorld,
    } as never)).rejects.toThrow("tailscale-policy-allocations-required");
    expect(captured.tailscaleResources).toEqual([]);
    expect(captured.dynamicResources).toEqual([]);
  });

  test("the issuance hook uses both admitted tags and the exact tailnet", async () => {
    const { default: integration } = await loadTailscaleTailnet();
    const { TAILSCALE_API_BASE_URL } = await loadTailscaleProvider();
    let posts = 0;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("oauth/token")) return Response.json({ access_token: "token" });
      expect(url).toBe(TAILSCALE_API_BASE_URL + "tailnet/T123456CNTRL/keys");
      expect(init?.method).toBe("POST");
      expect(JSON.parse(String(init?.body)).capabilities.devices.create.tags)
        .toEqual(["tag:sdlc", "tag:identity"]);
      posts++;
      return Response.json({
        id: "key-123", key: "test-key", created: "2026-12-02T00:00:00Z",
        expires: "2026-12-02T00:01:00Z",
      });
    }) as typeof fetch;
    const issue = integration.realizations.tailscale!.issueEnrollment!;
    const context = {
      demand: {
        organizationId: "org", integrationId: "integration", memberId: "member",
        heldIdentityId: "identity", grantId: "grant", bindingId: "binding",
        generation: "1", definitionId: "definition", providerLabel: "tailscale",
        marking: "baseline:tag:sdlc:tag:identity", lifetimeSeconds: 60,
        target: { service: TAILSCALE_API_BASE_URL, container_kind: "tailnet", container_id: "T123456CNTRL" },
      },
      provider: { ...providerWorld, attestedTailnetId: "T123456CNTRL" },
      signal: new AbortController().signal,
    };
    expect(await issue({ ...context, demand: { ...context.demand, marking: "grant-stamp" } }))
      .toMatchObject({ outcome: "world-refusal", reason: "tailscale-registration-stamp-unverified" });
    expect(posts).toBe(0);
    const resolve = integration.realizations.tailscale!.resolveWorldCoordinate!;
    const configuration = { tailnet: "T123456CNTRL", managedTag: "tag:sdlc", policyOwnership: "external" as const, policy: {} };
    expect(await resolve({ configuration, provider: context.provider })).toEqual(context.demand.target);
    expect(await resolve({ configuration, provider: providerWorld })).toEqual({ refusal: "target-unavailable" });
    expect(await resolve({ configuration: { ...configuration, tailnet: "T987654CNTRL" }, provider: context.provider }))
      .toEqual({ refusal: "target-refused" });
    expect(await issue({ ...context, provider: providerWorld })).toMatchObject({ outcome: "world-refusal" });
    expect(posts).toBe(0);
    expect(await issue(context)).toMatchObject({ outcome: "issued", keyId: "key-123" });
    expect(posts).toBe(1);
  });

  test("allocates standing without registering a grant", async () => {
    const integration = (await loadTailscaleTailnet()).default;
    const outputs = await integration.realizations.tailscale!.provisionMember({
      organizationId: "platform-org", integrationName: "private-network",
      memberId: "principal-123", $: namingTag,
      memberScope: {
        loginEmail: "alice@example.com", role: "network-admin", approved: true,
        groups: ["group:engineering"], deviceEnrollment: { expirySeconds: 3_600 },
      },
      state: { tailnet: "example.com", managedTag: "tag:sdlc", policyEtag: "etag" },
      provider: providerWorld,
    } as never);

    expect(captured.dynamicResources.map(({ kind, name }) => ({ kind, name }))).toEqual([
      { kind: "MemberStandingResource", name: "standing" },
    ]);
    expect(captured.dynamicResources[0]?.args).toMatchObject({
      tailnet: "example.com", loginEmail: "alice@example.com",
      role: "network-admin", approved: true,
    });
    expect(resolveOutput(outputs)).toMatchObject({
      externalEnrollmentGrantIds: [], observedEnrolledDeviceIds: [],
    });
    expect(JSON.stringify(resolveOutput(outputs))).not.toContain("never-disclose");
  });
});

describe("tailscale dynamic reconciliation", () => {
  test("asserts the policy whole with fresh ETag validation and guard", async () => {
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    let applied: string | undefined;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      requests.push({ url, init });
      if (url.endsWith("oauth/token")) return Response.json({ access_token: "token" });
      if (url.endsWith("/acl") && !init?.method) {
        return new Response(applied ?? "{}", { headers: { etag: applied ? "asserted-etag" : "fresh-etag" } });
      }
      if (url.endsWith("/acl") && init?.method === "POST") applied = String(init.body);
      return new Response(null, { status: 200, headers: { etag: "asserted-etag" } });
    }) as typeof fetch;
    const { TailnetPolicyProvider } = await loadTailscaleTailnet();
    const provider = new TailnetPolicyProvider();
    const prior = { ...credentials, tailnet: "example.com", policyJson: "{}" };
    const result = await provider.update("policy:example.com", prior, {
      ...prior, policyJson: '{"groups":{}}',
    });
    expect(result.outs).toMatchObject({ etag: "asserted-etag" });
    const assertion = requests.find(({ url, init }) =>
      url.endsWith("/acl") && init?.method === "POST");
    expect(assertion?.init?.headers).toMatchObject({ "if-match": "fresh-etag" });
    expect(assertion?.init?.body).toBe("{\"groups\":{}}");
    expect(requests.some(({ url }) => url.endsWith("/acl/validate"))).toBe(true);
  });

  test("asserts a differing initial policy only with admission for the named tailnet", async () => {
    const { TailnetPolicyProvider } = await loadTailscaleTailnet();
    const provider = new TailnetPolicyProvider();
    const desired = {
      ...credentials, tailnet: "example.com", policyJson: '{"groups":{}}',
      admission: {
        tailnet: "example.com", policyOwnership: "external", capability: "access-policy-authorship",
      } as const,
    };
    const policyRequests: Array<{ path: string; init?: RequestInit }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input)).pathname;
      if (path.endsWith("/oauth/token")) return Response.json({ access_token: "token" });
      policyRequests.push({ path, init });
      if (!init?.method) {
        const posted = policyRequests.find(request => request.path.endsWith("/acl") && request.init?.method === "POST");
        return new Response(posted ? String(posted.init?.body) : "{}", { headers: { etag: posted ? "asserted-etag" : "existing-etag" } });
      }
      return new Response(null, { headers: { etag: "asserted-etag" } });
    }) as typeof fetch;

    await expect(provider.create({
      ...desired, admission: { ...desired.admission, tailnet: "other.example.com" },
    })).rejects.toThrow("tailscale-policy-authority-required");
    expect(policyRequests.filter(({ init }) => init?.method === "POST")).toEqual([]);

    const result = await provider.create(desired);
    expect(result.id).toBe("policy:example.com");
    expect(result.outs).toMatchObject({ etag: "asserted-etag" });
    const posts = policyRequests.filter(({ init }) => init?.method === "POST");
    expect(posts.map(({ path }) => path.slice(path.indexOf("/tailnet/")))).toEqual([
      "/tailnet/example.com/acl/validate", "/tailnet/example.com/acl",
    ]);
    expect(posts[1]?.init).toMatchObject({
      headers: { "if-match": "existing-etag" }, body: desired.policyJson,
    });
  });

  test("unions normalized contributors and removes only departed contributions", async () => {
    const { renderBasePolicy } = await loadTailscaleTailnet();
    const alice = { loginEmail: " ALICE@example.com ", groups: ["group:b", "group:a"] };
    const second = { loginEmail: "alice@example.com", groups: ["group:a"] };
    const bob = { loginEmail: "bob@example.com", groups: ["group:a"] };
    const render = (...members: typeof alice[]) => renderBasePolicy({ grants: [{ action: 2 }, { action: 1 }] }, "tag:sdlc", members);
    expect(render(alice, second, bob)).toBe(render(bob, alice, second));
    expect(JSON.parse(render(alice, second, bob))).toEqual({
      grants: [{ action: 2 }, { action: 1 }],
      groups: { "group:a": ["alice@example.com", "bob@example.com"], "group:b": ["alice@example.com"] },
      tagOwners: { "tag:sdlc": [] },
    });
    expect(JSON.parse(render(second, bob)).groups).toEqual({
      "group:a": ["alice@example.com", "bob@example.com"],
    });
    expect(JSON.parse(render()).groups).toEqual({});
    expect(() => renderBasePolicy({ groups: {} }, "tag:sdlc", [])).toThrow("tailscale-policy-managed-fields-collision");
  });

  test("refuses takeover and external edits and never retries a guarded conflict", async () => {
    const { TailnetPolicyProvider } = await loadTailscaleTailnet();
    const provider = new TailnetPolicyProvider();
    const prior = { ...credentials, tailnet: "example.com", policyJson: '{"groups":{}}' };
    const desired = { ...prior, policyJson: '{"groups":{"group:a":[]}}' };
    let current = { groups: { "group:external": [] } } as Record<string, unknown>;
    let assertions = 0;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("oauth/token")) return Response.json({ access_token: "token" });
      if (url.endsWith("/acl/validate")) return new Response(null);
      if (init?.method === "POST") {
        assertions++;
        return new Response(null, { status: 412 });
      }
      return Response.json(current, { headers: { etag: "current" } });
    }) as typeof fetch;
    await expect(provider.create(desired)).rejects.toThrow("tailscale-policy-authority-required");
    await expect(provider.update("policy:example.com", prior, desired)).rejects.toThrow("tailscale-policy-concurrent-authorship");
    expect(assertions).toBe(0);

    current = JSON.parse(prior.policyJson);
    await expect(provider.update("policy:example.com", prior, desired)).rejects.toThrow("tailscale-policy-concurrent-authorship");
    expect(assertions).toBe(1);

    current = JSON.parse(desired.policyJson);
    expect((await provider.update("policy:example.com", prior, desired)).outs?.etag).toBe("current");
    expect(assertions).toBe(1);
  });

  test("reports an absent identity as awaited without world mutation", async () => {
    const methods: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      methods.push(init?.method ?? "GET");
      if (String(input).endsWith("oauth/token")) return Response.json({ access_token: "token" });
      return Response.json([]);
    }) as typeof fetch;
    const { MemberStandingProvider } = await loadTailscaleTailnet();
    const result = await new MemberStandingProvider().create({
      ...credentials, tailnet: "example.com", loginEmail: "alice@example.com",
      role: "member", approved: true,
    });
    expect(result.outs).toMatchObject({
      externalUserId: null, loginName: "alice@example.com", standing: "awaited",
    });
    expect(methods.filter((method) => method === "POST")).toEqual(["POST"]);
  });

  test("approves and role-reconciles an arrived identity, then suspends on delete", async () => {
    const worldMethods: string[] = [];
    let listCount = 0;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("oauth/token")) return Response.json({ access_token: "token" });
      worldMethods.push(`${init?.method ?? "GET"} ${url}`);
      if (url.endsWith("/users") && !init?.method) {
        listCount += 1;
        return Response.json([{
          id: "user-123", loginName: "alice@example.com",
          status: listCount === 1 ? "needs-approval" : "active",
          role: listCount === 1 ? "member" : "network-admin",
        }]);
      }
      return new Response(null, { status: 200 });
    }) as typeof fetch;
    const { MemberStandingProvider } = await loadTailscaleTailnet();
    const standingProvider = new MemberStandingProvider();
    const inputs = {
      ...credentials, tailnet: "example.com", loginEmail: "alice@example.com",
      role: "network-admin", approved: true as const,
    };
    const result = await standingProvider.create(inputs);
    expect(result.outs).toMatchObject({ externalUserId: "user-123", standing: "admitted" });
    expect(worldMethods.some((entry) => entry.startsWith("POST") && entry.endsWith("/role")))
      .toBe(true);
    expect(worldMethods.some((entry) => entry.startsWith("POST") && entry.endsWith("/approve")))
      .toBe(true);
    await standingProvider.delete("standing", inputs);
    expect(worldMethods.some((entry) => entry.startsWith("POST") && entry.endsWith("/suspend")))
      .toBe(true);
  });

});

test("projects only RE2-safe email constraints", async () => {
  const integration = (await loadTailscaleTailnet()).default;
  const schemas = integration.getPortableSchemas().schemas as Record<string, unknown>;
  expect(JSON.stringify(schemas)).not.toMatch(/\(\?(?:=|!|<=|<!)/);
  for (const path of [
    "member_allocation.properties.loginEmail",
  ]) {
    const node = path.split(".").reduce<any>((value, key) => value?.[key], schemas);
    expect(node?.pattern).toBe(EMAIL_ADDRESS_PATTERN.source);
  }
});
