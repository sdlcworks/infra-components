import * as cloudflare from "@pulumi/cloudflare";
import { defineProvider } from "@sdlcworks/components";
import type { ProviderAcquisitionClientMaterial, ProviderCapabilityMap } from "@sdlcworks/providers";
import { z } from "zod";

const CLOUDFLARE_AUTHORIZATION_URL = "https://dash.cloudflare.com/oauth2/auth";
const CLOUDFLARE_TOKEN_URL = "https://dash.cloudflare.com/oauth2/token";
const CLOUDFLARE_TOKEN_VERIFY_URL = "https://api.cloudflare.com/client/v4/user/tokens/verify";
const OFFLINE_ACCESS_SCOPE = "offline_access";
const RENEWAL_HANDLE_ELEMENT = "CLOUDFLARE_OAUTH_REFRESH_TOKEN";
const CREDENTIAL_ACQUISITION_REFUSAL = "cloudflare-credential-acquisition-refused";
const ELEMENTS_BOTH_SUPPLIED = "cloudflare-credential-elements-both-supplied";
const ELEMENT_MISSING = "cloudflare-credential-element-missing";
const RENEWAL_CLIENT_ABSENT = "cloudflare-renewal-client-material-absent";
const RENEWAL_REFUSAL = "cloudflare-credential-renewal-refused";
const RENEWAL_UNREACHABLE = "cloudflare-credential-renewal-unreachable";
const TOKEN_VERIFY_UNREACHABLE = "cloudflare-token-verify-unreachable";
const ACCEPT = "application/json";
const FORM_CONTENT_TYPE = "application/x-www-form-urlencoded";
const PROOF_KEY_METHOD = "S256";

const ZONE_READ_SCOPE = "zone.read";
const DNS_WRITE_SCOPE = "dns.write";
const WORKERS_SCRIPTS_WRITE_SCOPE = "workers-scripts.write";
const WORKERS_ROUTES_WRITE_SCOPE = "workers-routes.write";
const WORKERS_R2_WRITE_SCOPE = "workers-r2.write";
const D1_WRITE_SCOPE = "d1.write";

const worldShape = z.object({
  CLOUDFLARE_API_TOKEN: z.string().min(1),
  CLOUDFLARE_ACCOUNT_ID: z.string().min(1).optional(),
}).passthrough();

export type CloudflareWorld = z.infer<typeof worldShape>;

const schema = z.object({
  CLOUDFLARE_API_TOKEN: z.string().min(1).optional(),
  CLOUDFLARE_OAUTH_REFRESH_TOKEN: z.string().min(1).optional(),
  CLOUDFLARE_ACCOUNT_ID: z.string().min(1).optional(),
}).passthrough().superRefine((material, context) => {
  const tokenPresent = material.CLOUDFLARE_API_TOKEN !== undefined;
  const handlePresent = material.CLOUDFLARE_OAUTH_REFRESH_TOKEN !== undefined;
  if (tokenPresent && handlePresent) {
    context.addIssue({ code: "custom", path: [ELEMENTS_BOTH_SUPPLIED], message: ELEMENTS_BOTH_SUPPLIED });
  } else if (!tokenPresent && !handlePresent) {
    context.addIssue({ code: "custom", path: [ELEMENT_MISSING], message: ELEMENT_MISSING });
  }
});

const grantResponseSchema = z.object({
  access_token: z.string().trim().min(1),
  refresh_token: z.string().optional(),
}).passthrough();

async function validate(world: CloudflareWorld) {
  let response: Response;
  try {
    response = await fetch(CLOUDFLARE_TOKEN_VERIFY_URL, {
      headers: { authorization: `Bearer ${world.CLOUDFLARE_API_TOKEN}` },
    });
  } catch {
    return { outcome: "unable-to-answer" as const, detail: TOKEN_VERIFY_UNREACHABLE };
  }
  if (!response.ok) return { outcome: "refused" as const, reason: `cloudflare-token-verify-${response.status}` };
  return { outcome: "satisfied" as const };
}

type Renewal =
  | { outcome: "renewed"; accessToken: string; refreshToken?: string }
  | { outcome: "refused"; reason: string }
  | { outcome: "unable-to-answer"; detail: string };

async function renewGrant(
  refreshToken: string,
  client: Extract<ProviderAcquisitionClientMaterial, { shape: "confidential" }>,
): Promise<Renewal> {
  let response: Response;
  try {
    response = await fetch(CLOUDFLARE_TOKEN_URL, {
      method: "POST",
      headers: { accept: ACCEPT, "content-type": FORM_CONTENT_TYPE },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: refreshToken,
        client_id: client.clientId,
        client_secret: client.clientSecret,
      }),
    });
  } catch {
    return { outcome: "unable-to-answer", detail: RENEWAL_UNREACHABLE };
  }
  if (!response.ok) return { outcome: "refused", reason: RENEWAL_REFUSAL };
  let body: z.infer<typeof grantResponseSchema>;
  try {
    body = grantResponseSchema.parse(await response.json());
  } catch {
    return { outcome: "refused", reason: RENEWAL_REFUSAL };
  }
  const successor = body.refresh_token?.trim();
  return {
    outcome: "renewed",
    accessToken: body.access_token,
    ...(successor ? { refreshToken: successor } : {}),
  };
}

const capabilities = {
  "name-registration": { description: "Registers public names and routes in Cloudflare.", validate: ({ world }: { world: CloudflareWorld }) => validate(world) },
  workers: { description: "Creates and updates Cloudflare Workers and their routes.", validate: ({ world }: { world: CloudflareWorld }) => validate(world) },
  "object-store": { description: "Creates and manages Cloudflare object storage.", validate: ({ world }: { world: CloudflareWorld }) => world.CLOUDFLARE_ACCOUNT_ID ? validate(world) : Promise.resolve({ outcome: "refused" as const, reason: "account-id-not-provided" }) },
  "d1-database": { description: "Creates and manages Cloudflare D1 databases.", validate: ({ world }: { world: CloudflareWorld }) => world.CLOUDFLARE_ACCOUNT_ID ? validate(world) : Promise.resolve({ outcome: "refused" as const, reason: "account-id-not-provided" }) },
} satisfies ProviderCapabilityMap<CloudflareWorld>;

export default defineProvider<"cloudflare", typeof schema, CloudflareWorld, typeof capabilities, cloudflare.Provider>({
  label: "cloudflare",
  credentialRequirement: {
    schema,
    elements: {
      CLOUDFLARE_API_TOKEN: {
        description: "Cloudflare API token; supply exactly one of CLOUDFLARE_API_TOKEN or CLOUDFLARE_OAUTH_REFRESH_TOKEN.",
        required: false,
        confidential: true,
      },
      CLOUDFLARE_OAUTH_REFRESH_TOKEN: {
        description: "Cloudflare renewal handle acquired by authorization; supply exactly one of CLOUDFLARE_API_TOKEN or CLOUDFLARE_OAUTH_REFRESH_TOKEN.",
        required: false,
        confidential: true,
      },
      CLOUDFLARE_ACCOUNT_ID: { description: "Cloudflare account identifier.", required: false, confidential: false },
    },
  },
  initialize: async (material, context) => {
    if (material.CLOUDFLARE_API_TOKEN !== undefined) {
      const world: CloudflareWorld = { ...material, CLOUDFLARE_API_TOKEN: material.CLOUDFLARE_API_TOKEN };
      return { outcome: "initialized", world };
    }
    const handle = material.CLOUDFLARE_OAUTH_REFRESH_TOKEN!;
    if (context.client?.shape !== "confidential") {
      return { outcome: "refused", reason: RENEWAL_CLIENT_ABSENT };
    }
    const renewal = await renewGrant(handle, context.client);
    if (renewal.outcome !== "renewed") return renewal;
    const { [RENEWAL_HANDLE_ELEMENT]: _consumed, ...retained } = material;
    const world: CloudflareWorld = { ...retained, CLOUDFLARE_API_TOKEN: renewal.accessToken };
    return {
      outcome: "initialized",
      world,
      ...(renewal.refreshToken !== undefined && renewal.refreshToken !== handle
        ? { succession: { ...material, [RENEWAL_HANDLE_ELEMENT]: renewal.refreshToken } }
        : {}),
    };
  },
  constructActor: (world, { name }) => new cloudflare.Provider(name, { apiToken: world.CLOUDFLARE_API_TOKEN }),
  capabilities,
  acquisition: {
    method: "authorization-code",
    clientShape: "confidential",
    scopes: {
      "name-registration": [ZONE_READ_SCOPE, DNS_WRITE_SCOPE],
      workers: [WORKERS_SCRIPTS_WRITE_SCOPE, WORKERS_ROUTES_WRITE_SCOPE, ZONE_READ_SCOPE],
      "object-store": [WORKERS_R2_WRITE_SCOPE],
      "d1-database": [D1_WRITE_SCOPE],
    },
    constructAuthorizationAddress: (input) => {
      const url = new URL(CLOUDFLARE_AUTHORIZATION_URL);
      url.searchParams.set("client_id", input.clientId);
      url.searchParams.set("redirect_uri", input.redirectUri);
      url.searchParams.set("response_type", "code");
      url.searchParams.set("state", input.state);
      url.searchParams.set("scope", [
        ...input.scopes.filter((scope) => scope !== OFFLINE_ACCESS_SCOPE),
        OFFLINE_ACCESS_SCOPE,
      ].join(" "));
      url.searchParams.set("code_challenge", input.codeChallenge);
      url.searchParams.set("code_challenge_method", PROOF_KEY_METHOD);
      return { outcome: "constructed", authorizationAddress: url.toString() };
    },
    redeem: async (input) => {
      if (input.client.shape !== "confidential") {
        return { outcome: "refused", reason: CREDENTIAL_ACQUISITION_REFUSAL };
      }
      let body: z.infer<typeof grantResponseSchema>;
      try {
        const response = await fetch(CLOUDFLARE_TOKEN_URL, {
          method: "POST",
          headers: { accept: ACCEPT, "content-type": FORM_CONTENT_TYPE },
          body: new URLSearchParams({
            grant_type: "authorization_code",
            code: input.code,
            redirect_uri: input.redirectUri,
            client_id: input.client.clientId,
            client_secret: input.client.clientSecret,
            code_verifier: input.codeVerifier,
          }),
        });
        if (!response.ok) {
          return { outcome: "refused", reason: CREDENTIAL_ACQUISITION_REFUSAL };
        }
        body = grantResponseSchema.parse(await response.json());
      } catch {
        return { outcome: "refused", reason: CREDENTIAL_ACQUISITION_REFUSAL };
      }
      const refreshToken = body.refresh_token?.trim();
      if (!refreshToken) {
        return { outcome: "refused", reason: CREDENTIAL_ACQUISITION_REFUSAL };
      }
      return { outcome: "redeemed", material: { [RENEWAL_HANDLE_ELEMENT]: refreshToken } };
    },
  },
});
