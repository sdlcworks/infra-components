import * as pulumi from "@pulumi/pulumi";
import { OrganizationIntegration } from "@sdlcworks/components";
import { z } from "zod";
import { emailAddress } from "../../_internal/email-address.ts";
import declaration, {
  SLACK_SCIM_API_BASE_URL,
  SLACK_WEB_API_BASE_URL,
} from "../../providers/slack/index.ts";

const USERS_LOOKUP_BY_EMAIL_METHOD = "users.lookupByEmail";
const USERGROUPS_LIST_METHOD = "usergroups.list";
const STANDING_ACTIVE = "active";
const STANDING_DEACTIVATED = "deactivated";
const STANDING_OBSERVED_ABSENT = "observed-absent";
const PLACEMENT_PRESENT = "placed";
const PLACEMENT_OBSERVED_ABSENT = "observed-absent";

type AccountStanding = typeof STANDING_ACTIVE | typeof STANDING_DEACTIVATED |
  typeof STANDING_OBSERVED_ABSENT;
type PlacementStanding = typeof PLACEMENT_PRESENT | typeof PLACEMENT_OBSERVED_ABSENT;
type Plain = Record<string, unknown>;

const managedChannelsSchema = z.array(z.object({
  name: z.string().min(1),
  private: z.boolean().default(false),
})).superRefine((channels, context) => {
  const seen = new Set<string>();
  channels.forEach((channel, index) => {
    if (seen.has(channel.name)) {
      context.addIssue({ code: "custom", message: `duplicate-managed-channel:${channel.name}`, path: [index, "name"] });
    }
    seen.add(channel.name);
  });
}).default([]);

function uniqueNames(message: string) {
  return z.array(z.string().min(1)).superRefine((names, context) => {
    const seen = new Set<string>();
    names.forEach((name, index) => {
      if (seen.has(name)) context.addIssue({ code: "custom", message: `${message}:${name}`, path: [index] });
      seen.add(name);
    });
  }).default([]);
}

const configurationSchema = z.object({
  teamId: z.string().min(1),
  managedChannels: managedChannelsSchema,
});

const memberScopeSchema = z.object({
  email: emailAddress(),
  channels: uniqueNames("duplicate-channel-placement"),
  userGroups: uniqueNames("duplicate-user-group-placement"),
  deactivateOnRemoval: z.literal(true).optional(),
});

const channelStandingSchema = z.object({
  name: z.string(),
  externalChannelId: z.string(),
});
const placementStandingSchema = z.object({
  name: z.string(),
  externalId: z.string().nullable(),
  standing: z.enum([PLACEMENT_PRESENT, PLACEMENT_OBSERVED_ABSENT]),
});
const outputSchema = z.object({
  convergenceStanding: z.enum(["pending", "converged"]).optional(),
  convergenceReason: z.string().optional(),
  externalWorkspaceId: z.string(),
  stewardedChannels: z.array(channelStandingSchema),
  externalPrincipalId: z.string().nullable(),
  accountStanding: z.enum([STANDING_ACTIVE, STANDING_DEACTIVATED, STANDING_OBSERVED_ABSENT]).nullable(),
  channelPlacements: z.array(placementStandingSchema),
  userGroupPlacements: z.array(placementStandingSchema),
});
const stateSchema = z.object({
  teamId: z.string(),
  managedChannels: z.array(channelStandingSchema),
});

const integration = new OrganizationIntegration({
  metadata: {
    category: "messaging-workspace",
    external_container: "workspace",
    member_allocation: "lifecycle-custody-and-placement",
  },
  configurationSchema,
  memberScopeSchema,
  outputSchema,
});

function sanitizeCode(value: unknown): string {
  return typeof value === "string" && /^[a-z0-9_-]+$/.test(value) ? value : "unknown-error";
}

type SlackRequestOptions = {
  token: string;
  operation: string;
  api: "web" | "scim";
  path: string;
  method?: string;
  query?: Record<string, string | undefined>;
  body?: unknown;
  allowedErrors?: readonly string[];
};

type SlackRequestResult = { body: Plain; refused?: string };

async function slackRequest(options: SlackRequestOptions): Promise<SlackRequestResult> {
  const base = options.api === "web" ? SLACK_WEB_API_BASE_URL : SLACK_SCIM_API_BASE_URL;
  const url = new URL(options.path, base);
  for (const [name, value] of Object.entries(options.query ?? {})) {
    if (value !== undefined) url.searchParams.set(name, value);
  }
  const headers: Record<string, string> = { authorization: `Bearer ${options.token}` };
  if (options.body !== undefined) headers["content-type"] = options.api === "scim"
    ? "application/scim+json"
    : "application/json; charset=utf-8";
  let response: Response;
  try {
    response = await fetch(new Request(url, {
      method: options.method ?? "GET",
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    }));
  } catch {
    throw new Error(`slack-${options.operation}-http-0`);
  }
  let body: Plain = {};
  if (response.status !== 204) {
    try {
      body = await response.json() as Plain;
    } catch {
      body = {};
    }
  }
  if (!response.ok) throw new Error(`slack-${options.operation}-http-${response.status}`);
  if (options.api === "web" && body.ok !== true) {
    const code = sanitizeCode(body.error);
    if (options.allowedErrors?.includes(code)) return { body, refused: code };
    throw new Error(`slack-${options.operation}-refused:${code}`);
  }
  return { body };
}

function record(value: unknown): Plain {
  return value !== null && typeof value === "object" ? value as Plain : {};
}
function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}
function booleanValue(value: unknown): boolean {
  return value === true;
}
function nextCursor(body: Plain): string {
  return stringValue(record(body.response_metadata).next_cursor) ?? "";
}
function normalizedEmail(email: string): string {
  return email.trim().toLowerCase();
}

type Channel = { id: string; name: string; isArchived: boolean; isPrivate: boolean };

function parseChannel(value: unknown): Channel | null {
  const item = record(value);
  const id = stringValue(item.id);
  const name = stringValue(item.name);
  return id && name
    ? { id, name, isArchived: booleanValue(item.is_archived), isPrivate: booleanValue(item.is_private) }
    : null;
}

async function listChannels(token: string): Promise<Channel[]> {
  const channels: Channel[] = [];
  let cursor = "";
  do {
    const { body } = await slackRequest({
      token, operation: "conversations-list", api: "web", path: "conversations.list",
      query: { exclude_archived: "false", limit: "200", cursor: cursor || undefined, types: "public_channel,private_channel" },
    });
    for (const value of Array.isArray(body.channels) ? body.channels : []) {
      const channel = parseChannel(value);
      if (channel) channels.push(channel);
    }
    cursor = nextCursor(body);
  } while (cursor);
  return channels;
}

async function findChannel(token: string, name: string): Promise<Channel | null> {
  const matches = (await listChannels(token)).filter((channel) => channel.name === name);
  if (matches.length > 1) throw new Error("slack-channel-lookup-refused:ambiguous-channel-name");
  return matches[0] ?? null;
}

async function getChannel(token: string, id: string): Promise<Channel | null> {
  const result = await slackRequest({
    token, operation: "conversations-info", api: "web", path: "conversations.info",
    query: { channel: id }, allowedErrors: ["channel_not_found"],
  });
  if (result.refused) return null;
  return parseChannel(result.body.channel);
}

type WebUser = { id: string; deleted: boolean };

async function lookupWebUser(token: string, email: string): Promise<WebUser | null> {
  const result = await slackRequest({
    token, operation: "users-lookup", api: "web", path: USERS_LOOKUP_BY_EMAIL_METHOD,
    query: { email }, allowedErrors: ["users_not_found"],
  });
  if (result.refused) return null;
  const user = record(result.body.user);
  const id = stringValue(user.id);
  return id ? { id, deleted: booleanValue(user.deleted) } : null;
}

type ScimUser = { id: string; active: boolean };

function parseScimUser(value: unknown): ScimUser | null {
  const user = record(value);
  const id = stringValue(user.id);
  return id ? { id, active: user.active === true } : null;
}

function scimFilterEmail(email: string): string {
  return normalizedEmail(email).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

async function lookupScimUser(token: string, email: string): Promise<ScimUser | null> {
  const { body } = await slackRequest({
    token, operation: "scim-users-lookup", api: "scim", path: "Users",
    query: { filter: `userName eq "${scimFilterEmail(email)}"` },
  });
  const resources = Array.isArray(body.Resources) ? body.Resources : [];
  if (resources.length > 1) throw new Error("slack-scim-users-lookup-refused:ambiguous-user");
  return resources.length === 0 ? null : parseScimUser(resources[0]);
}

async function getScimUser(token: string, id: string): Promise<ScimUser | null> {
  try {
    const { body } = await slackRequest({ token, operation: "scim-user-read", api: "scim", path: `Users/${encodeURIComponent(id)}` });
    return parseScimUser(body);
  } catch (error) {
    if (error instanceof Error && error.message === "slack-scim-user-read-http-404") return null;
    throw error;
  }
}

async function setScimUserActive(token: string, id: string, active: boolean): Promise<void> {
  await slackRequest({
    token, operation: "scim-user-standing", api: "scim", path: `Users/${encodeURIComponent(id)}`,
    method: "PATCH", body: { schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"], Operations: [{ op: "Replace", path: "active", value: active }] },
  });
}

async function createScimUser(token: string, email: string): Promise<ScimUser> {
  const normalized = normalizedEmail(email);
  const { body } = await slackRequest({
    token, operation: "scim-user-create", api: "scim", path: "Users", method: "POST",
    body: { schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"], userName: normalized, emails: [{ value: normalized, type: "work", primary: true }], active: true },
  });
  const user = parseScimUser(body);
  if (!user) throw new Error("slack-scim-user-create-refused:missing-user-id");
  return user;
}

type UserGroup = { id: string; users: string[] | null };

async function findUserGroup(token: string, handle: string): Promise<UserGroup | null> {
  const { body } = await slackRequest({ token, operation: "usergroups-list", api: "web", path: USERGROUPS_LIST_METHOD, query: { include_users: "true" } });
  const matches = (Array.isArray(body.usergroups) ? body.usergroups : []).flatMap((value) => {
    const group = record(value);
    const id = stringValue(group.id);
    const foundHandle = stringValue(group.handle);
    return id && foundHandle === handle
      ? [{ id, users: Array.isArray(group.users) && group.users.every((user): user is string => typeof user === "string") ? group.users : null }]
      : [];
  });
  if (matches.length > 1) throw new Error("slack-usergroup-lookup-refused:ambiguous-handle");
  return matches[0] ?? null;
}

async function conversationMembers(token: string, channelId: string): Promise<string[]> {
  const members: string[] = [];
  let cursor = "";
  for (let page = 0; page < 100; page++) {
    const { body, refused } = await slackRequest({
      token, operation: "conversations-members", api: "web", path: "conversations.members",
      query: { channel: channelId, limit: "200", cursor: cursor || undefined },
      allowedErrors: ["channel_not_found"],
    });
    if (refused || !Array.isArray(body.members)) return [];
    members.push(...(Array.isArray(body.members) ? body.members.filter((item): item is string => typeof item === "string") : []));
    cursor = nextCursor(body);
    if (!cursor) return members;
  }
  return members;
}

async function digestId(kind: string, teamId: string, email: string, coordinate = ""): Promise<string> {
  const bytes = new TextEncoder().encode(`${teamId}\0${normalizedEmail(email)}\0${coordinate}`);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return `${kind}:${Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

function changed(oldValue: unknown, newValue: unknown): boolean {
  return oldValue !== newValue;
}

type ChannelInputs = {
  botToken: string; teamId: string; channelName: string; isPrivate: boolean;
  channelId?: string;
  channelObserved?: boolean;
};

async function observeChannel(inputs: ChannelInputs, id: string): Promise<boolean> {
  const channel = await getChannel(inputs.botToken, id);
  return Boolean(channel && !channel.isArchived &&
    channel.name === inputs.channelName && channel.isPrivate === inputs.isPrivate);
}

class SlackChannelProvider implements pulumi.dynamic.ResourceProvider {
  async create(inputs: ChannelInputs): Promise<pulumi.dynamic.CreateResult> {
    let channel = await findChannel(inputs.botToken, inputs.channelName);
    if (!channel) {
      const { body } = await slackRequest({ token: inputs.botToken, operation: "conversations-create", api: "web", path: "conversations.create", method: "POST", body: { name: inputs.channelName, is_private: inputs.isPrivate } });
      channel = parseChannel(body.channel);
      if (!channel) throw new Error("slack-conversations-create-refused:missing-channel-id");
    } else if (channel.isArchived) {
      await slackRequest({ token: inputs.botToken, operation: "conversations-unarchive", api: "web", path: "conversations.unarchive", method: "POST", body: { channel: channel.id }, allowedErrors: ["not_archived"] });
    }
    return { id: channel.id, outs: { ...inputs, channelId: channel.id, channelName: channel.name, channelObserved: await observeChannel(inputs, channel.id) } };
  }
  async read(id: string, props: ChannelInputs): Promise<pulumi.dynamic.ReadResult> {
    const channel = await getChannel(props.botToken, id);
    return channel ? { id, props: { ...props, channelId: channel.id, channelName: channel.name, channelObserved: !channel.isArchived && channel.name === props.channelName && channel.isPrivate === props.isPrivate } } : { id: undefined, props: {} };
  }
  async diff(_id: string, olds: ChannelInputs, news: ChannelInputs): Promise<pulumi.dynamic.DiffResult> {
    return { changes: olds.channelObserved === false || changed(olds.botToken, news.botToken) || changed(olds.channelName, news.channelName) || changed(olds.teamId, news.teamId) || changed(olds.isPrivate, news.isPrivate), replaces: [changed(olds.teamId, news.teamId) ? "teamId" : "", changed(olds.isPrivate, news.isPrivate) ? "isPrivate" : ""].filter(Boolean) };
  }
  async update(id: string, olds: ChannelInputs, news: ChannelInputs): Promise<pulumi.dynamic.UpdateResult> {
    if (olds.channelName !== news.channelName) await slackRequest({ token: news.botToken, operation: "conversations-rename", api: "web", path: "conversations.rename", method: "POST", body: { channel: id, name: news.channelName } });
    const channel = await getChannel(news.botToken, id);
    if (channel?.isArchived) await slackRequest({ token: news.botToken, operation: "conversations-unarchive", api: "web", path: "conversations.unarchive", method: "POST", body: { channel: id }, allowedErrors: ["not_archived"] });
    return { outs: { ...news, channelId: id, channelName: news.channelName, channelObserved: await observeChannel(news, id) } };
  }
  async delete(id: string, props: ChannelInputs): Promise<void> {
    await slackRequest({ token: props.botToken, operation: "conversations-archive", api: "web", path: "conversations.archive", method: "POST", body: { channel: id }, allowedErrors: ["channel_not_found", "already_archived"] });
  }
}

type UserInputs = {
  botToken: string; scimToken?: string; teamId: string; email: string;
  deactivateOnRemoval?: true; userId?: string | null; standing?: AccountStanding;
};

async function reconcileUser(inputs: UserInputs): Promise<{ id: string; userId: string | null; standing: AccountStanding }> {
  if (inputs.scimToken) {
    let user = await lookupScimUser(inputs.scimToken, inputs.email);
    if (!user) user = await createScimUser(inputs.scimToken, inputs.email);
    else if (!user.active) {
      await setScimUserActive(inputs.scimToken, user.id, true);
      user = await getScimUser(inputs.scimToken, user.id);
    }
    if (user) return { id: user.id, userId: user.id, standing: user.active ? STANDING_ACTIVE : STANDING_DEACTIVATED };
    return { id: await digestId("observed-absent", inputs.teamId, inputs.email), userId: null, standing: STANDING_OBSERVED_ABSENT };
  }
  const user = await lookupWebUser(inputs.botToken, inputs.email);
  if (user && !user.deleted) return { id: user.id, userId: user.id, standing: STANDING_ACTIVE };
  return { id: await digestId("observed-absent", inputs.teamId, inputs.email), userId: null, standing: STANDING_OBSERVED_ABSENT };
}

class SlackUserStandingProvider implements pulumi.dynamic.ResourceProvider {
  async create(inputs: UserInputs): Promise<pulumi.dynamic.CreateResult> {
    const result = await reconcileUser(inputs);
    return { id: result.id, outs: { ...inputs, userId: result.userId, standing: result.standing } };
  }
  async read(_id: string, props: UserInputs): Promise<pulumi.dynamic.ReadResult> {
    const scimUser = props.scimToken
      ? (props.userId ? await getScimUser(props.scimToken, props.userId) : null)
        ?? await lookupScimUser(props.scimToken, props.email)
      : null;
    const webUser = props.scimToken ? null : await lookupWebUser(props.botToken, props.email);
    const userId = scimUser?.id ?? (webUser && !webUser.deleted ? webUser.id : null);
    const standing = scimUser && !scimUser.active ? STANDING_DEACTIVATED
      : userId ? STANDING_ACTIVE : STANDING_OBSERVED_ABSENT;
    const id = userId ?? await digestId("observed-absent", props.teamId, props.email);
    return { id, props: { ...props, userId, standing } };
  }
  async diff(_id: string, olds: UserInputs, news: UserInputs): Promise<pulumi.dynamic.DiffResult> {
    const emailChanged = normalizedEmail(olds.email) !== normalizedEmail(news.email);
    return { changes: emailChanged || Boolean(news.scimToken && olds.standing && olds.standing !== STANDING_ACTIVE) || changed(olds.teamId, news.teamId) || changed(olds.botToken, news.botToken) || changed(olds.scimToken, news.scimToken) || changed(olds.deactivateOnRemoval, news.deactivateOnRemoval), replaces: [emailChanged ? "email" : "", changed(olds.teamId, news.teamId) ? "teamId" : ""].filter(Boolean) };
  }
  async update(_id: string, _olds: UserInputs, news: UserInputs): Promise<pulumi.dynamic.UpdateResult> {
    const result = await reconcileUser(news);
    return { outs: { ...news, userId: result.userId, standing: result.standing } };
  }
  async delete(_id: string, props: UserInputs): Promise<void> {
    if (props.deactivateOnRemoval === true && props.scimToken && props.userId) {
      const user = await getScimUser(props.scimToken, props.userId);
      if (user?.active) await setScimUserActive(props.scimToken, props.userId, false);
    }
  }
}

type ChannelMembershipInputs = {
  botToken: string; teamId: string; channelId: string; channelName: string; email: string;
  userId?: string | null; accountStanding?: AccountStanding; standing?: PlacementStanding;
};

async function reconcileChannelMembership(inputs: ChannelMembershipInputs, observe = false) {
  if (!observe && inputs.accountStanding === STANDING_OBSERVED_ABSENT) return { id: await digestId("observed-absent-channel", inputs.teamId, inputs.email, inputs.channelId), userId: null, standing: PLACEMENT_OBSERVED_ABSENT as PlacementStanding };
  const user = !observe && inputs.userId ? { id: inputs.userId, deleted: false } : await lookupWebUser(inputs.botToken, inputs.email);
  if (!user || user.deleted) return { id: await digestId("observed-absent-channel", inputs.teamId, inputs.email, inputs.channelId), userId: null, standing: PLACEMENT_OBSERVED_ABSENT as PlacementStanding };
  let placed = (await conversationMembers(inputs.botToken, inputs.channelId)).includes(user.id);
  if (!observe && !placed) {
    await slackRequest({ token: inputs.botToken, operation: "conversations-invite", api: "web", path: "conversations.invite", method: "POST", body: { channel: inputs.channelId, users: user.id }, allowedErrors: ["already_in_channel"] });
    placed = (await conversationMembers(inputs.botToken, inputs.channelId)).includes(user.id);
  }
  return { id: `${inputs.channelId}:${user.id}`, userId: user.id, standing: placed ? PLACEMENT_PRESENT : PLACEMENT_OBSERVED_ABSENT };
}

class SlackChannelMembershipProvider implements pulumi.dynamic.ResourceProvider {
  async create(inputs: ChannelMembershipInputs): Promise<pulumi.dynamic.CreateResult> { const result = await reconcileChannelMembership(inputs); return { id: result.id, outs: { ...inputs, userId: result.userId, standing: result.standing } }; }
  async read(_id: string, props: ChannelMembershipInputs): Promise<pulumi.dynamic.ReadResult> { const result = await reconcileChannelMembership(props, true); return { id: result.id, props: { ...props, userId: result.userId, standing: result.standing } }; }
  async diff(_id: string, olds: ChannelMembershipInputs, news: ChannelMembershipInputs): Promise<pulumi.dynamic.DiffResult> { const emailChanged = normalizedEmail(olds.email) !== normalizedEmail(news.email); return { changes: emailChanged || changed(olds.teamId, news.teamId) || changed(olds.channelId, news.channelId) || changed(olds.botToken, news.botToken) || changed(olds.userId, news.userId) || changed(olds.accountStanding, news.accountStanding) || olds.standing === PLACEMENT_OBSERVED_ABSENT && news.accountStanding === STANDING_ACTIVE, replaces: [emailChanged ? "email" : "", changed(olds.teamId, news.teamId) ? "teamId" : "", changed(olds.channelId, news.channelId) ? "channelId" : ""].filter(Boolean) }; }
  async update(_id: string, _olds: ChannelMembershipInputs, news: ChannelMembershipInputs): Promise<pulumi.dynamic.UpdateResult> { const result = await reconcileChannelMembership(news); return { outs: { ...news, userId: result.userId, standing: result.standing } }; }
  async delete(_id: string, props: ChannelMembershipInputs): Promise<void> { const user = props.userId ? { id: props.userId, deleted: false } : await lookupWebUser(props.botToken, props.email); if (!user || user.deleted) return; await slackRequest({ token: props.botToken, operation: "conversations-kick", api: "web", path: "conversations.kick", method: "POST", body: { channel: props.channelId, user: user.id }, allowedErrors: ["user_not_in_channel", "channel_not_found"] }); }
}

type UserGroupMembershipInputs = {
  botToken: string; teamId: string; handle: string; email: string;
  userId?: string | null; accountStanding?: AccountStanding; userGroupId?: string | null; standing?: PlacementStanding;
};

let userGroupMutationTail: Promise<void> = Promise.resolve();
async function serializeUserGroupMutation<T>(operation: () => Promise<T>): Promise<T> {
  const previous = userGroupMutationTail;
  let release!: () => void;
  userGroupMutationTail = new Promise<void>((resolve) => { release = resolve; });
  await previous;
  try { return await operation(); } finally { release(); }
}

async function reconcileUserGroupMembership(inputs: UserGroupMembershipInputs, observe = false) {
  if (!observe && inputs.accountStanding === STANDING_OBSERVED_ABSENT) return { id: await digestId("observed-absent-usergroup", inputs.teamId, inputs.email, inputs.handle), userId: null, userGroupId: null, standing: PLACEMENT_OBSERVED_ABSENT as PlacementStanding };
  const user = !observe && inputs.userId ? { id: inputs.userId, deleted: false } : await lookupWebUser(inputs.botToken, inputs.email);
  if (!user || user.deleted) return { id: await digestId("observed-absent-usergroup", inputs.teamId, inputs.email, inputs.handle), userId: null, userGroupId: null, standing: PLACEMENT_OBSERVED_ABSENT as PlacementStanding };
  const reconcile = async () => {
    let group = await findUserGroup(inputs.botToken, inputs.handle);
    if (!group) return { id: await digestId("observed-absent-usergroup", inputs.teamId, inputs.email, inputs.handle), userId: user.id, userGroupId: null, standing: PLACEMENT_OBSERVED_ABSENT };
    if (!observe && group.users && !group.users.includes(user.id)) {
      const users = Array.from(new Set([...group.users, user.id])).sort();
      await slackRequest({ token: inputs.botToken, operation: "usergroups-users-update", api: "web", path: "usergroups.users.update", method: "POST", body: { usergroup: group.id, users: users.join(",") } });
      group = await findUserGroup(inputs.botToken, inputs.handle);
    }
    const id = group ? `${group.id}:${user.id}` : await digestId("observed-absent-usergroup", inputs.teamId, inputs.email, inputs.handle);
    return { id, userId: user.id, userGroupId: group?.id ?? null, standing: group?.users?.includes(user.id) ? PLACEMENT_PRESENT : PLACEMENT_OBSERVED_ABSENT };
  };
  return observe ? reconcile() : serializeUserGroupMutation(reconcile);
}

class SlackUserGroupMembershipProvider implements pulumi.dynamic.ResourceProvider {
  async create(inputs: UserGroupMembershipInputs): Promise<pulumi.dynamic.CreateResult> { const result = await reconcileUserGroupMembership(inputs); return { id: result.id, outs: { ...inputs, ...result } }; }
  async read(_id: string, props: UserGroupMembershipInputs): Promise<pulumi.dynamic.ReadResult> { const result = await reconcileUserGroupMembership(props, true); return { id: result.id, props: { ...props, ...result } }; }
  async diff(_id: string, olds: UserGroupMembershipInputs, news: UserGroupMembershipInputs): Promise<pulumi.dynamic.DiffResult> { const emailChanged = normalizedEmail(olds.email) !== normalizedEmail(news.email); return { changes: emailChanged || changed(olds.teamId, news.teamId) || changed(olds.handle, news.handle) || changed(olds.botToken, news.botToken) || changed(olds.userId, news.userId) || changed(olds.accountStanding, news.accountStanding) || olds.standing === PLACEMENT_OBSERVED_ABSENT && news.accountStanding === STANDING_ACTIVE, replaces: [emailChanged ? "email" : "", changed(olds.teamId, news.teamId) ? "teamId" : "", changed(olds.handle, news.handle) ? "handle" : ""].filter(Boolean) }; }
  async update(_id: string, _olds: UserGroupMembershipInputs, news: UserGroupMembershipInputs): Promise<pulumi.dynamic.UpdateResult> { const result = await reconcileUserGroupMembership(news); return { outs: { ...news, ...result } }; }
  async delete(_id: string, props: UserGroupMembershipInputs): Promise<void> {
    const user = props.userId ? { id: props.userId, deleted: false } : await lookupWebUser(props.botToken, props.email);
    if (!user || user.deleted) return;
    await serializeUserGroupMutation(async () => {
      const group = await findUserGroup(props.botToken, props.handle);
      if (!group?.users) return;
      const users = Array.from(new Set(group.users.filter((id) => id !== user.id))).sort();
      if (users.join(",") !== Array.from(new Set(group.users)).sort().join(",")) await slackRequest({ token: props.botToken, operation: "usergroups-users-update", api: "web", path: "usergroups.users.update", method: "POST", body: { usergroup: group.id, users: users.join(",") } });
    });
  }
}

class SlackChannel extends pulumi.dynamic.Resource {
  public readonly channelId!: pulumi.Output<string>;
  public readonly channelObserved!: pulumi.Output<boolean>;
  public readonly channelName!: pulumi.Output<string>;
  constructor(name: string, args: ChannelInputs, opts?: pulumi.CustomResourceOptions) {
    super(new SlackChannelProvider(), name, { ...args, botToken: pulumi.secret(args.botToken), channelId: undefined, channelObserved: undefined }, opts);
  }
}

class SlackUserStanding extends pulumi.dynamic.Resource {
  public readonly userId!: pulumi.Output<string | null>;
  public readonly standing!: pulumi.Output<AccountStanding>;
  constructor(name: string, args: UserInputs, opts?: pulumi.CustomResourceOptions) { super(new SlackUserStandingProvider(), name, { ...args, botToken: pulumi.secret(args.botToken), scimToken: args.scimToken ? pulumi.secret(args.scimToken) : undefined, userId: undefined, standing: undefined }, opts); }
}

class SlackChannelMembership extends pulumi.dynamic.Resource {
  public readonly channelId: pulumi.Output<string>;
  public readonly standing!: pulumi.Output<PlacementStanding>;
  constructor(name: string, args: Omit<ChannelMembershipInputs, "channelId"> & { channelId: pulumi.Input<string> }, opts?: pulumi.CustomResourceOptions) { super(new SlackChannelMembershipProvider(), name, { ...args, botToken: pulumi.secret(args.botToken), standing: undefined }, opts); this.channelId = pulumi.output(args.channelId); }
}

class SlackUserGroupMembership extends pulumi.dynamic.Resource {
  public readonly userGroupId!: pulumi.Output<string | null>;
  public readonly standing!: pulumi.Output<PlacementStanding>;
  constructor(name: string, args: UserGroupMembershipInputs, opts?: pulumi.CustomResourceOptions) { super(new SlackUserGroupMembershipProvider(), name, { ...args, botToken: pulumi.secret(args.botToken), userGroupId: undefined, standing: undefined }, opts); }
}

function resourceCoordinate(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48) || "resource";
}

function convergenceEvidence(reason?: string) {
  return {
    convergenceStanding: reason ? "pending" as const : "converged" as const,
    convergenceReason: reason ?? "slack-standing-matches",
  };
}

integration.implement(
  declaration,
  {
    stateSchema,
    provision: async ({ $, configuration, state, provider }) => {
      const admitted = configuration as unknown as z.infer<typeof configurationSchema>;
      const channels = [...admitted.managedChannels].sort((left, right) => left.name.localeCompare(right.name));
      const resources = channels.map((channel) => new SlackChannel($`channel-${resourceCoordinate(channel.name)}`, { botToken: provider.SLACK_BOT_TOKEN, teamId: admitted.teamId, channelName: channel.name, isPrivate: channel.private }));
      const managedChannels = pulumi.all(resources.map((resource, index) =>
        pulumi.all([resource.channelId]).apply(([externalChannelId]) => ({
          name: channels[index]!.name,
          externalChannelId,
        })),
      ));
      state.teamId = admitted.teamId;
      state.managedChannels = managedChannels;
      const evidence = pulumi.all(resources.map(resource => resource.channelObserved))
        .apply(observed => convergenceEvidence(provider.slackTeamId !== admitted.teamId
          ? "slack-workspace-unconfirmed"
          : observed.every(value => value === true) ? undefined : "slack-channel-stewardship-pending"));
      return { convergenceStanding: evidence.apply(value => value.convergenceStanding),
        convergenceReason: evidence.apply(value => value.convergenceReason), externalWorkspaceId: pulumi.output(admitted.teamId), stewardedChannels: managedChannels, externalPrincipalId: pulumi.output(null), accountStanding: pulumi.output(null), channelPlacements: pulumi.output([]), userGroupPlacements: pulumi.output([]) };
    },
    provisionMember: async ({ $, memberScope: allocation, state, provider, memberId }) => {
      const admitted = allocation as unknown as z.infer<typeof memberScopeSchema>;
      const retained = state as unknown as z.infer<typeof stateSchema>;
      const channels = [...admitted.channels].sort();
      const groups = [...admitted.userGroups].sort();
      const channelAllocations = channels.map((name) => ({
        name,
        channelId: pulumi.output(retained.managedChannels).apply(entries => {
          const channel = entries.find(entry => entry.name === name);
          if (!channel) throw new Error(`slack-channel-not-managed:${name}`);
          return channel.externalChannelId;
        }),
      }));
      const memberKey = resourceCoordinate(memberId);
      const user = new SlackUserStanding($`member-${memberKey}`, { botToken: provider.SLACK_BOT_TOKEN, scimToken: provider.SLACK_SCIM_TOKEN, teamId: retained.teamId, email: admitted.email, deactivateOnRemoval: admitted.deactivateOnRemoval });
      const channelResources = channelAllocations.map(({ name, channelId }) => new SlackChannelMembership($`member-${memberKey}-channel-${resourceCoordinate(name)}`, { botToken: provider.SLACK_BOT_TOKEN, teamId: retained.teamId, channelId, channelName: name, email: admitted.email, userId: user.userId as unknown as string, accountStanding: user.standing as unknown as AccountStanding }, { dependsOn: user }));
      const groupResources = groups.map((handle) => new SlackUserGroupMembership($`member-${memberKey}-usergroup-${resourceCoordinate(handle)}`, { botToken: provider.SLACK_BOT_TOKEN, teamId: retained.teamId, handle, email: admitted.email, userId: user.userId as unknown as string, accountStanding: user.standing as unknown as AccountStanding }, { dependsOn: user }));
      const placements = pulumi.all([...channelResources, ...groupResources].map(resource => resource.standing));
      const evidence = pulumi.all([user.userId, user.standing, placements]).apply(([id, account, observed]) =>
        convergenceEvidence(provider.slackTeamId !== retained.teamId ? "slack-workspace-unconfirmed"
          : !id || account !== STANDING_ACTIVE ? "slack-account-not-active"
          : observed.some(value => value !== PLACEMENT_PRESENT) ? "slack-placement-pending" : undefined));
      return {
        convergenceStanding: evidence.apply(value => value.convergenceStanding),
        convergenceReason: evidence.apply(value => value.convergenceReason),
        externalWorkspaceId: pulumi.output(retained.teamId), stewardedChannels: pulumi.output(retained.managedChannels), externalPrincipalId: user.userId, accountStanding: user.standing,
        channelPlacements: pulumi.all(channelResources.map((resource, index) =>
          pulumi.all([resource.channelId, resource.standing]).apply(([externalId, standing]) => ({
            name: channels[index]!,
            externalId,
            standing,
          })),
        )),
        userGroupPlacements: pulumi.all(groupResources.map((resource, index) =>
          pulumi.all([resource.userGroupId, resource.standing]).apply(([externalId, standing]) => ({
            name: groups[index]!,
            externalId,
            standing,
          })),
        )),
      };
    },
  },
  ["workspace-membership-provisioning", "channel-placement", "mention-group-stewardship"] as const,
);

export const __testing = {
  channelProvider: () => new SlackChannelProvider(),
  userStandingProvider: () => new SlackUserStandingProvider(),
  channelMembershipProvider: () => new SlackChannelMembershipProvider(),
  userGroupMembershipProvider: () => new SlackUserGroupMembershipProvider(),
};

export default integration;
