import { randomUUID } from "node:crypto";
import * as pulumi from "@pulumi/pulumi";
import { OrganizationIntegration } from "@sdlcworks/components";
import { z } from "zod";
import declaration, {
  DISCORD_API_BASE_URL,
} from "../../providers/discord/index.ts";

const USER_AGENT = "sdlcworks";
const JSON_CONTENT_TYPE = "application/json";
const HTTP_NO_CONTENT = 204;
const HTTP_NOT_FOUND = 404;
const ROLE_RESOURCE_ID_PREFIX = "discord-guild-roles:";
const MEMBER_RESOURCE_ID_PREFIX = "discord-guild-member:";
const HIERARCHY_UNAVAILABLE = "discord-managed-role-hierarchy-unavailable";
export const DEFAULT_ROLE_PERMISSIONS = "0";
export const SNOWFLAKE_PATTERN = /^\d+$/;
export const PERMISSION_BITFIELD_PATTERN = /^\d+$/;

const snowflakeSchema = z.string().min(1).regex(SNOWFLAKE_PATTERN);
const permissionBitfieldSchema = z.string().min(1).regex(PERMISSION_BITFIELD_PATTERN);
const managedRoleSchema = z.strictObject({
  name: z.string().trim().min(1),
  permissions: permissionBitfieldSchema.optional(),
});

function uniqueNames<T extends { name: string }>(values: T[], context: z.RefinementCtx) {
  const seen = new Set<string>();
  values.forEach((value, index) => {
    if (seen.has(value.name)) {
      context.addIssue({ code: "custom", message: "names must be unique", path: [index, "name"] });
    }
    seen.add(value.name);
  });
}

const configurationSchema = z.strictObject({
  guildId: snowflakeSchema,
  managedRoles: z.array(managedRoleSchema).superRefine(uniqueNames),
});

const memberScopeSchema = z.strictObject({
  userId: snowflakeSchema,
  roles: z.array(z.string().trim().min(1)).superRefine((roles, context) => {
    const seen = new Set<string>();
    roles.forEach((role, index) => {
      if (seen.has(role)) {
        context.addIssue({ code: "custom", message: "role names must be unique", path: [index] });
      }
      seen.add(role);
    });
  }),
  nickname: z.string().trim().min(1).max(32).optional(),
});

const managedIdentitySchema = z.strictObject({ name: z.string().min(1), id: snowflakeSchema });
type Convergence = {
  convergenceStanding: "converged" | "pending";
  convergenceReason?: string;
};

const converged: Convergence = { convergenceStanding: "converged" };
function pending(convergenceReason: string): Convergence {
  return { convergenceStanding: "pending", convergenceReason };
}

const outputSchema = z.strictObject({
  convergenceStanding: z.enum(["converged", "pending", "refused"]),
  convergenceReason: z.string().optional(),
  externalGuildId: snowflakeSchema,
  externalManagedRoles: z.array(managedIdentitySchema),
  externalPrincipalId: snowflakeSchema.nullable(),
  presence: z.enum(["present", "absent"]).nullable(),
  externalHeldRoleIds: z.array(snowflakeSchema),
});
const stateSchema = z.strictObject({
  guildId: snowflakeSchema,
  managedRoles: z.array(managedIdentitySchema),
});

type DesiredRole = { name: string; permissions?: string };
type ManagedRoleIdentity = { name: string; id: string };
type DiscordUser = { id: string };
type DiscordMember = { user?: { id: string }; roles: string[]; nick?: string | null };
type DiscordRole = {
  id: string;
  name: string;
  position: number;
  permissions: string;
  managed: boolean;
};
type Absent = { absent: true };
const ABSENT: Absent = { absent: true };

function isUser(value: unknown): value is DiscordUser {
  return typeof value === "object" && value !== null && "id" in value &&
    typeof value.id === "string" && SNOWFLAKE_PATTERN.test(value.id);
}

function isMember(value: unknown): value is DiscordMember {
  return typeof value === "object" && value !== null && "roles" in value &&
    Array.isArray(value.roles) && value.roles.every((role) => typeof role === "string" && SNOWFLAKE_PATTERN.test(role));
}

function isRole(value: unknown): value is DiscordRole {
  return typeof value === "object" && value !== null &&
    "id" in value && typeof value.id === "string" && SNOWFLAKE_PATTERN.test(value.id) &&
    "name" in value && typeof value.name === "string" &&
    "position" in value && Number.isInteger(value.position) &&
    "permissions" in value && typeof value.permissions === "string" && PERMISSION_BITFIELD_PATTERN.test(value.permissions) &&
    "managed" in value && typeof value.managed === "boolean";
}

async function discordRequest(
  token: string,
  path: string,
  operation: string,
  init: RequestInit = {},
  allowNotFound = false,
): Promise<Response | Absent> {
  let response: Response;
  try {
    response = await fetch(new URL(path, DISCORD_API_BASE_URL), {
      ...init,
      headers: {
        authorization: `Bot ${token}`,
        "content-type": JSON_CONTENT_TYPE,
        "user-agent": USER_AGENT,
        ...init.headers,
      },
    });
  } catch {
    throw new Error(`discord-${operation}-unavailable`);
  }
  if (allowNotFound && response.status === HTTP_NOT_FOUND) return ABSENT;
  if (!response.ok) throw new Error(`discord-${operation}-failed-${response.status}`);
  return response;
}

async function discordJson<T>(
  token: string,
  path: string,
  operation: string,
  validate: (value: unknown) => value is T,
  init: RequestInit = {},
  allowNotFound = false,
): Promise<T | Absent> {
  const response = await discordRequest(token, path, operation, init, allowNotFound);
  if ("absent" in response) return response;
  try {
    const value: unknown = await response.json();
    if (!validate(value)) throw new Error();
    return value;
  } catch {
    throw new Error(`discord-${operation}-invalid-response`);
  }
}

const isRoleArray = (value: unknown): value is DiscordRole[] =>
  Array.isArray(value) && value.every(isRole);

async function observeGuild(
  token: string,
  guildId: string,
  authenticatedUserId?: string,
): Promise<{ botId: string; botMember: DiscordMember; roles: DiscordRole[] } | Absent> {
  const user = authenticatedUserId === undefined
    ? await discordJson(token, "users/@me", "authenticate", isUser)
    : { id: authenticatedUserId };
  if ("absent" in user) return ABSENT;
  const member = await discordJson(
    token,
    `guilds/${guildId}/members/${user.id}`,
    "observe-bot-membership",
    isMember,
    {},
    true,
  );
  if ("absent" in member) return ABSENT;
  const roles = await discordJson(
    token,
    `guilds/${guildId}/roles`,
    "observe-guild-roles",
    isRoleArray,
    {},
    true,
  );
  if ("absent" in roles) return ABSENT;
  return { botId: user.id, botMember: member, roles };
}

function botCeiling(observation: { botMember: DiscordMember; roles: DiscordRole[] }): number {
  const held = new Set(observation.botMember.roles);
  const positions = observation.roles.filter((role) => held.has(role.id)).map((role) => role.position);
  if (positions.length === 0) throw new Error(HIERARCHY_UNAVAILABLE);
  return Math.max(...positions);
}

function verifyHierarchy(roles: DiscordRole[], owned: ManagedRoleIdentity[], ceiling: number) {
  const byId = new Map(roles.map((role) => [role.id, role]));
  if (owned.some(({ id }) => !byId.has(id) || byId.get(id)!.position >= ceiling)) {
    throw new Error(HIERARCHY_UNAVAILABLE);
  }
}

function roleBody(role: DesiredRole) {
  return JSON.stringify({
    name: role.name,
    permissions: role.permissions ?? DEFAULT_ROLE_PERMISSIONS,
  });
}

async function createRole(token: string, guildId: string, desired: DesiredRole): Promise<DiscordRole> {
  const result = await discordJson(
    token,
    `guilds/${guildId}/roles`,
    "create-managed-role",
    isRole,
    { method: "POST", body: roleBody(desired) },
  );
  if ("absent" in result) throw new Error("discord-create-managed-role-invalid-response");
  return result;
}

async function orderAndVerifyRoles(
  token: string,
  guildId: string,
  identities: ManagedRoleIdentity[],
  ceiling: number,
) {
  if (ceiling <= identities.length) throw new Error(HIERARCHY_UNAVAILABLE);
  if (identities.length === 0) return;
  const positions = identities.map(({ id }, index) => ({ id, position: ceiling - index - 1 }));
  const ordered = await discordJson(
    token,
    `guilds/${guildId}/roles`,
    "order-managed-roles",
    isRoleArray,
    { method: "PATCH", body: JSON.stringify(positions) },
  );
  if ("absent" in ordered) throw new Error("discord-order-managed-roles-invalid-response");
  const reread = await discordJson(
    token,
    `guilds/${guildId}/roles`,
    "verify-managed-role-order",
    isRoleArray,
  );
  if ("absent" in reread) throw new Error("discord-verify-managed-role-order-invalid-response");
  verifyHierarchy(reread, identities, ceiling);
}

export interface DiscordGuildRolesInputs extends Partial<Convergence> {
  observationRun?: string;
  botToken: string;
  guildId: string;
  authenticatedUserId?: string;
  desiredRoles: DesiredRole[];
  managedRoles?: ManagedRoleIdentity[];
}
interface DiscordGuildRolesOutputs extends DiscordGuildRolesInputs {
  managedRoles: ManagedRoleIdentity[];
}

export class DiscordGuildRolesProvider implements pulumi.dynamic.ResourceProvider {
  async create(inputs: DiscordGuildRolesInputs): Promise<pulumi.dynamic.CreateResult> {
    const observation = await observeGuild(inputs.botToken, inputs.guildId, inputs.authenticatedUserId);
    if ("absent" in observation) throw new Error("discord-guild-or-bot-not-present");
    const ceiling = botCeiling(observation);
    for (const desired of inputs.desiredRoles) {
      const candidates = observation.roles.filter((role) =>
        !role.managed && role.name === desired.name &&
        role.permissions === (desired.permissions ?? DEFAULT_ROLE_PERMISSIONS)
      );
      if (candidates.length > 1) throw new Error(`discord-managed-role-ambiguous-${desired.name}`);
    }
    const identities: ManagedRoleIdentity[] = [];
    for (const desired of inputs.desiredRoles) {
      const candidates = observation.roles.filter((role) =>
        !role.managed && role.name === desired.name &&
        role.permissions === (desired.permissions ?? DEFAULT_ROLE_PERMISSIONS)
      );
      const role = candidates[0] ?? await createRole(inputs.botToken, inputs.guildId, desired);
      identities.push({ name: desired.name, id: role.id });
    }
    await orderAndVerifyRoles(inputs.botToken, inputs.guildId, identities, ceiling);
    return {
      id: `${ROLE_RESOURCE_ID_PREFIX}${inputs.guildId}`,
      outs: { ...inputs, managedRoles: identities, ...converged } satisfies DiscordGuildRolesOutputs,
    };
  }

  async read(id: pulumi.ID, properties: DiscordGuildRolesOutputs): Promise<pulumi.dynamic.ReadResult> {
    const observation = await observeGuild(properties.botToken, properties.guildId, properties.authenticatedUserId);
    if ("absent" in observation) return { id: undefined };
    const current = new Set(observation.roles.map((role) => role.id));
    if (properties.managedRoles.some((role) => !current.has(role.id))) return { id: undefined };
    verifyHierarchy(observation.roles, properties.managedRoles, botCeiling(observation));
    return { id, props: properties };
  }

  async diff(_id: pulumi.ID, olds: DiscordGuildRolesOutputs, news: DiscordGuildRolesInputs): Promise<pulumi.dynamic.DiffResult> {
    const replaces = olds.guildId === news.guildId ? [] : ["guildId"];
    return {
      changes: replaces.length > 0 || olds.observationRun !== news.observationRun ||
        JSON.stringify(olds.desiredRoles) !== JSON.stringify(news.desiredRoles),
      replaces,
      deleteBeforeReplace: false,
    };
  }

  async update(_id: pulumi.ID, olds: DiscordGuildRolesOutputs, news: DiscordGuildRolesInputs): Promise<pulumi.dynamic.UpdateResult> {
    if (JSON.stringify(olds.desiredRoles) === JSON.stringify(news.desiredRoles)) {
      let standing: Convergence;
      try {
        const observation = await observeGuild(news.botToken, news.guildId, news.authenticatedUserId);
        if ("absent" in observation) {
          standing = pending("discord-guild-or-bot-not-present");
        } else {
          verifyHierarchy(observation.roles, olds.managedRoles, botCeiling(observation));
          const byId = new Map(observation.roles.map((role) => [role.id, role]));
          const matches = news.desiredRoles.every((desired, index) => {
            const observed = byId.get(olds.managedRoles[index]?.id ?? "");
            return observed?.name === desired.name &&
              observed.permissions === (desired.permissions ?? DEFAULT_ROLE_PERMISSIONS);
          });
          standing = matches ? converged : pending("discord-managed-roles-differ");
        }
      } catch {
        standing = pending("discord-guild-standing-unavailable");
      }
      return { outs: { ...news, managedRoles: olds.managedRoles, ...standing } };
    }
    const observation = await observeGuild(news.botToken, news.guildId, news.authenticatedUserId);
    if ("absent" in observation) throw new Error("discord-guild-or-bot-not-present");
    const ceiling = botCeiling(observation);
    const prior = new Map(olds.managedRoles.map((role) => [role.name, role]));
    const newNames = new Set(news.desiredRoles.map((role) => role.name));
    const identities: ManagedRoleIdentity[] = [];
    for (const [index, desired] of Array.from(news.desiredRoles.entries())) {
      const oldAtIndex = olds.managedRoles[index];
      const existing = prior.get(desired.name) ??
        (oldAtIndex !== undefined && !newNames.has(oldAtIndex.name) ? oldAtIndex : undefined);
      if (existing) {
        const role = await discordJson(
          news.botToken,
          `guilds/${news.guildId}/roles/${existing.id}`,
          "update-managed-role",
          isRole,
          { method: "PATCH", body: roleBody(desired) },
        );
        if ("absent" in role) throw new Error("discord-update-managed-role-invalid-response");
        identities.push({ name: desired.name, id: role.id });
        prior.delete(existing.name);
      } else {
        const role = await createRole(news.botToken, news.guildId, desired);
        identities.push({ name: desired.name, id: role.id });
      }
    }
    await orderAndVerifyRoles(news.botToken, news.guildId, identities, ceiling);
    for (const removed of Array.from(prior.values())) {
      await discordRequest(
        news.botToken,
        `guilds/${news.guildId}/roles/${removed.id}`,
        "delete-managed-role",
        { method: "DELETE" },
        true,
      );
    }
    return { outs: { ...news, managedRoles: identities, ...converged } satisfies DiscordGuildRolesOutputs };
  }

  async delete(_id: pulumi.ID, properties: DiscordGuildRolesOutputs): Promise<void> {
    for (const role of properties.managedRoles) {
      await discordRequest(
        properties.botToken,
        `guilds/${properties.guildId}/roles/${role.id}`,
        "delete-managed-role",
        { method: "DELETE" },
        true,
      );
    }
  }
}

interface DiscordGuildRolesArgs {
  botToken: pulumi.Input<string>;
  guildId: pulumi.Input<string>;
  authenticatedUserId: pulumi.Input<string>;
  desiredRoles: pulumi.Input<pulumi.Input<DesiredRole>[]>;
}

export class DiscordGuildRoles extends pulumi.dynamic.Resource {
  public readonly convergenceStanding!: pulumi.Output<Convergence["convergenceStanding"]>;
  public readonly convergenceReason!: pulumi.Output<string | undefined>;
  public readonly guildId!: pulumi.Output<string>;
  public readonly managedRoles!: pulumi.Output<ManagedRoleIdentity[]>;

  constructor(name: string, args: DiscordGuildRolesArgs, opts?: pulumi.CustomResourceOptions) {
    super(new DiscordGuildRolesProvider(), name, {
      // Force an observation in enactment even when declared inputs repeat.
      observationRun: randomUUID(),
      convergenceStanding: undefined,
      convergenceReason: undefined,
      botToken: pulumi.secret(args.botToken),
      guildId: args.guildId,
      authenticatedUserId: args.authenticatedUserId,
      desiredRoles: args.desiredRoles,
      managedRoles: undefined,
    }, { ...opts, additionalSecretOutputs: ["botToken"] });
  }
}

export function reconcileManagedRoleIds(
  currentRoleIds: string[],
  allManagedRoleIds: string[],
  desiredManagedRoleIds: string[],
): string[] {
  const managed = new Set(allManagedRoleIds);
  return Array.from(new Set([
    ...currentRoleIds.filter((id) => !managed.has(id)),
    ...desiredManagedRoleIds,
  ])).sort();
}

export interface DiscordGuildMemberInputs extends Partial<Convergence> {
  observationRun?: string;
  botToken: string;
  guildId: string;
  userId: string;
  allManagedRoleIds: string[];
  desiredManagedRoleIds: string[];
  nickname?: string;
  presence?: "present" | "absent" | null;
  heldRoleIds?: string[];
}

function memberStanding(member: DiscordMember | Absent | null, properties: DiscordGuildMemberInputs): DiscordGuildMemberInputs {
  if (member === null) {
    return { ...properties, presence: null, heldRoleIds: [], ...pending("discord-member-standing-unavailable") };
  }
  if ("absent" in member) {
    return { ...properties, presence: "absent", heldRoleIds: [], ...pending("observed-absent") };
  }
  const held = new Set(member.roles);
  const heldRoleIds = properties.allManagedRoleIds.filter((id) => held.has(id)).sort();
  const matches = JSON.stringify(heldRoleIds) === JSON.stringify([...properties.desiredManagedRoleIds].sort());
  return {
    ...properties,
    presence: "present",
    heldRoleIds,
    convergenceReason: undefined,
    ...(matches ? converged : pending("discord-member-roles-differ")),
  };
}

async function observeMember(properties: DiscordGuildMemberInputs): Promise<DiscordMember | Absent | null> {
  return discordJson(
    properties.botToken,
    `guilds/${properties.guildId}/members/${properties.userId}`,
    "observe-member",
    isMember,
    {},
    true,
  ).catch(() => null);
}

async function reconcileMember(properties: DiscordGuildMemberInputs): Promise<DiscordGuildMemberInputs> {
  const current = await observeMember(properties);
  const standing = memberStanding(current, properties);
  if (current === null || "absent" in current) return standing;
  if (standing.convergenceStanding === "converged" &&
      (properties.nickname === undefined || current.nick === properties.nickname)) return standing;
  const body: { roles: string[]; nick?: string } = {
    roles: reconcileManagedRoleIds(current.roles, properties.allManagedRoleIds, properties.desiredManagedRoleIds),
  };
  if (properties.nickname !== undefined) body.nick = properties.nickname;
  const response = await discordJson(
    properties.botToken,
    `guilds/${properties.guildId}/members/${properties.userId}`,
    "reconcile-member",
    isMember,
    { method: "PATCH", body: JSON.stringify(body) },
    true,
  );
  if ("absent" in response) return memberStanding(response, properties);
  return memberStanding(await observeMember(properties), properties);
}

export class DiscordGuildMemberProvider implements pulumi.dynamic.ResourceProvider {
  async create(inputs: DiscordGuildMemberInputs): Promise<pulumi.dynamic.CreateResult> {
    return {
      id: `${MEMBER_RESOURCE_ID_PREFIX}${inputs.guildId}:${inputs.userId}`,
      outs: await reconcileMember(inputs),
    };
  }

  async read(id: pulumi.ID, properties: DiscordGuildMemberInputs): Promise<pulumi.dynamic.ReadResult> {
    return { id, props: memberStanding(await observeMember(properties), properties) };
  }

  async diff(_id: pulumi.ID, olds: DiscordGuildMemberInputs, news: DiscordGuildMemberInputs): Promise<pulumi.dynamic.DiffResult> {
    const replaces = [
      ...(olds.guildId === news.guildId ? [] : ["guildId"]),
      ...(olds.userId === news.userId ? [] : ["userId"]),
    ];
    return {
      changes: replaces.length > 0 || olds.observationRun !== news.observationRun ||
        JSON.stringify(olds.allManagedRoleIds) !== JSON.stringify(news.allManagedRoleIds) ||
        JSON.stringify(olds.desiredManagedRoleIds) !== JSON.stringify(news.desiredManagedRoleIds) ||
        olds.nickname !== news.nickname,
      replaces,
      deleteBeforeReplace: false,
    };
  }

  async update(_id: pulumi.ID, _olds: DiscordGuildMemberInputs, news: DiscordGuildMemberInputs): Promise<pulumi.dynamic.UpdateResult> {
    return { outs: await reconcileMember(news) };
  }

  async delete(_id: pulumi.ID, properties: DiscordGuildMemberInputs): Promise<void> {
    const response = await discordRequest(
      properties.botToken,
      `guilds/${properties.guildId}/members/${properties.userId}`,
      "remove-member",
      { method: "DELETE" },
      true,
    );
    if (!("absent" in response) && response.status !== HTTP_NO_CONTENT) {
      throw new Error(`discord-remove-member-failed-${response.status}`);
    }
  }
}

interface DiscordGuildMemberArgs {
  botToken: pulumi.Input<string>;
  guildId: pulumi.Input<string>;
  userId: pulumi.Input<string>;
  allManagedRoleIds: pulumi.Input<pulumi.Input<string>[]>;
  desiredManagedRoleIds: pulumi.Input<pulumi.Input<string>[]>;
  nickname?: pulumi.Input<string | undefined>;
}

export class DiscordGuildMemberAllocation extends pulumi.dynamic.Resource {
  public readonly convergenceStanding!: pulumi.Output<Convergence["convergenceStanding"]>;
  public readonly convergenceReason!: pulumi.Output<string | undefined>;
  public readonly guildId!: pulumi.Output<string>;
  public readonly userId!: pulumi.Output<string>;
  public readonly presence!: pulumi.Output<"present" | "absent" | null>;
  public readonly heldRoleIds!: pulumi.Output<string[]>;

  constructor(name: string, args: DiscordGuildMemberArgs, opts?: pulumi.CustomResourceOptions) {
    super(new DiscordGuildMemberProvider(), name, {
      // Force an observation in enactment even when declared inputs repeat.
      observationRun: randomUUID(),
      convergenceStanding: undefined,
      convergenceReason: undefined,
      botToken: pulumi.secret(args.botToken),
      guildId: args.guildId,
      userId: args.userId,
      allManagedRoleIds: args.allManagedRoleIds,
      desiredManagedRoleIds: args.desiredManagedRoleIds,
      nickname: args.nickname,
      presence: undefined,
      heldRoleIds: undefined,
    }, { ...opts, additionalSecretOutputs: ["botToken"] });
  }
}

const integration = new OrganizationIntegration({
  metadata: {
    category: "community",
    external_container: "pre-existing-guild",
    member_allocation: "consent-gated-presence-with-direct-authority",
  },
  configurationSchema,
  memberScopeSchema,
  outputSchema,
});

integration.implement(
  declaration,
  {
    stateSchema,
    provision: async ({ $, configuration, state, provider }) => {
      const roles = new DiscordGuildRoles($`roles`, {
        botToken: provider.DISCORD_BOT_TOKEN,
        guildId: configuration.guildId,
        authenticatedUserId: provider.authenticatedUserId,
        desiredRoles: configuration.managedRoles,
      });
      state.guildId = roles.guildId;
      state.managedRoles = roles.managedRoles;
      return {
        convergenceStanding: roles.convergenceStanding,
        convergenceReason: roles.convergenceReason,
        externalGuildId: roles.guildId,
        externalManagedRoles: roles.managedRoles,
        externalPrincipalId: pulumi.output(null),
        presence: pulumi.output(null),
        externalHeldRoleIds: pulumi.output([]),
      };
    },
    provisionMember: async ({ $, memberScope: allocation, state, provider }) => {
      const roleResolution = pulumi.all([
        pulumi.output(state.managedRoles),
        pulumi.output(allocation.roles),
      ] as const).apply(([managedRoles, requestedNames]) => {
        const roleIds = new Map(managedRoles.map((role) => [role.name, role.id]));
        for (const name of requestedNames) {
          if (!roleIds.has(name)) throw new Error(`discord-allocation-role-not-managed-${name}`);
        }
        return {
          allManagedRoleIds: managedRoles.map((role) => role.id),
          desiredManagedRoleIds: Array.from(requestedNames).sort().map((name) => roleIds.get(name)!),
        };
      });
      const member = new DiscordGuildMemberAllocation($`member`, {
        botToken: provider.DISCORD_BOT_TOKEN,
        guildId: state.guildId,
        userId: allocation.userId,
        allManagedRoleIds: roleResolution.apply((resolved) => resolved.allManagedRoleIds),
        desiredManagedRoleIds: roleResolution.apply((resolved) => resolved.desiredManagedRoleIds),
        nickname: allocation.nickname === undefined
          ? undefined
          : pulumi.output(allocation.nickname),
      });
      return {
        convergenceStanding: member.convergenceStanding,
        convergenceReason: member.convergenceReason,
        externalGuildId: pulumi.output(state.guildId),
        externalManagedRoles: pulumi.output(state.managedRoles),
        externalPrincipalId: member.userId,
        presence: member.presence,
        externalHeldRoleIds: member.heldRoleIds,
      };
    },
  },
  ["guild-role-stewardship", "guild-membership-stewardship"] as const,
);

export default integration;
