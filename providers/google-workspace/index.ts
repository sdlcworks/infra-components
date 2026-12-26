import { defineProvider } from "@sdlcworks/components";
import type { ProviderCapabilityMap } from "@sdlcworks/providers";
import { z } from "zod";

export const GOOGLE_OAUTH_TOKEN_URL = "https://oauth2.googleapis.com/token";
export const GOOGLE_DIRECTORY_API_BASE_URL = "https://admin.googleapis.com/admin/directory/v1/";
export const GOOGLE_LICENSING_API_BASE_URL = "https://licensing.googleapis.com/apps/licensing/v1/";

export const GOOGLE_ACCOUNT_SCOPES = [
  "https://www.googleapis.com/auth/admin.directory.user",
  "https://www.googleapis.com/auth/admin.directory.orgunit",
] as const;
export const GOOGLE_GROUP_SCOPES = [
  "https://www.googleapis.com/auth/admin.directory.group",
  "https://www.googleapis.com/auth/admin.directory.group.member",
] as const;
export const GOOGLE_ENTITLEMENT_SCOPES = [
  "https://www.googleapis.com/auth/apps.licensing",
  "https://www.googleapis.com/auth/admin.directory.user.readonly",
] as const;

const DELEGATED_TOKEN_LIFETIME_SECONDS = 3600;

const credentialSchema = z.object({
  GOOGLE_SA_KEY: z.string().min(1),
  GOOGLE_ADMIN_SUBJECT: z.email(),
}).passthrough();

const serviceAccountSchema = z.object({
  client_email: z.string().min(1),
  private_key: z.string().min(1),
  token_uri: z.literal(GOOGLE_OAUTH_TOKEN_URL).optional(),
});

export type GoogleWorkspaceWorld = z.infer<typeof credentialSchema>;

type CapabilityName =
  | "account-custody"
  | "access-group-stewardship"
  | "entitlement-assignment";

function encodeJson(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

async function mintDelegatedToken(
  world: GoogleWorkspaceWorld,
  scopes: readonly string[],
): Promise<Response> {
  const parsed = serviceAccountSchema.safeParse(JSON.parse(world.GOOGLE_SA_KEY));
  if (!parsed.success) throw new TypeError("invalid-service-account");
  const now = Math.floor(Date.now() / 1000);
  const header = encodeJson({ alg: "RS256", typ: "JWT" });
  const claims = encodeJson({
    iss: parsed.data.client_email,
    sub: world.GOOGLE_ADMIN_SUBJECT,
    aud: GOOGLE_OAUTH_TOKEN_URL,
    scope: scopes.join(" "),
    iat: now,
    exp: now + DELEGATED_TOKEN_LIFETIME_SECONDS,
  });
  const { createSign } = await import("node:crypto");
  const signer = createSign("RSA-SHA256");
  signer.update(`${header}.${claims}`);
  signer.end();
  const assertion = `${header}.${claims}.${signer.sign(parsed.data.private_key, "base64url")}`;
  return fetch(GOOGLE_OAUTH_TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion,
    }),
  });
}

function statusVerdict(capability: CapabilityName, stage: "token" | "probe", status: number) {
  if (status === 401 || status === 403) {
    return {
      outcome: "refused" as const,
      reason: stage === "token"
        ? `google-workspace-${capability}-delegation-refused-${status}`
        : `google-workspace-${capability}-probe-refused-${status}`,
    };
  }
  return {
    outcome: "unable-to-answer" as const,
    detail: `google-workspace-${capability}-${stage}-temporary-${status}`,
  };
}

function validator(
  capability: CapabilityName,
  scopes: readonly string[],
  probeUrl: (admin: string) => string,
) {
  return async ({ world }: { world: GoogleWorkspaceWorld }) => {
    let tokenResponse: Response;
    try {
      tokenResponse = await mintDelegatedToken(world, scopes);
    } catch (error) {
      return error instanceof SyntaxError || error instanceof TypeError
        ? { outcome: "refused" as const, reason: "google-workspace-service-account-material-invalid" }
        : { outcome: "unable-to-answer" as const, detail: `google-workspace-${capability}-transport-unavailable` };
    }
    if (!tokenResponse.ok) return statusVerdict(capability, "token", tokenResponse.status);
    let accessToken: unknown;
    try {
      accessToken = (await tokenResponse.json() as { access_token?: unknown }).access_token;
    } catch {
      accessToken = undefined;
    }
    if (typeof accessToken !== "string" || accessToken.length === 0) {
      return { outcome: "unable-to-answer" as const, detail: `google-workspace-${capability}-token-response-invalid` };
    }
    let probe: Response;
    try {
      probe = await fetch(probeUrl(world.GOOGLE_ADMIN_SUBJECT), {
        headers: { authorization: `Bearer ${accessToken}` },
      });
    } catch {
      return { outcome: "unable-to-answer" as const, detail: `google-workspace-${capability}-transport-unavailable` };
    }
    return probe.ok ? { outcome: "satisfied" as const } : statusVerdict(capability, "probe", probe.status);
  };
}

const userProbe = (admin: string) =>
  `${GOOGLE_DIRECTORY_API_BASE_URL}users/${encodeURIComponent(admin)}?projection=basic`;

async function initializeWorld(material: GoogleWorkspaceWorld) {
  let response: Response;
  try {
    response = await mintDelegatedToken(material, GOOGLE_ACCOUNT_SCOPES);
  } catch (error) {
    return error instanceof SyntaxError || error instanceof TypeError
      ? { outcome: "refused" as const, reason: "google-workspace-service-account-material-invalid" }
      : { outcome: "refused" as const, reason: "google-workspace-initialization-transport-unavailable" };
  }
  if (!response.ok) {
    return { outcome: "refused" as const, reason: `google-workspace-initialization-delegation-refused-${response.status}` };
  }
  let accessToken: unknown;
  try { accessToken = (await response.json() as { access_token?: unknown }).access_token; } catch { accessToken = undefined; }
  if (typeof accessToken !== "string" || !accessToken) {
    return { outcome: "refused" as const, reason: "google-workspace-initialization-token-response-invalid" };
  }
  let probe: Response;
  try {
    probe = await fetch(userProbe(material.GOOGLE_ADMIN_SUBJECT), { headers: { authorization: `Bearer ${accessToken}` } });
  } catch {
    return { outcome: "refused" as const, reason: "google-workspace-initialization-transport-unavailable" };
  }
  if (!probe.ok) return { outcome: "refused" as const, reason: `google-workspace-initialization-authority-refused-${probe.status}` };
  return { outcome: "initialized" as const, world: { ...material, GOOGLE_DELEGATED_AUTHORITY_OBSERVED: true } };
}

const capabilities = {
  "account-custody": {
    description: "Creates, places, renames, suspends, and restores domain accounts.",
    validate: validator("account-custody", GOOGLE_ACCOUNT_SCOPES, userProbe),
  },
  "access-group-stewardship": {
    description: "Creates owned access groups and reconciles their membership.",
    validate: validator("access-group-stewardship", GOOGLE_GROUP_SCOPES, (admin) =>
      `${GOOGLE_DIRECTORY_API_BASE_URL}groups?userKey=${encodeURIComponent(admin)}&maxResults=1`),
  },
  "entitlement-assignment": {
    description: "Assigns and withdraws commercial Workspace entitlements.",
    validate: validator("entitlement-assignment", GOOGLE_ENTITLEMENT_SCOPES, userProbe),
  },
} satisfies ProviderCapabilityMap<GoogleWorkspaceWorld>;

export default defineProvider<
  "google-workspace",
  typeof credentialSchema,
  GoogleWorkspaceWorld,
  typeof capabilities
>({
  label: "google-workspace",
  credentialRequirement: {
    schema: credentialSchema,
    elements: {
      GOOGLE_SA_KEY: {
        description: "Google service-account JSON used for domain-wide delegation.",
        required: true,
        confidential: true,
      },
      GOOGLE_ADMIN_SUBJECT: {
        description: "Administrative domain identity impersonated by the delegated signer.",
        required: true,
        confidential: false,
      },
    },
  },
  initialize: initializeWorld,
  capabilities,
});
