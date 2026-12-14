import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  captured,
  loadDiscordGuild,
  loadDiscordProvider,
  namingTag,
  resetCaptured,
  resolveOutput,
} from "./load-discord-guild";

type FetchCall = { url: string; init?: RequestInit };
const originalFetch = globalThis.fetch;
const fetchCalls: FetchCall[] = [];

beforeEach(() => {
  resetCaptured();
  fetchCalls.length = 0;
});
afterEach(() => {
  globalThis.fetch = originalFetch;
});

function mockFetch(queue: Response[]) {
  fetchCalls.length = 0;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    fetchCalls.push({ url: String(input), init });
    const response = queue.shift();
    if (response === undefined) throw new Error("unexpected fetch");
    return response;
  }) as typeof fetch;
}

const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), {
  status,
  headers: { "content-type": "application/json" },
});
const role = (id: string, name: string, position: number, permissions = "0", managed = false) =>
  ({ id, name, position, permissions, managed });
const providerWorld = {
  DISCORD_BOT_TOKEN: "never-print-this",
  authenticatedUserId: "234567890123456789",
};

describe("discord guild schemas and declaration", () => {
  test("admits exact closed string-valued configuration and allocation shapes", async () => {
    const integration = (await loadDiscordGuild()).default;
    const configuration = {
      guildId: "123456789012345678",
      managedRoles: [
        { name: "maintainer", permissions: "8" },
        { name: "contributor" },
      ],
    };
    const allocation = {
      userId: "234567890123456789",
      roles: ["contributor", "maintainer"],
      nickname: "Ada",
    };
    expect(integration.opts.configurationSchema.parse(configuration)).toEqual(configuration);
    expect(integration.opts.memberScopeSchema.parse(allocation)).toEqual(allocation);
    for (const invalid of [
      { ...configuration, guildId: 123 },
      { ...configuration, managedRoles: [{ name: "", permissions: "8" }] },
      { ...configuration, managedRoles: [{ name: "role", permissions: "read" }] },
      { ...configuration, managedRoles: [{ name: "role" }, { name: "role" }] },
      { ...configuration, channelTopology: [] },
    ]) expect(integration.opts.configurationSchema.safeParse(invalid).success).toBe(false);
    for (const invalid of [
      { ...allocation, userId: 123 },
      { ...allocation, roles: ["maintainer", "maintainer"] },
      { ...allocation, unknown: true },
    ]) expect(integration.opts.memberScopeSchema.safeParse(invalid).success).toBe(false);
  });

  test("binds only discord and demands the exact capabilities", async () => {
    const integration = (await loadDiscordGuild()).default;
    const declaration = (await loadDiscordProvider()).default;
    expect(Object.keys(integration.realizations)).toEqual(["discord"]);
    expect(typeof integration.realizations["discord"]!.provision).toBe("function");
    expect(typeof integration.realizations["discord"]!.provisionMember).toBe("function");
    expect(integration.realizations["discord"]!.provisionBranch).toBeUndefined();
    expect(integration.opts.organizationScopeSchema).toBeUndefined();
    expect(integration.opts.branchScopeSchema).toBeUndefined();
    expect(integration.realizations.discord?.declaration).toBe(declaration);
    expect(integration.realizations.discord?.demandedCapabilities).toEqual([
      "guild-membership-stewardship",
      "guild-role-stewardship",
    ]);
  });
});

describe("discord dynamic provider behavior", () => {
  test("reconciles only managed roles deterministically without mutating inputs", async () => {
    const { reconcileManagedRoleIds } = await loadDiscordGuild();
    const current = ["unmanaged-a", "managed-old", "managed-keep"];
    const managed = ["managed-old", "managed-keep", "managed-new"];
    const desired = ["managed-keep", "managed-new"];
    expect(reconcileManagedRoleIds(current, managed, desired)).toEqual([
      "managed-keep", "managed-new", "unmanaged-a",
    ]);
    expect(current).toEqual(["unmanaged-a", "managed-old", "managed-keep"]);
    expect(managed).toEqual(["managed-old", "managed-keep", "managed-new"]);
    expect(desired).toEqual(["managed-keep", "managed-new"]);
  });

  test("provisions roles beneath the observed acting presence hierarchy", async () => {
    const { DiscordGuildRolesProvider } = await loadDiscordGuild();
    const guildId = "123456789012345678";
    const botId = "234567890123456789";
    const ownedId = "345678901234567890";
    const initial = [role("1", "@everyone", 0), role("2", "bot-low", 3), role("3", "bot-high", 9)];
    const ordered = [...initial, role(ownedId, "maintainer", 8, "8")];
    mockFetch([
      json({ id: botId }),
      json({ user: { id: botId }, roles: ["2", "3"] }),
      json(initial),
      json(role(ownedId, "maintainer", 1, "8")),
      json(ordered),
      json(ordered),
    ]);
    const result = await new DiscordGuildRolesProvider().create({
      botToken: providerWorld.DISCORD_BOT_TOKEN,
      guildId,
      desiredRoles: [{ name: "maintainer", permissions: "8" }],
    });
    expect(result.id).toBe(`discord-guild-roles:${guildId}`);
    expect(result.outs).toMatchObject({ managedRoles: [{ name: "maintainer", id: ownedId }] });
    expect(fetchCalls.slice(0, 3).map(({ url }) => url)).toEqual([
      "https://discord.com/api/v10/users/@me",
      `https://discord.com/api/v10/guilds/${guildId}/members/${botId}`,
      `https://discord.com/api/v10/guilds/${guildId}/roles`,
    ]);
    expect(JSON.parse(String(fetchCalls[4]?.init?.body))).toEqual([{ id: ownedId, position: 8 }]);
  });

  test("reports unavailable guild evidence on an unchanged provision update", async () => {
    const { DiscordGuildRolesProvider } = await loadDiscordGuild();
    const provider = new DiscordGuildRolesProvider();
    const inputs = {
      botToken: providerWorld.DISCORD_BOT_TOKEN,
      guildId: "123456789012345678",
      authenticatedUserId: providerWorld.authenticatedUserId,
      desiredRoles: [{ name: "maintainer" }],
    };
    const old = {
      ...inputs,
      observationRun: "first",
      managedRoles: [{ name: "maintainer", id: "40" }],
    };
    const next = { ...inputs, observationRun: "second" };
    expect(await provider.diff("guild", old, next)).toMatchObject({ changes: true, replaces: [] });
    mockFetch([new Response(null, { status: 503 })]);
    const result = await provider.update("guild", old, next);
    expect(result.outs).toMatchObject({
      managedRoles: old.managedRoles,
      convergenceStanding: "pending",
      convergenceReason: "discord-guild-standing-unavailable",
    });
    expect(fetchCalls.map(({ init }) => init?.method)).toEqual([undefined]);
  });

  test("asserts one complete managed grade set while preserving unmanaged grades", async () => {
    const { DiscordGuildMemberProvider } = await loadDiscordGuild();
    const inputs = {
      botToken: providerWorld.DISCORD_BOT_TOKEN,
      guildId: "123456789012345678",
      userId: "234567890123456789",
      allManagedRoleIds: ["30", "40"],
      desiredManagedRoleIds: ["40"],
      nickname: "Ada",
    };
    mockFetch([
      json({ roles: ["20", "30"] }),
      json({ roles: ["20", "40"], nick: "Ada" }),
      json({ roles: ["20", "40"], nick: "Ada" }),
    ]);
    const result = await new DiscordGuildMemberProvider().create(inputs);
    expect(fetchCalls.filter(({ init }) => init?.method === "PATCH")).toHaveLength(1);
    expect(JSON.parse(String(fetchCalls[1]?.init?.body))).toEqual({
      roles: ["20", "40"],
      nick: "Ada",
    });
    expect(result.outs).toMatchObject({ presence: "present", heldRoleIds: ["40"] });
  });

  test("records observed absence without mutation", async () => {
    const { DiscordGuildMemberProvider } = await loadDiscordGuild();
    mockFetch([new Response("missing", { status: 404 })]);
    const result = await new DiscordGuildMemberProvider().create({
      botToken: providerWorld.DISCORD_BOT_TOKEN,
      guildId: "123456789012345678",
      userId: "234567890123456789",
      allManagedRoleIds: ["345678901234567890"],
      desiredManagedRoleIds: ["345678901234567890"],
    });
    expect(result.outs).toMatchObject({ presence: "absent", heldRoleIds: [] });
    expect(fetchCalls).toHaveLength(1);
    expect(fetchCalls[0]?.init?.method).toBeUndefined();
  });

  test("observes a self-join and realizes unchanged intent on the next enactment", async () => {
    const { DiscordGuildMemberProvider } = await loadDiscordGuild();
    const provider = new DiscordGuildMemberProvider();
    const inputs = {
      botToken: providerWorld.DISCORD_BOT_TOKEN,
      guildId: "123456789012345678",
      userId: "234567890123456789",
      allManagedRoleIds: ["30", "40"],
      desiredManagedRoleIds: ["40"],
    };

    mockFetch([new Response(null, { status: 404 })]);
    const initial = { ...inputs, observationRun: "first" };
    const first = await provider.create(initial);
    expect(first.outs).toMatchObject({
      presence: "absent", heldRoleIds: [],
      convergenceStanding: "pending", convergenceReason: "observed-absent",
    });

    mockFetch([
      json({ roles: ["20", "30"] }),
      json({ roles: ["20", "30"] }),
      json({ roles: ["20", "40"] }),
      json({ roles: ["20", "40"] }),
    ]);
    const joined = await provider.read(first.id, { ...initial, ...first.outs });
    expect(joined.props).toMatchObject({
      presence: "present", heldRoleIds: ["30"], convergenceStanding: "pending",
    });
    expect(fetchCalls).toHaveLength(1);
    const next = { ...inputs, observationRun: "second" };
    expect(await provider.diff(first.id, { ...initial, ...first.outs }, next)).toMatchObject({ changes: true, replaces: [] });
    const second = await provider.update(first.id, { ...initial, ...first.outs }, next);
    expect(JSON.parse(String(fetchCalls[2]?.init?.body))).toEqual({ roles: ["20", "40"] });
    expect(fetchCalls.filter(({ init }) => init?.method === "PATCH")).toHaveLength(1);
    expect(second.outs).toMatchObject({
      presence: "present", heldRoleIds: ["40"], convergenceStanding: "converged",
    });

    mockFetch([json({ roles: ["20", "40"] })]);
    await provider.update(first.id, { ...next, ...second.outs }, { ...inputs, observationRun: "third" });
    expect(fetchCalls.map(({ init }) => init?.method)).toEqual([undefined]);

    mockFetch([new Response(null, { status: 503 })]);
    const unavailable = await provider.update(first.id, { ...next, ...second.outs }, { ...inputs, observationRun: "fourth" });
    expect(unavailable.outs).toMatchObject({
      presence: null, heldRoleIds: [],
      convergenceStanding: "pending", convergenceReason: "discord-member-standing-unavailable",
    });
    expect(fetchCalls.map(({ init }) => init?.method)).toEqual([undefined]);
  });

  test("declares kick-on-delete and accepts an already absent principal", async () => {
    const { DiscordGuildMemberProvider } = await loadDiscordGuild();
    const provider = new DiscordGuildMemberProvider();
    const properties = {
      botToken: providerWorld.DISCORD_BOT_TOKEN,
      guildId: "123456789012345678",
      userId: "234567890123456789",
      allManagedRoleIds: [],
      desiredManagedRoleIds: [],
    };
    mockFetch([new Response(null, { status: 204 }), new Response(null, { status: 404 })]);
    await provider.delete("member", properties);
    await provider.delete("member", properties);
    expect(fetchCalls.map(({ url, init }) => ({ url, method: init?.method }))).toEqual([
      { url: "https://discord.com/api/v10/guilds/123456789012345678/members/234567890123456789", method: "DELETE" },
      { url: "https://discord.com/api/v10/guilds/123456789012345678/members/234567890123456789", method: "DELETE" },
    ]);
  });
});

describe("discord integration resource declarations", () => {
  test("provision constructs one secret-bound managed-role resource", async () => {
    const integration = (await loadDiscordGuild()).default;
    const state: Record<string, unknown> = {};
    const outputs = await integration.realizations.discord!.provision({
      organizationId: "platform-org",
      integrationName: "community",
      $: namingTag,
      configuration: {
        guildId: "123456789012345678",
        managedRoles: [{ name: "maintainer", permissions: "8" }],
      },
      state,
      provider: providerWorld,
    } as never);

    expect(captured.dynamicResources).toHaveLength(1);
    expect(captured.dynamicResources[0]).toMatchObject({
      kind: "DiscordGuildRoles",
      name: "roles",
      args: {
        botToken: providerWorld.DISCORD_BOT_TOKEN,
        guildId: "123456789012345678",
        authenticatedUserId: "234567890123456789",
        desiredRoles: [{ name: "maintainer", permissions: "8" }],
      },
      opts: { additionalSecretOutputs: ["botToken"] },
    });
    expect(Object.keys(outputs).sort()).toEqual([
      "convergenceReason", "convergenceStanding",
      "externalGuildId", "externalHeldRoleIds", "externalManagedRoles",
      "externalPrincipalId", "presence",
    ]);
    expect(Object.keys(state).sort()).toEqual(["guildId", "managedRoles"]);
    expect(JSON.stringify(resolveOutput(outputs))).not.toContain(providerWorld.DISCORD_BOT_TOKEN);
    expect(JSON.stringify(resolveOutput(state))).not.toContain(providerWorld.DISCORD_BOT_TOKEN);
  });

  test("allocation constructs one complete member role-set resource", async () => {
    const integration = (await loadDiscordGuild()).default;
    const outputs = await integration.realizations.discord!.provisionMember({
      organizationId: "platform-org",
      integrationName: "community",
      memberId: "principal-123",
      $: namingTag,
      memberScope: {
        userId: "234567890123456789",
        roles: ["maintainer"],
        nickname: "Ada",
      },
      state: {
        guildId: "123456789012345678",
        managedRoles: [{ name: "maintainer", id: "345678901234567890" }],
      },
      provider: providerWorld,
    } as never);

    expect(captured.dynamicResources).toHaveLength(1);
    expect(resolveOutput(captured.dynamicResources[0])).toMatchObject({
      kind: "DiscordGuildMemberAllocation",
      name: "member",
      args: {
        botToken: providerWorld.DISCORD_BOT_TOKEN,
        guildId: "123456789012345678",
        userId: "234567890123456789",
        allManagedRoleIds: ["345678901234567890"],
        desiredManagedRoleIds: ["345678901234567890"],
        nickname: "Ada",
      },
      opts: { additionalSecretOutputs: ["botToken"] },
    });
    expect(Object.keys(outputs).sort()).toEqual([
      "convergenceReason", "convergenceStanding",
      "externalGuildId", "externalHeldRoleIds", "externalManagedRoles",
      "externalPrincipalId", "presence",
    ]);
    expect(JSON.stringify(resolveOutput(outputs))).not.toContain(providerWorld.DISCORD_BOT_TOKEN);
  });

  test("rejects an allocation grade absent from retained ownership before construction", async () => {
    const integration = (await loadDiscordGuild()).default;
    await expect(integration.realizations.discord!.provisionMember({
      organizationId: "platform-org",
      integrationName: "community",
      memberId: "principal-123",
      $: namingTag,
      memberScope: { userId: "234567890123456789", roles: ["unknown"] },
      state: {
        guildId: "123456789012345678",
        managedRoles: [{ name: "maintainer", id: "345678901234567890" }],
      },
      provider: providerWorld,
    } as never)).rejects.toThrow("discord-allocation-role-not-managed-unknown");
    expect(captured.dynamicResources).toHaveLength(0);
  });
});
