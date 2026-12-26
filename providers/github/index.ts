import { defineProvider } from "@sdlcworks/components";
import type { ProviderCapabilityMap } from "@sdlcworks/providers";
import { z } from "zod";

export const GITHUB_API_BASE_URL = "https://api.github.com/";
export const GITHUB_RELEASE_ORIGIN_REFUSAL = "github-release-publish-origin-unsupported";
const GITHUB_ENTERPRISE_API_PATH = "api/v3/";
const GITHUB_AUTHORIZATION_URL = "https://github.com/login/oauth/authorize";
const GITHUB_TOKEN_URL = "https://github.com/login/oauth/access_token";
const ADMIN_ORG_SCOPE = "admin:org";
const REPOSITORY_SCOPE = "repo";
const CREDENTIAL_ACQUISITION_REFUSAL = "github-credential-acquisition-refused";

function normalizeBaseUrl(origin: string): string {
  return new URL(
    GITHUB_ENTERPRISE_API_PATH,
    `${origin.replace(/\/+$/, "")}/`,
  ).toString();
}

const schema = z.object({
  GH_TOKEN: z.string().min(1),
  GITHUB_BASE_URL: z.url()
    .refine((value) => {
      const url = new URL(value);
      return (url.protocol === "https:" || url.protocol === "http:") &&
        url.username === "" && url.password === "" &&
        url.pathname === "/" && !url.href.includes("?") && !url.href.includes("#");
    }, { message: "GitHub base URL must be an origin" })
    .optional(),
}).passthrough();
type GithubMaterial = z.infer<typeof schema> & {
  GITHUB_BASE_URL: string;
};
export type GithubWorld = GithubMaterial & {
  GITHUB_TOKEN_SCOPES: string[];
  openOrganizationObservation?: (scope: OrganizationObservationScope) => Promise<GitHubObservationWorld>;
};
export type GitHubWorld = GithubWorld;

export async function readGitHubApi(world: GithubMaterial, path: string, signal = AbortSignal.timeout(10_000)): Promise<Response> {
  return fetch(new URL(path, world.GITHUB_BASE_URL), {
    redirect: "error",
    signal,
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${world.GH_TOKEN}`,
      "user-agent": "sdlcworks",
      "x-github-api-version": "2022-11-28",
    },
  });
}

function probeUser(world: GithubMaterial): Promise<Response> {
  return readGitHubApi(world, "user");
}

async function validateRequiredScope(
  world: GithubWorld,
  requiredScope: string,
  missingScopeReason: string,
) {
  let response: Response;
  try {
    response = await probeUser(world);
  } catch {
    return { outcome: "unable-to-answer" as const, detail: "github-user-probe-unreachable" };
  }
  if (!response.ok) {
    return {
      outcome: "refused" as const,
      reason: `github-token-verify-${response.status}`,
    };
  }
  const scopes = (response.headers.get("x-oauth-scopes") ?? "")
    .split(",")
    .map((scope) => scope.trim())
    .filter((scope) => scope.length > 0);
  return scopes.includes(requiredScope)
    ? { outcome: "satisfied" as const }
    : { outcome: "refused" as const, reason: missingScopeReason };
}

export const githubNumericIdentity = z.number().int().positive();
const userIdentity = z.object({ id: githubNumericIdentity });

async function inspectToken(world: GithubMaterial): Promise<
  | { outcome: "satisfied"; scopes: string[]; userId: string }
  | { outcome: "refused"; reason: string }
  | { outcome: "unable-to-answer"; detail: string }
> {
  let response: Response;
  try {
    response = await probeUser(world);
  } catch {
    return {
      outcome: "unable-to-answer",
      detail: "github-user-probe-unreachable",
    };
  }
  if (!response.ok) {
    return {
      outcome: "refused",
      reason: `github-token-verify-${response.status}`,
    };
  }
  const identity = userIdentity.safeParse(await response.json().catch(() => undefined));
  if (!identity.success) {
    return { outcome: "refused", reason: "github-user-identity-invalid" };
  }
  return {
    outcome: "satisfied",
    userId: String(identity.data.id),
    scopes: (response.headers.get("x-oauth-scopes") ?? "")
      .split(",")
      .map((scope) => scope.trim())
      .filter((scope) => scope.length > 0),
  };
}

const capabilities = {
  "release-publish": {
    description: "Publishes release artifacts to GitHub Releases.",
    validate: async ({ world }: { world: GithubWorld }) => {
      if (world.GITHUB_BASE_URL !== GITHUB_API_BASE_URL) {
        return { outcome: "refused", reason: GITHUB_RELEASE_ORIGIN_REFUSAL };
      }
      let response: Response;
      try {
        response = await probeUser(world);
      } catch {
        return { outcome: "unable-to-answer", detail: "github-user-probe-unreachable" };
      }
      return response.ok
        ? { outcome: "satisfied" }
        : { outcome: "refused", reason: `github-token-verify-${response.status}` };
    },
  },
  "organization-settings": {
    description: "Manage the declared settings of a GitHub organization",
    validate: ({ world }: { world: GithubWorld }) =>
      validateRequiredScope(
        world,
        ADMIN_ORG_SCOPE,
        "github-admin-org-scope-required",
      ),
  },
  "organization-membership-invitations": {
    description: "Invite, administer, and remove GitHub organization members",
    validate: ({ world }: { world: GithubWorld }) =>
      validateRequiredScope(
        world,
        ADMIN_ORG_SCOPE,
        "github-admin-org-scope-required",
      ),
  },
  "repository-collaborator-administration": {
    description:
      "Grant, observe, adjust, and withdraw per-repository collaborator standing",
    validate: ({ world }: { world: GithubWorld }) =>
      validateRequiredScope(
        world,
        REPOSITORY_SCOPE,
        "github-repo-scope-required",
      ),
  },
} satisfies ProviderCapabilityMap<GithubWorld>;

const coordinateId = z.string().regex(/^[1-9][0-9]*$/);
const coordinateLogin = z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/i);
const observationScope = z.strictObject({
  organizationId: z.string().min(1),
  integrationName: z.string().min(1),
  memberId: z.string().min(1),
  actorId: coordinateId,
  target: z.strictObject({ id: coordinateId, login: coordinateLogin }),
  subject: z.strictObject({ id: coordinateId, login: coordinateLogin }),
  repositories: z.array(z.strictObject({
    id: coordinateId,
    name: z.enum(["main", "infra-components"]),
  })).length(2).refine(repos => new Set(repos.map(repo => repo.name)).size === 2 &&
    new Set(repos.map(repo => repo.id)).size === 2),
});
export type OrganizationObservationScope = z.infer<typeof observationScope>;
export type GitHubObservationWorld = Readonly<{
  GH_TOKEN?: never;
  GITHUB_BASE_URL: typeof GITHUB_API_BASE_URL;
  observation: Readonly<{
    scope: OrganizationObservationScope;
    get: (path: string, signal: AbortSignal) => Promise<Response>;
    close: () => void;
  }>;
}>;

export function isObservationWorld(world: unknown): world is GitHubObservationWorld {
  return typeof world === "object" && world !== null && "observation" in world;
}

async function openOrganizationObservation(world: GithubWorld, actorId: string, input: OrganizationObservationScope): Promise<GitHubObservationWorld> {
  const scope = observationScope.parse(input);
  if (scope.actorId !== actorId || world.GITHUB_BASE_URL !== GITHUB_API_BASE_URL) {
    throw new Error("github-observation-authority-mismatch");
  }
  for (const capability of ["organization-membership-invitations", "repository-collaborator-administration"] as const) {
    const verdict = await capabilities[capability].validate({ world });
    if (verdict.outcome !== "satisfied") throw new Error("github-observation-capability-unavailable");
  }
  const org = encodeURIComponent(scope.target.login);
  const user = encodeURIComponent(scope.subject.login);
  const allowed = new Set([
    `orgs/${org}`, `users/${user}`, `orgs/${org}/memberships/${user}`,
    ...scope.repositories.flatMap(repo => {
      const path = `repos/${org}/${encodeURIComponent(repo.name)}`;
      return [path, `${path}/collaborators/${user}/permission`];
    }),
  ]);
  const lifetime = new AbortController();
  const expiry = AbortSignal.timeout(20_000);
  let material: GithubMaterial | undefined = {
    GH_TOKEN: world.GH_TOKEN, GITHUB_BASE_URL: GITHUB_API_BASE_URL,
  };
  const close = () => {
    material = undefined;
    lifetime.abort();
    expiry.removeEventListener("abort", close);
  };
  expiry.addEventListener("abort", close, { once: true });
  return Object.freeze({
    GITHUB_BASE_URL: GITHUB_API_BASE_URL,
    observation: Object.freeze({
      scope,
      get: (path: string, signal: AbortSignal) => {
        if (!material || expiry.aborted || !allowed.has(path)) throw new Error("github-observation-read-refused");
        return readGitHubApi(material, path, AbortSignal.any([signal, lifetime.signal, expiry]));
      },
      close,
    }),
  });
}

export default defineProvider<"github", typeof schema, GithubWorld, typeof capabilities>({
  label: "github",
  credentialRequirement: {
    schema,
    elements: {
      GH_TOKEN: {
        description:
          "GitHub token; release publication needs repo access, organization stewardship needs admin:org scope.",
        required: true,
        confidential: true,
      },
      GITHUB_BASE_URL: {
        description: "Optional origin of a GitHub Enterprise Server instance.",
        required: false,
        confidential: false,
      },
    },
  },
  initialize: async (material) => {
    const world = {
      ...material,
      GITHUB_BASE_URL: material.GITHUB_BASE_URL === undefined
        ? GITHUB_API_BASE_URL
        : normalizeBaseUrl(material.GITHUB_BASE_URL),
    };
    const inspection = await inspectToken(world);
    if (inspection.outcome !== "satisfied") {
      return {
        outcome: "refused",
        reason: inspection.outcome === "refused" ? inspection.reason : inspection.detail,
      };
    }
    return {
      outcome: "initialized",
      bindingAuthority: {
        service: world.GITHUB_BASE_URL,
        subjectKind: "user",
        subjectId: inspection.userId,
      },
      world: {
        ...world,
        GITHUB_TOKEN_SCOPES: inspection.scopes,
        openOrganizationObservation: scope => openOrganizationObservation(
          { ...world, GITHUB_TOKEN_SCOPES: inspection.scopes }, inspection.userId, scope,
        ),
      },
    };
  },
  capabilities,
  acquisition: {
    method: "authorization-code",
    clientShape: "confidential",
    scopes: {
      "release-publish": [REPOSITORY_SCOPE],
      "organization-settings": [ADMIN_ORG_SCOPE],
      "organization-membership-invitations": [ADMIN_ORG_SCOPE],
      "repository-collaborator-administration": [REPOSITORY_SCOPE],
    },
    constructAuthorizationAddress: (input) => {
      const url = new URL(GITHUB_AUTHORIZATION_URL);
      url.searchParams.set("client_id", input.clientId);
      url.searchParams.set("redirect_uri", input.redirectUri);
      url.searchParams.set("state", input.state);
      url.searchParams.set("code_challenge", input.codeChallenge);
      url.searchParams.set("code_challenge_method", "S256");
      url.searchParams.set("scope", input.scopes.join(" "));
      return { outcome: "constructed", authorizationAddress: url.toString() };
    },
    redeem: async (input) => {
      if (input.client.shape !== "confidential") {
        return { outcome: "refused", reason: CREDENTIAL_ACQUISITION_REFUSAL };
      }
      let response: Response;
      try {
        response = await fetch(GITHUB_TOKEN_URL, {
          method: "POST",
          headers: {
            accept: "application/json",
            "content-type": "application/x-www-form-urlencoded",
          },
          body: new URLSearchParams({
            client_id: input.client.clientId,
            client_secret: input.client.clientSecret,
            code: input.code,
            redirect_uri: input.redirectUri,
            code_verifier: input.codeVerifier,
          }),
        });
      } catch {
        return { outcome: "refused", reason: CREDENTIAL_ACQUISITION_REFUSAL };
      }
      if (!response.ok) {
        return { outcome: "refused", reason: CREDENTIAL_ACQUISITION_REFUSAL };
      }
      let body: unknown;
      try {
        body = await response.json();
      } catch {
        return { outcome: "refused", reason: CREDENTIAL_ACQUISITION_REFUSAL };
      }
      if (
        typeof body !== "object"
        || body === null
        || "error" in body
        || !("access_token" in body)
        || typeof body.access_token !== "string"
        || body.access_token.trim().length === 0
      ) {
        return { outcome: "refused", reason: CREDENTIAL_ACQUISITION_REFUSAL };
      }
      return { outcome: "redeemed", material: { GH_TOKEN: body.access_token } };
    },
  },
});
