import { defineProvider } from "@sdlcworks/components";
import type { ProviderCapabilityMap } from "@sdlcworks/providers";
import { z } from "zod";

export const GITLAB_DEFAULT_BASE_URL = "https://gitlab.com/api/v4/";
const GITLAB_DEFAULT_ORIGIN = "https://gitlab.com";
const API_PATH = "api/v4/";
const API_SCOPE = "api";
const ACCEPT = "application/json";
const USER_AGENT = "sdlcworks";
const TOKEN_VERIFY_REFUSAL = "gitlab-token-verify";
const TOKEN_INTROSPECTION_REFUSAL = "gitlab-token-introspection";
const API_SCOPE_REFUSAL = "gitlab-api-scope-required";
const GITLAB_AUTHORIZATION_URL = "https://gitlab.com/oauth/authorize";
const GITLAB_TOKEN_URL = "https://gitlab.com/oauth/token";
const RENEWAL_HANDLE_ELEMENT = "GITLAB_OAUTH_REFRESH_TOKEN";
const RENEWAL_GRANT_KIND = "renewal-grant";
const CREDENTIAL_ACQUISITION_REFUSAL = "gitlab-credential-acquisition-refused";
const ELEMENTS_BOTH_SUPPLIED = "gitlab-credential-elements-both-supplied";
const ELEMENT_MISSING = "gitlab-credential-element-missing";
const RENEWAL_CLIENT_ABSENT = "gitlab-renewal-client-material-absent";
const RENEWAL_VENDOR_HOSTED_ONLY = "gitlab-renewal-handle-vendor-hosted-only";
const RENEWAL_REFUSAL = "gitlab-credential-renewal-refused";
const RENEWAL_UNREACHABLE = "gitlab-credential-renewal-unreachable";
const FORM_CONTENT_TYPE = "application/x-www-form-urlencoded";
const PROOF_KEY_METHOD = "S256";

function normalizeBaseUrl(origin: string): string {
  return new URL(API_PATH, `${origin.replace(/\/+$/, "")}/`).toString();
}

const schema = z.object({
  GITLAB_TOKEN: z.string().min(1).optional(),
  GITLAB_OAUTH_REFRESH_TOKEN: z.string().min(1).optional(),
  GITLAB_BASE_URL: z.url()
    .refine((value) => {
      const url = URL.parse(value);
      return url !== null && url.pathname === "/" && url.search === "" && url.hash === "";
    }, { message: "GitLab base URL must be an origin" })
    .default(GITLAB_DEFAULT_ORIGIN),
}).passthrough().superRefine((material, context) => {
  const tokenPresent = material.GITLAB_TOKEN !== undefined;
  const handlePresent = material.GITLAB_OAUTH_REFRESH_TOKEN !== undefined;
  if (tokenPresent && handlePresent) {
    context.addIssue({ code: "custom", path: [ELEMENTS_BOTH_SUPPLIED], message: ELEMENTS_BOTH_SUPPLIED });
  } else if (!tokenPresent && !handlePresent) {
    context.addIssue({ code: "custom", path: [ELEMENT_MISSING], message: ELEMENT_MISSING });
  }
});

type GitLabAddress = { GITLAB_TOKEN: string; GITLAB_BASE_URL: string };
export type GitLabWorld = {
  GITLAB_TOKEN: string;
  GITLAB_BASE_URL: string;
  GITLAB_GRANT_KIND?: typeof RENEWAL_GRANT_KIND;
  GITLAB_USER_ID?: number;
  GITLAB_USERNAME?: string;
  GITLAB_TOKEN_SCOPES: string[];
  [key: string]: unknown;
};

const userResponseSchema = z.object({
  id: z.number().int().positive(),
  username: z.string().min(1),
}).passthrough();

const tokenResponseSchema = z.object({
  scopes: z.array(z.string()),
}).passthrough();

export function request(world: GitLabAddress, endpoint: string, options?: Pick<RequestInit, "signal" | "redirect">): Promise<Response> {
  return fetch(new URL(endpoint, world.GITLAB_BASE_URL), {
    ...options,
    headers: {
      accept: ACCEPT,
      authorization: `Bearer ${world.GITLAB_TOKEN}`,
      "user-agent": USER_AGENT,
    },
  });
}

type Attestation = {
  userId: number;
  username: string;
  scopes: string[];
};

async function inspectAdministration(world: GitLabAddress): Promise<
  | { outcome: "satisfied"; attestation: Attestation }
  | { outcome: "refused"; reason: string }
  | { outcome: "unable-to-answer"; detail: string }
> {
  let attestedUser: z.infer<typeof userResponseSchema>;
  let userResponse: Response;
  try {
    userResponse = await request(world, "user");
  } catch {
    return { outcome: "unable-to-answer" as const, detail: "gitlab-user-probe-unreachable" };
  }
  if (!userResponse.ok) {
    return {
      outcome: "refused" as const,
      reason: `${TOKEN_VERIFY_REFUSAL}-${userResponse.status}`,
    };
  }
  try {
    attestedUser = userResponseSchema.parse(await userResponse.json());
  } catch {
    return { outcome: "unable-to-answer" as const, detail: "gitlab-user-probe-unreadable" };
  }

  let tokenResponse: Response;
  try {
    tokenResponse = await request(world, "personal_access_tokens/self");
  } catch {
    return {
      outcome: "unable-to-answer" as const,
      detail: "gitlab-token-introspection-unreachable",
    };
  }
  if (!tokenResponse.ok) {
    return {
      outcome: "refused" as const,
      reason: `${TOKEN_INTROSPECTION_REFUSAL}-${tokenResponse.status}`,
    };
  }

  let tokenTestimony: z.infer<typeof tokenResponseSchema>;
  try {
    tokenTestimony = tokenResponseSchema.parse(await tokenResponse.json());
  } catch {
    return {
      outcome: "unable-to-answer" as const,
      detail: "gitlab-token-introspection-unreadable",
    };
  }
  return tokenTestimony.scopes.includes(API_SCOPE)
    ? {
      outcome: "satisfied" as const,
      attestation: {
        userId: attestedUser.id,
        username: attestedUser.username,
        scopes: tokenTestimony.scopes,
      },
    }
    : { outcome: "refused" as const, reason: API_SCOPE_REFUSAL };
}

type Inspection =
  | { outcome: "satisfied"; attestation: Attestation }
  | { outcome: "refused"; reason: string }
  | { outcome: "unable-to-answer"; detail: string };

async function inspectRenewedGrant(world: GitLabAddress, scopes: string[]): Promise<Inspection> {
  let userResponse: Response;
  try {
    userResponse = await request(world, "user");
  } catch {
    return { outcome: "unable-to-answer", detail: "gitlab-user-probe-unreachable" };
  }
  if (!userResponse.ok) {
    return { outcome: "refused", reason: `${TOKEN_VERIFY_REFUSAL}-${userResponse.status}` };
  }
  let attestedUser: z.infer<typeof userResponseSchema>;
  try {
    attestedUser = userResponseSchema.parse(await userResponse.json());
  } catch {
    return { outcome: "unable-to-answer", detail: "gitlab-user-probe-unreadable" };
  }
  return scopes.includes(API_SCOPE)
    ? {
      outcome: "satisfied",
      attestation: { userId: attestedUser.id, username: attestedUser.username, scopes },
    }
    : { outcome: "refused", reason: API_SCOPE_REFUSAL };
}

const renewalResponseSchema = z.object({
  access_token: z.string().trim().min(1),
  refresh_token: z.string().trim().min(1),
  scope: z.string().optional(),
}).passthrough();

type Renewal =
  | { outcome: "renewed"; accessToken: string; refreshToken: string; scopes: string[] }
  | { outcome: "refused"; reason: string }
  | { outcome: "unable-to-answer"; detail: string };

async function renewGrant(
  refreshToken: string,
  client: { clientId: string; clientSecret: string },
): Promise<Renewal> {
  let response: Response;
  try {
    response = await fetch(GITLAB_TOKEN_URL, {
      method: "POST",
      headers: { accept: ACCEPT, "content-type": FORM_CONTENT_TYPE, "user-agent": USER_AGENT },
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
  if (!response.ok) {
    return { outcome: "refused", reason: RENEWAL_REFUSAL };
  }
  let body: z.infer<typeof renewalResponseSchema>;
  try {
    body = renewalResponseSchema.parse(await response.json());
  } catch {
    return { outcome: "refused", reason: RENEWAL_REFUSAL };
  }
  return {
    outcome: "renewed",
    accessToken: body.access_token,
    refreshToken: body.refresh_token,
    scopes: (body.scope ?? "").split(/\s+/).filter((scope) => scope.length > 0),
  };
}

async function validateAdministration(world: GitLabWorld) {
  const result = world.GITLAB_GRANT_KIND === RENEWAL_GRANT_KIND
    ? await inspectRenewedGrant(world, world.GITLAB_TOKEN_SCOPES)
    : await inspectAdministration(world);
  return result.outcome === "satisfied" ? { outcome: "satisfied" as const } : result;
}

const capabilities = {
  "group-membership-administration": {
    description: "Attach, observe, and detach principals in a GitLab group.",
    validate: ({ world }: { world: GitLabWorld }) => validateAdministration(world),
  },
  "project-access-administration": {
    description: "Raise principal access on projects within a GitLab group.",
    validate: ({ world }: { world: GitLabWorld }) => validateAdministration(world),
  },
} satisfies ProviderCapabilityMap<GitLabWorld>;

export default defineProvider<"gitlab", typeof schema, GitLabWorld, typeof capabilities>({
  label: "gitlab",
  credentialRequirement: {
    schema,
    elements: {
      GITLAB_TOKEN: {
        description:
          "GitLab personal access token with API scope; supply exactly one of GITLAB_TOKEN or GITLAB_OAUTH_REFRESH_TOKEN.",
        required: false,
        confidential: true,
      },
      GITLAB_OAUTH_REFRESH_TOKEN: {
        description:
          "GitLab renewal handle acquired by authorization, single-use and rotated on every act; supply exactly one of GITLAB_TOKEN or GITLAB_OAUTH_REFRESH_TOKEN.",
        required: false,
        confidential: true,
      },
      GITLAB_BASE_URL: {
        description: "Optional origin of a self-managed GitLab instance.",
        required: false,
        confidential: false,
      },
    },
  },
  initialize: async (material, context) => {
    if (material.GITLAB_TOKEN !== undefined) {
      const address = {
        ...material,
        GITLAB_TOKEN: material.GITLAB_TOKEN,
        GITLAB_BASE_URL: normalizeBaseUrl(material.GITLAB_BASE_URL),
      };
      const inspection = await inspectAdministration(address);
      if (inspection.outcome !== "satisfied") {
        return {
          outcome: "refused",
          reason: inspection.outcome === "refused" ? inspection.reason : inspection.detail,
        };
      }
      return {
        outcome: "initialized",
        world: {
          ...address,
          GITLAB_USER_ID: inspection.attestation.userId,
          GITLAB_USERNAME: inspection.attestation.username,
          GITLAB_TOKEN_SCOPES: inspection.attestation.scopes,
        },
      };
    }
    const handle = material.GITLAB_OAUTH_REFRESH_TOKEN!;
    if (context.client?.shape !== "confidential") {
      return { outcome: "refused", reason: RENEWAL_CLIENT_ABSENT };
    }
    const baseUrl = normalizeBaseUrl(material.GITLAB_BASE_URL);
    if (baseUrl !== GITLAB_DEFAULT_BASE_URL) {
      return { outcome: "refused", reason: RENEWAL_VENDOR_HOSTED_ONLY };
    }
    const renewal = await renewGrant(handle, context.client);
    if (renewal.outcome !== "renewed") return renewal;
    const { [RENEWAL_HANDLE_ELEMENT]: _consumed, ...retained } = material;
    const address = { ...retained, GITLAB_TOKEN: renewal.accessToken, GITLAB_BASE_URL: baseUrl };
    const inspection = await inspectRenewedGrant(address, renewal.scopes);
    return {
      outcome: "initialized",
      world: {
        ...address,
        GITLAB_GRANT_KIND: RENEWAL_GRANT_KIND,
        ...(inspection.outcome === "satisfied"
          ? {
            GITLAB_USER_ID: inspection.attestation.userId,
            GITLAB_USERNAME: inspection.attestation.username,
          }
          : {}),
        GITLAB_TOKEN_SCOPES: renewal.scopes,
      },
      ...(renewal.refreshToken !== handle
        ? { succession: { ...material, [RENEWAL_HANDLE_ELEMENT]: renewal.refreshToken } }
        : {}),
    };
  },
  capabilities,
  acquisition: {
    method: "authorization-code",
    clientShape: "confidential",
    scopes: {
      "group-membership-administration": [API_SCOPE],
      "project-access-administration": [API_SCOPE],
    },
    constructAuthorizationAddress: (input) => {
      const url = new URL(GITLAB_AUTHORIZATION_URL);
      url.searchParams.set("client_id", input.clientId);
      url.searchParams.set("redirect_uri", input.redirectUri);
      url.searchParams.set("response_type", "code");
      url.searchParams.set("state", input.state);
      url.searchParams.set("scope", input.scopes.join(" "));
      url.searchParams.set("code_challenge", input.codeChallenge);
      url.searchParams.set("code_challenge_method", PROOF_KEY_METHOD);
      return { outcome: "constructed", authorizationAddress: url.toString() };
    },
    redeem: async (input) => {
      if (input.client.shape !== "confidential") {
        return { outcome: "refused", reason: CREDENTIAL_ACQUISITION_REFUSAL };
      }
      let body: z.infer<typeof renewalResponseSchema>;
      try {
        const response = await fetch(GITLAB_TOKEN_URL, {
          method: "POST",
          headers: { accept: ACCEPT, "content-type": FORM_CONTENT_TYPE, "user-agent": USER_AGENT },
          body: new URLSearchParams({
            client_id: input.client.clientId,
            client_secret: input.client.clientSecret,
            code: input.code,
            grant_type: "authorization_code",
            redirect_uri: input.redirectUri,
            code_verifier: input.codeVerifier,
          }),
        });
        if (!response.ok) {
          return { outcome: "refused", reason: CREDENTIAL_ACQUISITION_REFUSAL };
        }
        body = renewalResponseSchema.parse(await response.json());
      } catch {
        return { outcome: "refused", reason: CREDENTIAL_ACQUISITION_REFUSAL };
      }
      return {
        outcome: "redeemed",
        material: { [RENEWAL_HANDLE_ELEMENT]: body.refresh_token, GITLAB_BASE_URL: GITLAB_DEFAULT_ORIGIN },
      };
    },
  },
});
