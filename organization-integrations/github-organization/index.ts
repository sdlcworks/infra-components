import * as github from "@pulumi/github";
import * as pulumi from "@pulumi/pulumi";
import { OrganizationIntegration } from "@sdlcworks/components";
import { z } from "zod";
import { emailAddress } from "../../_internal/email-address.ts";
import declaration, { githubNumericIdentity, isObservationWorld, readGitHubApi, type GitHubObservationWorld, type GitHubWorld } from "../../providers/github/index.ts";

import {
  memberEvidenceShape,
  observationEvidenceSchema,
  observeMember,
  observeOrganization,
  previewEvidence,
  readMemberEvidence,
  repositoryPermission,
} from "../../providers/github/member-standing.ts";

const floorMode = z.literal("nonexclusive-floor").optional();

const repositoryGrantSchema = z.object({
  name: z.string().min(1),
  permission: repositoryPermission,
  mode: floorMode,
});

const repositoryGrantsSchema = z.array(repositoryGrantSchema)
  .superRefine((repositories, context) => {
    const seen = new Set<string>();
    repositories.forEach((repository, index) => {
      if (seen.has(repository.name)) {
        context.addIssue({
          code: "custom",
          message: "repository names must be unique within a member allocation",
          path: [index, "name"],
        });
      }
      seen.add(repository.name);
    });
  })
  .default([])
  .optional();

const memberScopeSchema = z.object({
  username: z.string().min(1),
  role: z.enum(["member", "admin"]).default("member"),
  repositories: repositoryGrantsSchema,
  mode: floorMode,
});

const organizationLogin = z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/i);
const organizationIdentity = z.object({
  login: organizationLogin,
  id: githubNumericIdentity,
});

const configurationSchema = z.strictObject({
  organizationLogin: z.string().min(1),
  billingEmail: emailAddress().optional(),
  displayName: z.string().min(1).optional(),
}).refine(config => (config.billingEmail === undefined) === (config.displayName === undefined), {
  message: "billingEmail and displayName must be declared together",
}).meta({
  oneOf: [
    { required: ["billingEmail", "displayName"] },
    { not: { anyOf: [{ required: ["billingEmail"] }, { required: ["displayName"] }] } },
  ],
});

function admitsObservation(
  allocation: z.infer<typeof memberScopeSchema>, world: GitHubObservationWorld,
) {
  const { subject, repositories } = world.observation.scope;
  const requested = allocation.repositories ?? [];
  return allocation.username === subject.login && allocation.role === "admin" &&
    allocation.mode === "nonexclusive-floor" && requested.length === repositories.length &&
    repositories.every(repo => requested.some(entry => entry.name === repo.name &&
      entry.mode === "nonexclusive-floor" && entry.permission === "pull"));
}

const integration = new OrganizationIntegration({
  metadata: {
    category: "code-host",
    external_container: "organization",
    member_allocation: "invitation-backed-membership",
  },
  configurationSchema,
  memberScopeSchema,
  outputSchema: z.object({
    externalOrganizationLogin: z.string(),
    externalOrganizationId: z.string(),
    externalPrincipalLogin: z.string().nullable(),
    externalMembershipId: z.string().nullable(),
    ...memberEvidenceShape,
    observation: observationEvidenceSchema.optional(),
  }),
});

function requiredGitHubInput(value: pulumi.Input<string | undefined>, reason: string): string | pulumi.Output<string> {
  const requireValue = (resolved: string | undefined) => {
    if (!resolved) throw new Error(reason);
    return resolved;
  };
  return typeof value === "string" ? requireValue(value) : pulumi.output(value).apply(requireValue);
}

function githubProvider(
  name: string,
  organizationLogin: pulumi.Input<string>,
  world: GitHubWorld,
) {
  return new github.Provider(name, {
    token: pulumi.secret(world.GH_TOKEN),
    owner: organizationLogin,
    baseUrl: world.GITHUB_BASE_URL,
  });
}

integration.implement(
  declaration,
  {
    stateSchema: z.object({
      organizationLogin: z.string(),
      organizationSettingsId: z.string().optional(),
      externalOrganizationId: z.string().optional(),
    }),
    resolveWorldCoordinate: async ({ configuration, provider }) => {
      const login = organizationLogin.safeParse(configuration.organizationLogin);
      if (!login.success) return { refusal: "target-refused" };
      try {
        const response = await readGitHubApi(provider, `orgs/${login.data}`);
        if (!response.ok) {
          if ([400, 401, 403, 404].includes(response.status) &&
              !response.headers.has("retry-after") &&
              response.headers.get("x-ratelimit-remaining") !== "0") {
            return { refusal: "target-refused" };
          }
          return { refusal: "target-unavailable" };
        }
        const identity = organizationIdentity.safeParse(await response.json());
        if (!identity.success) return { refusal: "target-unavailable" };
        if (identity.data.login.toLowerCase() !== login.data.toLowerCase()) {
          return { refusal: "target-refused" };
        }
        return {
          service: provider.GITHUB_BASE_URL,
          container_kind: "organization",
          container_id: String(identity.data.id),
        };
      } catch {
        return { refusal: "target-unavailable" };
      }
    },
    provision: async ({ $, configuration, state, provider, organizationId, integrationName, memberScopes }) => {
      const world = provider as GitHubWorld | GitHubObservationWorld;
      if (isObservationWorld(world)) {
        const { scope } = world.observation;
        const allocation = memberScopes?.[scope.memberId];
        if (world.GH_TOKEN !== undefined || scope.organizationId !== organizationId ||
            scope.integrationName !== integrationName || configuration.organizationLogin !== scope.target.login ||
            configuration.billingEmail !== undefined || configuration.displayName !== undefined ||
            !allocation || Object.keys(memberScopes).length !== 1 ||
            !admitsObservation(allocation as z.infer<typeof memberScopeSchema>, world)) {
          throw new Error("github-observation-provision-refused");
        }
        const organization = await observeOrganization(world);
        state.organizationLogin = organization.login;
        state.externalOrganizationId = organization.id;
        delete state.organizationSettingsId;
        return {
          externalOrganizationLogin: pulumi.output(organization.login),
          externalOrganizationId: pulumi.output(organization.id),
          externalPrincipalLogin: pulumi.output(null),
          externalMembershipId: pulumi.output(null),
          observation: pulumi.output({ organization }),
          convergenceStanding: pulumi.output("converged" as const),
        };
      }
      if (configuration.billingEmail === undefined || configuration.displayName === undefined ||
          Object.values(memberScopes ?? {}).some(allocation => {
            const member = allocation as z.infer<typeof memberScopeSchema>;
            return member.mode !== undefined || member.repositories?.some(repo => repo.mode !== undefined);
          })) throw new Error("github-observation-context-required");
      const billingEmail = requiredGitHubInput(configuration.billingEmail, "github-settings-configuration-incomplete");
      const displayName = requiredGitHubInput(configuration.displayName, "github-settings-configuration-incomplete");
      const owner = pulumi.output(configuration.organizationLogin);
      const githubWorld = githubProvider($`provider`, owner, provider);
      const settings = new github.OrganizationSettings(
        $`organization-settings`,
        {
          billingEmail,
          name: displayName,
        },
        { provider: githubWorld },
      );
      state.organizationLogin = owner;
      state.organizationSettingsId = settings.id;
      return {
        externalOrganizationLogin: owner,
        externalOrganizationId: settings.id,
        externalPrincipalLogin: pulumi.output(null),
        externalMembershipId: pulumi.output(null),
      };
    },
    provisionMember: async ({ $, memberScope: allocation, state, provider, organizationId, integrationName, memberId }) => {
      const admitted = allocation as unknown as z.infer<typeof memberScopeSchema>;
      const world = provider as GitHubWorld | GitHubObservationWorld;
      if (isObservationWorld(world)) {
        const { scope } = world.observation;
        const targetLogin = state.organizationLogin;
        const targetId = state.externalOrganizationId;
        if (world.GH_TOKEN !== undefined || scope.organizationId !== organizationId ||
            scope.integrationName !== integrationName || scope.memberId !== memberId ||
            state.organizationSettingsId !== undefined || typeof targetId !== "string" || targetId !== scope.target.id ||
            typeof targetLogin !== "string" || targetLogin.toLowerCase() !== scope.target.login.toLowerCase() ||
            !admitsObservation(admitted, world)) throw new Error("github-observation-allocation-refused");
        const member = await observeMember(world);
        const satisfied = member.membership.satisfied && member.repositories.every(repo => repo.satisfied);
        return {
          externalOrganizationLogin: pulumi.output(targetLogin),
          externalOrganizationId: pulumi.output(targetId),
          externalPrincipalLogin: pulumi.output(member.subject?.login ?? null),
          externalMembershipId: pulumi.output(null),
          observation: pulumi.output({ organization: { id: targetId, login: targetLogin, settings: "observed-only" as const }, ...member }),
          convergenceStanding: pulumi.output(satisfied ? "converged" as const : "pending" as const),
          convergenceReason: pulumi.output(satisfied ? "github-observation-floors-satisfied" : "github-observation-floors-unsatisfied"),
        };
      }
      if (admitted.mode !== undefined || admitted.repositories?.some(repo => repo.mode !== undefined) ||
          state.organizationSettingsId === undefined) throw new Error("github-observation-context-required");
      const settingsId = requiredGitHubInput(state.organizationSettingsId, "github-settings-identity-unavailable");
      const githubWorld = githubProvider($`provider`, state.organizationLogin, provider);
      const membership = new github.Membership(
        $`member`,
        { username: admitted.username, role: admitted.role },
        { provider: githubWorld },
      );
      const grants = (admitted.repositories ?? []).map(repository => {
        const resource = new github.RepositoryCollaborator(
          $`repository-${repository.name}`,
          {
            repository: repository.name,
            username: admitted.username,
            permission: repository.permission,
          },
          {
            provider: githubWorld,
            dependsOn: membership,
          },
        );
        return {
          repository: repository.name,
          requestedPermission: repository.permission,
          grantResourceId: resource.id,
        };
      });
      const evidence = pulumi.all([state.organizationLogin, membership.id, grants])
        .apply(async ([owner, , resolvedGrants]) => pulumi.runtime.isDryRun()
          ? previewEvidence(admitted.role, resolvedGrants)
          : readMemberEvidence(provider, owner, admitted.username, admitted.role, resolvedGrants));
      return {
        externalOrganizationLogin: pulumi.output(state.organizationLogin),
        externalOrganizationId: pulumi.output(settingsId),
        externalPrincipalLogin: pulumi.output(admitted.username),
        externalMembershipId: membership.id,
        organizationMembership: evidence.apply(value => value.organizationMembership),
        repositoryStandings: evidence.apply(value => value.repositoryStandings),
        convergenceStanding: evidence.apply(value => value.convergenceStanding),
        convergenceReason: evidence.apply(value => value.convergenceReason),
      };
    },
  },
  [
    "organization-membership-invitations",
    "organization-settings",
    "repository-collaborator-administration",
  ] as const,
);

export default integration;
