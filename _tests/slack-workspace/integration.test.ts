import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { EMAIL_ADDRESS_PATTERN } from "../../_internal/email-address.ts";
import {
  captured,
  loadSlackProvider,
  loadSlackWorkspace,
  namingTag,
  resetCaptured,
  resolveOutput,
} from "./load-slack-workspace";

const originalFetch = globalThis.fetch;

beforeEach(resetCaptured);

afterEach(() => {
  globalThis.fetch = originalFetch;
});

const providerWorld = {
  SLACK_BOT_TOKEN: "bot-sentinel",
  SLACK_SCIM_TOKEN: "scim-sentinel",
  slackBotUserId: "U-BOT",
  slackTeamId: "T123",
  slackBotScopes: [
    "channels:manage",
    "channels:write",
    "groups:write",
    "users:read.email",
    "usergroups:read",
    "usergroups:write",
  ],
  scimLifecycleAuthority: true,
};

function mockFetch(handler: (request: Request) => Response | Promise<Response>) {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => handler(
    input instanceof Request ? input : new Request(input, init),
  )) as typeof fetch;
}

function web(body: Record<string, unknown>, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("slack workspace integration", () => {
  test("declares closed schemas, defaults, and duplicate refusals", async () => {
    const integration = (await loadSlackWorkspace()).default;
    expect(integration.opts.configurationSchema.parse({
      teamId: "T123",
      managedChannels: [
        { name: "engineering" },
        { name: "incidents", private: true },
      ],
    })).toEqual({
      teamId: "T123",
      managedChannels: [
        { name: "engineering", private: false },
        { name: "incidents", private: true },
      ],
    });
    expect(integration.opts.memberScopeSchema.parse({
      email: "member@example.com",
    })).toEqual({
      email: "member@example.com",
      channels: [],
      userGroups: [],
    });
    expect(() => integration.opts.memberScopeSchema.parse({
      email: "not-email",
    })).toThrow();
    expect(() => integration.opts.memberScopeSchema.parse({
      email: "a@example.com",
      deactivateOnRemoval: false,
    })).toThrow();
    expect(() => integration.opts.configurationSchema.parse({
      teamId: "T",
      managedChannels: [{ name: "same" }, { name: "same" }],
    })).toThrow("duplicate-managed-channel:same");
    expect(() => integration.opts.memberScopeSchema.parse({
      email: "a@example.com",
      channels: ["same", "same"],
    })).toThrow("duplicate-channel-placement:same");
    expect(() => integration.opts.memberScopeSchema.parse({
      email: "a@example.com",
      userGroups: ["same", "same"],
    })).toThrow("duplicate-user-group-placement:same");
  });

  test("binds Slack and demands the exact three capabilities", async () => {
    const integration = (await loadSlackWorkspace()).default;
    const declaration = (await loadSlackProvider()).default;
    expect(Object.keys(integration.realizations)).toEqual(["slack"]);
    expect(typeof integration.realizations["slack"]!.provision).toBe("function");
    expect(typeof integration.realizations["slack"]!.provisionMember).toBe("function");
    expect(integration.realizations["slack"]!.provisionBranch).toBeUndefined();
    expect(integration.opts.organizationScopeSchema).toBeUndefined();
    expect(integration.opts.branchScopeSchema).toBeUndefined();
    expect(integration.realizations.slack?.declaration).toBe(declaration);
    expect(integration.realizations.slack?.demandedCapabilities).toEqual([
      "channel-placement",
      "mention-group-stewardship",
      "workspace-membership-provisioning",
    ]);
  });

  test("provision stewards one dynamic channel resource per declaration", async () => {
    const integration = (await loadSlackWorkspace()).default;
    const realization = integration.realizations.slack!;
    const state: Record<string, unknown> = {};
    const outputs = await realization.provision({
      organizationId: "platform-org",
      integrationName: "chat",
      $: namingTag,
      configuration: {
        teamId: "T123",
        managedChannels: [
          { name: "incidents", private: true },
          { name: "engineering", private: false },
        ],
      },
      state,
      provider: providerWorld,
    } as never);

    expect(captured.dynamicResources.map(({ kind, name }) => ({ kind, name })))
      .toEqual([
        { kind: "SlackChannel", name: "channel-engineering" },
        { kind: "SlackChannel", name: "channel-incidents" },
      ]);
    expect(captured.dynamicResources.map(({ args }) => ({
      teamId: args.teamId,
      channelName: args.channelName,
      isPrivate: args.isPrivate,
    }))).toEqual([
      { teamId: "T123", channelName: "engineering", isPrivate: false },
      { teamId: "T123", channelName: "incidents", isPrivate: true },
    ]);

    const resolvedState = resolveOutput(state);
    const resolvedOutputs = resolveOutput(outputs);
    expect(resolvedState).toMatchObject({
      teamId: "T123",
      managedChannels: [
        { name: "engineering" },
        { name: "incidents" },
      ],
    });
    expect(resolvedOutputs).toMatchObject({
      externalWorkspaceId: "T123",
      externalPrincipalId: null,
      accountStanding: null,
      convergenceStanding: "pending",
      convergenceReason: "slack-channel-stewardship-pending",
      channelPlacements: [],
      userGroupPlacements: [],
    });
    expect(JSON.stringify(resolvedState)).not.toContain("bot-sentinel");
    expect(JSON.stringify(resolvedOutputs)).not.toContain("bot-sentinel");
  });

  test("allocation constructs lifecycle standing and both placement resources", async () => {
    const integration = (await loadSlackWorkspace()).default;
    const { output } = await import("@pulumi/pulumi");
    const outputs = await integration.realizations.slack!.provisionMember({
      organizationId: "platform-org",
      integrationName: "chat",
      memberId: "principal-1",
      $: namingTag,
      memberScope: {
        email: "member@example.com",
        channels: ["engineering"],
        userGroups: ["platform"],
        deactivateOnRemoval: true,
      },
      state: {
        teamId: "T123",
        managedChannels: output([{ name: "engineering", externalChannelId: "C123" }]),
      },
      provider: providerWorld,
    } as never);

    expect(captured.dynamicResources.map(({ kind }) => kind)).toEqual([
      "SlackUserStanding",
      "SlackChannelMembership",
      "SlackUserGroupMembership",
    ]);
    expect(captured.dynamicResources[0]?.args).toMatchObject({
      teamId: "T123",
      email: "member@example.com",
      deactivateOnRemoval: true,
      scimToken: "scim-sentinel",
    });
    expect(resolveOutput(captured.dynamicResources[1]?.args)).toMatchObject({
      teamId: "T123",
      channelId: "C123",
      channelName: "engineering",
      email: "member@example.com",
    });
    expect(captured.dynamicResources[2]?.args).toMatchObject({
      teamId: "T123",
      handle: "platform",
      email: "member@example.com",
    });
    expect(captured.dynamicResources[1]?.opts?.dependsOn).toBeDefined();
    expect(captured.dynamicResources[2]?.opts?.dependsOn).toBeDefined();

    const resolvedOutputs = resolveOutput(outputs);
    expect(resolvedOutputs).toMatchObject({
      externalWorkspaceId: "T123",
      stewardedChannels: [{ name: "engineering", externalChannelId: "C123" }],
      convergenceStanding: "pending",
      convergenceReason: "slack-account-not-active",
    });
    expect(JSON.stringify(resolvedOutputs)).not.toContain("bot-sentinel");
    expect(JSON.stringify(resolvedOutputs)).not.toContain("scim-sentinel");
  });

  test("bot-only allocation creates standing without lifecycle credentials", async () => {
    const integration = (await loadSlackWorkspace()).default;
    await integration.realizations.slack!.provisionMember({
      organizationId: "platform-org",
      integrationName: "chat",
      memberId: "principal-2",
      $: namingTag,
      memberScope: {
        email: "member@example.com",
        channels: [],
        userGroups: [],
      },
      state: { teamId: "T123", managedChannels: [] },
      provider: {
        SLACK_BOT_TOKEN: "bot-sentinel",
        slackBotUserId: "U-BOT",
        slackTeamId: "T123",
        slackBotScopes: ["users:read.email"],
        scimLifecycleAuthority: false,
      },
    } as never);
    expect(captured.dynamicResources).toHaveLength(1);
    expect(captured.dynamicResources[0]?.kind).toBe("SlackUserStanding");
    expect(captured.dynamicResources[0]?.args.scimToken).toBeUndefined();
    expect(captured.dynamicResources[0]?.args.standing).toBeUndefined();
  });

  test("rejects unmanaged channels without inventing a placement ID", async () => {
    const integration = (await loadSlackWorkspace()).default;
    await expect(integration.realizations.slack!.provisionMember({
      organizationId: "platform-org",
      integrationName: "chat",
      memberId: "principal-3",
      $: namingTag,
      memberScope: {
        email: "member@example.com",
        channels: ["outside"],
        userGroups: [],
      },
      state: { teamId: "T123", managedChannels: [] },
      provider: providerWorld,
    } as never)).rejects.toThrow("slack-channel-not-managed:outside");
    expect(captured.dynamicResources.some(({ kind }) => kind === "SlackChannelMembership")).toBe(false);
  });

  test("bot-only missing user is retained as observed-absent standing", async () => {
    const { __testing } = await loadSlackWorkspace();
    mockFetch(async () => web({ ok: false, error: "users_not_found" }));
    const result = await __testing.userStandingProvider().create({
      botToken: "bot",
      teamId: "T",
      email: "missing@example.com",
    });
    expect(result.id).toStartWith("observed-absent:");
    expect(result.outs).toMatchObject({
      userId: null,
      standing: "observed-absent",
    });
  });

  test("SCIM creates an absent user once and reuses its immutable identity", async () => {
    const { __testing } = await loadSlackWorkspace();
    let lookupCount = 0;
    let createCount = 0;
    mockFetch(async (request) => {
      if (request.method === "POST") {
        createCount++;
        return web({ id: "U-SCIM", active: true });
      }
      lookupCount++;
      return web(lookupCount === 1
        ? { Resources: [] }
        : { Resources: [{ id: "U-SCIM", active: true }] });
    });
    const provider = __testing.userStandingProvider();
    const inputs = {
      botToken: "bot",
      scimToken: "scim",
      teamId: "T",
      email: "member@example.com",
    };
    expect((await provider.create(inputs)).id).toBe("U-SCIM");
    expect((await provider.create(inputs)).id).toBe("U-SCIM");
    expect(createCount).toBe(1);
  });

  test("channel placement does not invite an observed-absent user", async () => {
    const { __testing } = await loadSlackWorkspace();
    let calls = 0;
    mockFetch(async () => {
      calls++;
      return web({ ok: false, error: "users_not_found" });
    });
    const result = await __testing.channelMembershipProvider().create({
      botToken: "bot",
      teamId: "T",
      channelId: "C",
      channelName: "engineering",
      email: "missing@example.com",
      accountStanding: "observed-absent",
    });
    expect(result.outs).toMatchObject({
      standing: "observed-absent",
      userId: null,
    });
    expect(calls).toBe(0);
  });

  test("placement refresh observes missing and newly present membership without writing", async () => {
    const { __testing } = await loadSlackWorkspace();
    let members: string[] = [];
    const mutations: string[] = [];
    mockFetch(request => {
      const path = new URL(request.url).pathname;
      switch (path) {
        case "/api/users.lookupByEmail":
          return web({ ok: true, user: { id: "U1", deleted: false } });
        case "/api/conversations.members":
          return web({ ok: true, members });
        case "/api/usergroups.list":
          return web({ ok: true, usergroups: [{ id: "S1", handle: "platform", users: members }] });
        default:
          mutations.push(path);
          return web({ ok: true });
      }
    });
    const inputs = {
      botToken: "bot", teamId: "T", email: "member@example.com",
      userId: null, accountStanding: "observed-absent" as const,
    };
    const channel = __testing.channelMembershipProvider();
    const group = __testing.userGroupMembershipProvider();
    for (const standing of ["observed-absent", "placed"]) {
      expect((await channel.read("C:U1", {
        ...inputs, channelId: "C", channelName: "engineering",
      })).props).toMatchObject({ standing, userId: "U1" });
      expect((await group.read("S1:U1", {
        ...inputs, handle: "platform",
      })).props).toMatchObject({ standing, userId: "U1", userGroupId: "S1" });
      members = ["U1"];
    }
    expect(mutations).toEqual([]);
  });

  test("SCIM refresh leaves an absent account pending without creating it", async () => {
    const { __testing } = await loadSlackWorkspace();
    const methods: string[] = [];
    mockFetch(request => {
      methods.push(request.method);
      return web({ Resources: [] });
    });
    const result = await __testing.userStandingProvider().read("observed-absent:prior", {
      botToken: "bot", scimToken: "scim", teamId: "T", email: "member@example.com",
    });
    expect(result.props).toMatchObject({ standing: "observed-absent", userId: null });
    expect(methods).toEqual(["GET"]);
  });

  test("mention-group add writes a sorted full membership preserving unrelated users", async () => {
    const { __testing } = await loadSlackWorkspace();
    let updateBody: Record<string, unknown> | undefined;
    mockFetch(async (request) => {
      if (request.url.includes("usergroups.list")) {
        return web({
          ok: true,
          usergroups: [{
            id: "S1",
            handle: "platform",
            users: ["U9", "U2", "U2"],
          }],
        });
      }
      updateBody = await request.json() as Record<string, unknown>;
      return web({ ok: true });
    });
    await __testing.userGroupMembershipProvider().create({
      botToken: "bot",
      teamId: "T",
      handle: "platform",
      email: "member@example.com",
      userId: "U1",
      accountStanding: "active",
    });
    expect(updateBody).toEqual({ usergroup: "S1", users: "U1,U2,U9" });
  });

  test("mention-group delete removes only its member from the full membership", async () => {
    const { __testing } = await loadSlackWorkspace();
    let updateBody: Record<string, unknown> | undefined;
    mockFetch(async (request) => {
      if (request.url.includes("usergroups.list")) {
        return web({
          ok: true,
          usergroups: [{
            id: "S1",
            handle: "platform",
            users: ["U9", "U1", "U2"],
          }],
        });
      }
      updateBody = await request.json() as Record<string, unknown>;
      return web({ ok: true });
    });
    await __testing.userGroupMembershipProvider().delete("S1:U1", {
      botToken: "bot",
      teamId: "T",
      handle: "platform",
      email: "member@example.com",
      userId: "U1",
      userGroupId: "S1",
      standing: "placed",
    });
    expect(updateBody).toEqual({ usergroup: "S1", users: "U2,U9" });
  });
});

test("projects only RE2-safe email constraints", async () => {
  const integration = (await loadSlackWorkspace()).default;
  const schemas = integration.getPortableSchemas().schemas as Record<string, unknown>;
  expect(JSON.stringify(schemas)).not.toMatch(/\(\?(?:=|!|<=|<!)/);
  for (const path of [
    "member_allocation.properties.email",
  ]) {
    const node = path.split(".").reduce<any>((value, key) => value?.[key], schemas);
    expect(node?.pattern).toBe(EMAIL_ADDRESS_PATTERN.source);
  }
});
