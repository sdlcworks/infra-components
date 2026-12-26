import { defineProvider } from "@sdlcworks/components";
import type { ProviderCapabilityMap } from "@sdlcworks/providers";
import { z } from "zod";

export const TAILSCALE_API_BASE_URL = "https://api.tailscale.com/api/v2/";
export const TAILSCALE_OAUTH_TOKEN_URL = new URL("oauth/token", TAILSCALE_API_BASE_URL).href;
const STABLE_TAILNET_ID = /^T[A-Za-z0-9]{1,127}$/;
const TARGET_PROBE_SCOPE = "policy_file:read";
const USER_SCOPE = "users";
const POLICY_SCOPE = "policy_file";
const AUTH_KEY_SCOPE = "auth_keys";
const DEVICE_SCOPE = "devices:core";
const AUDIT_SCOPE = "logs:configuration:read";
const TAG = /^tag:[a-zA-Z][a-zA-Z0-9-]*$/;
const MAX_LIFETIME_SECONDS = 86_400;

const schema = z.object({
  TS_OAUTH_CLIENT_ID: z.string().min(1),
  TS_OAUTH_CLIENT_SECRET: z.string().min(1),
  TS_TAILNET_ID: z.string().optional(),
}).passthrough();

export type TailscaleWorld = z.infer<typeof schema> & {
  authenticated: true;
  attestedTailnetId?: string;
};

class TailscaleRequestError extends Error {
  constructor(
    readonly operation: string,
    readonly status?: number,
  ) {
    super(status === undefined ? `${operation}-unreachable` : `${operation}-${status}`);
  }
}

async function mintAccessToken(
  world: Pick<TailscaleWorld, "TS_OAUTH_CLIENT_ID" | "TS_OAUTH_CLIENT_SECRET">,
  scope?: string,
  signal?: AbortSignal,
): Promise<string> {
  const body = new URLSearchParams({
    client_id: world.TS_OAUTH_CLIENT_ID,
    client_secret: world.TS_OAUTH_CLIENT_SECRET,
  });
  if (scope) body.set("scope", scope);
  let response: Response;
  try {
    response = await fetch(TAILSCALE_OAUTH_TOKEN_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body,
      signal,
      redirect: "error",
    });
  } catch {
    throw new TailscaleRequestError("tailscale-oauth-token");
  }
  if (!response.ok) {
    throw new TailscaleRequestError("tailscale-oauth-token", response.status);
  }
  let value: unknown;
  try {
    value = await response.json();
  } catch {
    throw new TailscaleRequestError("tailscale-oauth-token-response");
  }
  const parsed = z.object({ access_token: z.string().min(1), scope: z.string().optional() }).safeParse(value);
  if (!parsed.success) {
    throw new TailscaleRequestError("tailscale-oauth-token-response");
  }
  if (scope === TARGET_PROBE_SCOPE && parsed.data.scope !== undefined &&
      parsed.data.scope !== TARGET_PROBE_SCOPE) {
    throw new TailscaleRequestError("tailscale-target-scope");
  }
  return parsed.data.access_token;
}

function tailnetPath(tailnet: string, resource: string): string {
  if (!tailnet || tailnet === "." || tailnet === "..") {
    throw new TailscaleRequestError("tailscale-invalid-tailnet");
  }
  return `tailnet/${encodeURIComponent(tailnet)}/${resource}`;
}

async function request(path: string, token: string, init?: RequestInit): Promise<Response> {
  return fetch(new URL(path, TAILSCALE_API_BASE_URL), {
    ...init,
    redirect: "error",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
  });
}

function statusVerdict(operation: string, status: number) {
  return status === 408 || status === 429 || status >= 500
    ? { outcome: "unable-to-answer" as const, detail: `${operation}-${status}` }
    : { outcome: "refused" as const, reason: `${operation}-${status}` };
}

const credentialTestimony = z.object({
  id: z.string(),
  keyType: z.literal("client"),
  scopes: z.array(z.string()),
  tags: z.array(z.string().regex(TAG)).optional(),
  invalid: z.literal(false).optional(),
});

const targetClientRecord = credentialTestimony.extend({
  subject: z.string().optional(),
  expires: z.iso.datetime({ offset: true }).optional(),
  revoked: z.iso.datetime({ offset: true }).optional(),
});

async function attestTailnet(world: TailscaleWorld, target: string) {
  const clientId = world.TS_OAUTH_CLIENT_ID;
  if (clientId === "." || clientId === ".." || !STABLE_TAILNET_ID.test(target) ||
      target === clientId || target === world.TS_OAUTH_CLIENT_SECRET) {
    return { outcome: "refused", reason: "tailscale-target-refused" } as const;
  }
  const token = await mintAccessToken(world, TARGET_PROBE_SCOPE);
  const ownKey = `keys/${encodeURIComponent(clientId)}`;
  for (const tailnet of ["-", target]) {
    const response = await request(tailnetPath(tailnet, ownKey), token);
    if (response.status === 401 || response.status === 403) {
      return { outcome: "refused", reason: "tailscale-target-refused" } as const;
    }
    if (!response.ok) return { outcome: "unable-to-answer", detail: "tailscale-target-pending" } as const;
    const record = targetClientRecord.safeParse(await response.json());
    if (!record.success || record.data.id !== clientId ||
        (record.data.subject && record.data.subject !== clientId) ||
        !record.data.scopes.some((scope) => scope === TARGET_PROBE_SCOPE || scope === POLICY_SCOPE) ||
        (record.data.revoked && Date.parse(record.data.revoked) > Date.parse("0001-01-01T00:00:00Z")) ||
        (record.data.expires && Date.parse(record.data.expires) > Date.parse("0001-01-01T00:00:00Z") &&
          Date.parse(record.data.expires) <= Date.now())) {
      return { outcome: "unable-to-answer", detail: "tailscale-target-pending" } as const;
    }
  }
  return {
    outcome: "initialized",
    world: { ...world, attestedTailnetId: target },
    bindingAuthority: { service: TAILSCALE_API_BASE_URL, subjectKind: "tailnet", subjectId: target },
  } as const;
}

async function validateCapability(
  world: TailscaleWorld,
  capability: string,
  scopes: readonly string[],
  resource: string,
  testimony?: z.ZodType,
) {
  const operation = `tailscale-${capability}`;
  try {
    const token = await mintAccessToken(world);
    const clientId = world.TS_OAUTH_CLIENT_ID;
    if (clientId === "." || clientId === "..") {
      return { outcome: "refused" as const, reason: "tailscale-invalid-client-coordinate" };
    }
    const metadata = await request(tailnetPath("-", `keys/${encodeURIComponent(clientId)}`), token);
    if (!metadata.ok) return statusVerdict("tailscale-credential-metadata", metadata.status);
    const attested = credentialTestimony.safeParse(await metadata.json());
    if (!attested.success || attested.data.id !== clientId) {
      return { outcome: "unable-to-answer" as const, detail: "tailscale-credential-testimony-unverified" };
    }
    for (const scope of scopes) {
      const granted = attested.data.scopes;
      if (!granted.includes(scope) &&
        !(scope.endsWith(":read") && granted.includes(scope.slice(0, -5)))) {
        return { outcome: "refused" as const, reason: `tailscale-missing-scope-${scope}` };
      }
    }
    if (scopes.includes(AUTH_KEY_SCOPE) && !attested.data.tags?.length) {
      return { outcome: "refused" as const, reason: "tailscale-credential-tags-missing" };
    }
    const response = await request(tailnetPath("-", resource), token);
    if (scopes.includes(AUDIT_SCOPE) && response.status === 404) {
      return { outcome: "unavailable-on-this-world" as const };
    }
    if (!response.ok) return statusVerdict(operation, response.status);
    if (testimony && !testimony.safeParse(await response.json()).success) {
      return { outcome: "unable-to-answer" as const, detail: `${operation}-testimony-unverified` };
    }
    return { outcome: "satisfied" as const };
  } catch (error) {
    if (error instanceof TailscaleRequestError && error.status !== undefined) {
      return statusVerdict(error.operation, error.status);
    }
    return {
      outcome: "unable-to-answer" as const,
      detail: error instanceof TailscaleRequestError ? error.message : `${operation}-unverified`,
    };
  }
}

const capabilities = {
  "access-policy-authorship": {
    description: "Authors and guards the tailnet's complete access policy",
    validate: ({ world }: { world: TailscaleWorld }) =>
      validateCapability(world, "access-policy-authorship",
        [POLICY_SCOPE, "devices:posture_attributes", "devices:core:read"],
        "acl", z.object({})),
  },
  "device-enrollment-issuance": {
    description: "Issues bounded grants by which devices enroll",
    validate: ({ world }: { world: TailscaleWorld }) =>
      validateCapability(world, "device-enrollment-issuance", [AUTH_KEY_SCOPE, DEVICE_SCOPE],
        "keys", z.object({ keys: z.array(z.unknown()) })),
  },
  "enrollment-attribution-witnessing": {
    description: "Reads the world’s registration and mutation audit history",
    validate: ({ world }: { world: TailscaleWorld }) => {
      const end = Date.now();
      const window = new URLSearchParams({
        start: new Date(end - 60_000).toISOString(),
        end: new Date(end).toISOString(),
      });
      return validateCapability(world, "enrollment-attribution-witnessing", [AUDIT_SCOPE],
        `logging/configuration?${window}`, z.object({
          tailnet: z.string().min(1),
          logs: z.array(z.object({ eventTime: z.string() })),
        }));
    },
  },
  "member-standing-governance": {
    description: "Governs identities that have arrived in the tailnet",
    validate: ({ world }: { world: TailscaleWorld }) =>
      validateCapability(world, "member-standing-governance", [USER_SCOPE],
        "users", z.object({ users: z.array(z.unknown()) })),
  },
} satisfies ProviderCapabilityMap<TailscaleWorld>;

const issuance = z.object({
  tailnet: z.string().trim().min(1).max(253),
  organizationId: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/),
  heldIdentityId: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/),
  grantId: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/),
  marking: z.discriminatedUnion("mode", [
    z.object({ mode: z.literal("baseline"), marker: z.string().regex(TAG), identityTag: z.string().regex(TAG) }),
    z.object({ mode: z.literal("grant-stamp") }),
  ]),
  lifetimeSeconds: z.number().int().min(1).max(MAX_LIFETIME_SECONDS),
});

const createdKey = z.object({
  id: z.string().min(1).max(512),
  key: z.string().min(1).max(8192),
  created: z.string().datetime({ offset: true }).max(64),
  expires: z.string().datetime({ offset: true }).max(64),
});

/** A lookup hint only. Recovery must independently verify the issuer and key metadata. */
export async function tailscaleEnrollmentDescription(
  organizationId: string, heldIdentityId: string, grantId: string,
): Promise<string> {
  const coordinates = new TextEncoder().encode(JSON.stringify([organizationId, heldIdentityId, grantId]));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", coordinates));
  const hex = Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `sdlc-${hex.slice(0, 45)}`;
}

/** The caller supplies the applied policy's marking for a durably admitted, fenced demand. */
export async function issueTailscaleEnrollment(
  world: TailscaleWorld,
  input: z.infer<typeof issuance>,
  signal: AbortSignal,
) {
  const parsed = issuance.safeParse(input);
  if (!parsed.success || signal.aborted || ["-", ".", ".."].includes(parsed.data.tailnet)) {
    return { outcome: "world-refusal", reason: "tailscale-invalid-enrollment-demand" } as const;
  }
  const { tailnet, organizationId, heldIdentityId, grantId, marking, lifetimeSeconds } = parsed.data;
  if (marking.mode === "grant-stamp") {
    return { outcome: "world-refusal", reason: "tailscale-registration-stamp-unverified" } as const;
  }
  if (marking.marker === marking.identityTag) {
    return { outcome: "world-refusal", reason: "tailscale-invalid-enrollment-marking" } as const;
  }
  const description = await tailscaleEnrollmentDescription(organizationId, heldIdentityId, grantId);
  let token: string;
  try {
    token = await mintAccessToken(world, AUTH_KEY_SCOPE, signal);
  } catch (error) {
    if (error instanceof TailscaleRequestError && [400, 401, 403].includes(error.status ?? 0)) {
      return { outcome: "world-refusal", reason: "tailscale-enrollment-authority-refused" } as const;
    }
    return { outcome: "world-unreachable", undispatched: true } as const;
  }
  if (signal.aborted) return { outcome: "world-unreachable", undispatched: true } as const;

  try {
    const response = await request(tailnetPath(tailnet, "keys"), token, {
      method: "POST",
      signal,
      body: JSON.stringify({
        keyType: "auth",
        expirySeconds: lifetimeSeconds,
        description,
        capabilities: { devices: { create: {
          reusable: false,
          ephemeral: false,
          preauthorized: true,
          tags: [marking.marker, marking.identityTag],
        } } },
      }),
    });
    if ([400, 401, 403, 404].includes(response.status)) {
      return { outcome: "world-refusal", reason: "tailscale-enrollment-key-refused" } as const;
    }
    if (response.ok && !signal.aborted) {
      const key = createdKey.safeParse(await response.json());
      if (key.success && !signal.aborted) {
        const { id, key: secret, created, expires } = key.data;
        const duration = Date.parse(expires) - Date.parse(created);
        if (id.trim() && secret.trim() && duration > 0 && duration <= lifetimeSeconds * 1000) {
          return { outcome: "issued", keyId: id, secret, created, expires } as const;
        }
      }
    }
  } catch {
    // The POST may have reached the provider. Send only a fixed diagnostic to the issuer.
  }
  throw new TailscaleRequestError("tailscale-enrollment-issuance-uncertain");
}

export default defineProvider<"tailscale", typeof schema, TailscaleWorld, typeof capabilities>({
  label: "tailscale",
  credentialRequirement: {
    schema,
    elements: {
      TS_OAUTH_CLIENT_ID: {
        description: "Tailscale OAuth client identifier",
        required: true,
        confidential: true,
      },
      TS_TAILNET_ID: {
        description: "Canonical Tailscale tailnet ID for enrollment target proof",
        required: false,
        confidential: false,
      },
      TS_OAUTH_CLIENT_SECRET: {
        description: "Tailscale OAuth client secret",
        required: true,
        confidential: true,
      },
    },
  },
  initialize: async (material) => {
    const parsed = schema.safeParse(material);
    if (!parsed.success) {
      return { outcome: "refused", reason: "credential-material-nonconforming" };
    }
    try {
      const { attestedTailnetId: _untrusted, ...credentials } = parsed.data;
      const world = { ...credentials, authenticated: true as const };
      if (parsed.data.TS_TAILNET_ID !== undefined) {
        return await attestTailnet(world, parsed.data.TS_TAILNET_ID);
      }
      await mintAccessToken(world);
      return { outcome: "initialized", world };
    } catch (error) {
      if (error instanceof TailscaleRequestError && error.status !== undefined) {
        return statusVerdict(error.operation, error.status);
      }
      return { outcome: "unable-to-answer", detail: parsed.data.TS_TAILNET_ID === undefined ? "tailscale-oauth-token-unverified" : "tailscale-target-pending" };
    }
  },
  capabilities,
});
