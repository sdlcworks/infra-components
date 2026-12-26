import { defineProvider } from "@sdlcworks/components";
import type { ProviderCapabilityMap } from "@sdlcworks/providers";
import { z } from "zod";

export const SLACK_WEB_API_BASE_URL = "https://slack.com/api/";
export const SLACK_SCIM_API_BASE_URL = "https://api.slack.com/scim/v2/";

const AUTH_TEST_METHOD = "auth.test";
const SCIM_SERVICE_PROVIDER_CONFIG_PATH = "ServiceProviderConfig";
const REQUIRED_CHANNEL_SCOPES = [
  "channels:manage",
  "groups:write",
  "users:read.email",
] as const;
const REQUIRED_USERGROUP_SCOPES = [
  "usergroups:read",
  "usergroups:write",
  "users:read.email",
] as const;

const SLACK_AUTHORIZATION_URL = "https://slack.com/oauth/v2/authorize";
const SLACK_TOKEN_URL = "https://slack.com/api/oauth.v2.access";
const SLACK_SCOPE_SEPARATOR = ",";
const CREDENTIAL_ACQUISITION_REFUSAL = "slack-credential-acquisition-refused";
const UNACQUIRABLE_CAPABILITIES_REFUSAL = "slack-requested-capabilities-unacquirable";
const CHANNEL_ACQUISITION_SCOPES = [
  "channels:manage",
  "channels:read",
  "groups:read",
  "groups:write",
  "users:read",
  "users:read.email",
] as const;
const USERGROUP_ACQUISITION_SCOPES = [
  "usergroups:read",
  "usergroups:write",
  "users:read",
  "users:read.email",
] as const;

const credentialEnvelopeSchema = z.object({
  SLACK_BOT_TOKEN: z.unknown().optional(),
  SLACK_SCIM_TOKEN: z.unknown().optional(),
}).passthrough();

const materialSchema = z.object({
  SLACK_BOT_TOKEN: z.string().min(1),
  SLACK_SCIM_TOKEN: z.string().min(1).optional(),
}).passthrough();

type SlackMaterial = z.infer<typeof materialSchema>;

export type SlackWorld = SlackMaterial & {
  slackBotUserId?: string;
  slackTeamId?: string;
  slackBotScopes?: string[];
  scimLifecycleAuthority?: boolean;
};

type AuthProbe = {
  ok: boolean;
  status: number;
  errorCode: string;
  scopes: string[];
  botUserId?: string;
  teamId?: string;
};

type ScimProbe = { ok: boolean; status: number };

function sanitizeCode(value: unknown): string {
  return typeof value === "string" && /^[a-z0-9_-]+$/.test(value)
    ? value
    : "unknown-error";
}

async function probeAuthTest(world: SlackMaterial): Promise<AuthProbe> {
  const response = await fetch(new Request(
    new URL(AUTH_TEST_METHOD, SLACK_WEB_API_BASE_URL),
    {
      method: "POST",
      headers: { authorization: `Bearer ${world.SLACK_BOT_TOKEN}` },
    },
  ));
  let body: { ok?: boolean; error?: string; user_id?: string; team_id?: string } = {};
  try {
    body = await response.json() as typeof body;
  } catch {
    body = {};
  }
  return {
    ok: response.ok && body.ok === true,
    status: response.status,
    errorCode: sanitizeCode(body.error),
    scopes: (response.headers.get("x-oauth-scopes") ?? "")
      .split(",")
      .map((scope) => scope.trim())
      .filter(Boolean),
    botUserId: typeof body.user_id === "string" ? body.user_id : undefined,
    teamId: typeof body.team_id === "string" ? body.team_id : undefined,
  };
}

async function probeScimServiceProviderConfig(
  world: SlackMaterial,
): Promise<ScimProbe> {
  const response = await fetch(new Request(
    new URL(SCIM_SERVICE_PROVIDER_CONFIG_PATH, SLACK_SCIM_API_BASE_URL),
    {
      method: "GET",
      headers: { authorization: `Bearer ${world.SLACK_SCIM_TOKEN!}` },
    },
  ));
  return { ok: response.ok, status: response.status };
}

function authRefusal(probe: AuthProbe) {
  return !probe.status || probe.status < 200 || probe.status >= 300
    ? `slack-auth-test-http-${probe.status}`
    : `slack-auth-test-refused:${probe.errorCode}`;
}

async function validateWebCapability(
  world: SlackWorld,
  requiredScopes: readonly string[],
  missingPrefix: string,
) {
  let probe: AuthProbe;
  try {
    probe = await probeAuthTest(world);
  } catch {
    return {
      outcome: "unable-to-answer" as const,
      detail: "slack-auth-test-transport-failure",
    };
  }
  if (!probe.ok) {
    return { outcome: "refused" as const, reason: authRefusal(probe) };
  }
  const observed = new Set(probe.scopes);
  const missing = requiredScopes.filter((scope) => !observed.has(scope)).sort();
  return missing.length === 0
    ? { outcome: "satisfied" as const }
    : {
      outcome: "refused" as const,
      reason: `${missingPrefix}:${missing.join(",")}`,
    };
}

const capabilities = {
  "workspace-membership-provisioning": {
    description: "Provision, reactivate, and deactivate Slack workspace members.",
    validate: async ({ world }: { world: SlackWorld }) => {
      if (!world.SLACK_SCIM_TOKEN) {
        return { outcome: "refused" as const, reason: "slack-scim-token-required" };
      }
      let probe: ScimProbe;
      try {
        probe = await probeScimServiceProviderConfig(world);
      } catch {
        return {
          outcome: "unable-to-answer" as const,
          detail: "slack-scim-probe-transport-failure",
        };
      }
      return probe.ok
        ? { outcome: "satisfied" as const }
        : {
          outcome: "refused" as const,
          reason: `slack-scim-service-provider-config-http-${probe.status}`,
        };
    },
  },
  "channel-placement": {
    description: "Steward channels and place or remove workspace members.",
    validate: ({ world }: { world: SlackWorld }) => validateWebCapability(
      world,
      REQUIRED_CHANNEL_SCOPES,
      "slack-channel-placement-scopes-required",
    ),
  },
  "mention-group-stewardship": {
    description: "Observe and reconcile complete Slack user-group membership.",
    validate: ({ world }: { world: SlackWorld }) => validateWebCapability(
      world,
      REQUIRED_USERGROUP_SCOPES,
      "slack-mention-group-scopes-required",
    ),
  },
} satisfies ProviderCapabilityMap<SlackWorld>;

export default defineProvider<"slack", typeof credentialEnvelopeSchema, SlackWorld, typeof capabilities>({
  label: "slack",
  credentialRequirement: {
    schema: credentialEnvelopeSchema,
    elements: {
      SLACK_BOT_TOKEN: {
        description: "Slack acting-presence token for channel and user-group stewardship.",
        required: true,
        confidential: true,
      },
      SLACK_SCIM_TOKEN: {
        description: "Optional Slack lifecycle token for account provisioning and standing.",
        required: false,
        confidential: true,
      },
    },
  },
  initialize: async (material) => {
    const parsed = materialSchema.safeParse(material);
    if (!parsed.success) {
      return { outcome: "refused", reason: "credential-material-nonconforming" };
    }
    let auth: AuthProbe;
    try {
      auth = await probeAuthTest(parsed.data);
    } catch {
      return { outcome: "refused", reason: "slack-auth-test-transport-failure" };
    }
    if (!auth.ok) {
      return { outcome: "refused", reason: authRefusal(auth) };
    }
    if (parsed.data.SLACK_SCIM_TOKEN) {
      let scim: ScimProbe;
      try {
        scim = await probeScimServiceProviderConfig(parsed.data);
      } catch {
        return { outcome: "refused", reason: "slack-scim-probe-transport-failure" };
      }
      if (!scim.ok) {
        return {
          outcome: "refused",
          reason: `slack-scim-service-provider-config-http-${scim.status}`,
        };
      }
    }
    return {
      outcome: "initialized",
      world: {
        ...parsed.data,
        slackBotUserId: auth.botUserId,
        slackTeamId: auth.teamId,
        slackBotScopes: auth.scopes,
        scimLifecycleAuthority: Boolean(parsed.data.SLACK_SCIM_TOKEN),
      },
    };
  },
  capabilities,
  acquisition: {
    method: "authorization-code",
    clientShape: "confidential",
    scopes: {
      "channel-placement": CHANNEL_ACQUISITION_SCOPES,
      "mention-group-stewardship": USERGROUP_ACQUISITION_SCOPES,
      "workspace-membership-provisioning": [],
    },
    constructAuthorizationAddress: (input) => {
      if (input.scopes.length === 0) {
        return { outcome: "refused", reason: UNACQUIRABLE_CAPABILITIES_REFUSAL };
      }
      const url = new URL(SLACK_AUTHORIZATION_URL);
      url.searchParams.set("client_id", input.clientId);
      url.searchParams.set("scope", input.scopes.join(SLACK_SCOPE_SEPARATOR));
      url.searchParams.set("redirect_uri", input.redirectUri);
      url.searchParams.set("state", input.state);
      return { outcome: "constructed", authorizationAddress: url.toString() };
    },
    redeem: async (input) => {
      if (input.client.shape !== "confidential") {
        return { outcome: "refused", reason: CREDENTIAL_ACQUISITION_REFUSAL };
      }
      let body: unknown;
      try {
        const response = await fetch(SLACK_TOKEN_URL, {
          method: "POST",
          headers: {
            accept: "application/json",
            "content-type": "application/x-www-form-urlencoded",
          },
          body: new URLSearchParams({
            code: input.code,
            client_id: input.client.clientId,
            client_secret: input.client.clientSecret,
            redirect_uri: input.redirectUri,
          }),
        });
        if (!response.ok) {
          return { outcome: "refused", reason: CREDENTIAL_ACQUISITION_REFUSAL };
        }
        body = await response.json();
      } catch {
        return { outcome: "refused", reason: CREDENTIAL_ACQUISITION_REFUSAL };
      }
      if (
        typeof body !== "object"
        || body === null
        || !("ok" in body)
        || body.ok !== true
        || !("access_token" in body)
        || typeof body.access_token !== "string"
        || body.access_token.trim().length === 0
      ) {
        return { outcome: "refused", reason: CREDENTIAL_ACQUISITION_REFUSAL };
      }
      return { outcome: "redeemed", material: { SLACK_BOT_TOKEN: body.access_token } };
    },
  },
});
