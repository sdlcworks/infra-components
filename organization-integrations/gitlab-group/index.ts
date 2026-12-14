import * as gitlab from "@pulumi/gitlab";
import * as pulumi from "@pulumi/pulumi";
import { OrganizationIntegration } from "@sdlcworks/components";
import { z } from "zod";
import declaration, {
  GITLAB_DEFAULT_BASE_URL,
  type GitLabWorld,
} from "../../providers/gitlab/index.ts";

import {
  accessLevelSchema,
  gitlabId,
  membershipObservationSchema,
  readMembership,
  resolveProjectsInGroup,
  resolveTopLevelGroup,
  validGroupPath,
  validProjectPath,
  type MembershipObservation,
} from "../../providers/gitlab/group-access.ts";

const ACCESS_LEVEL_RANK = new Map(
  accessLevelSchema.options.map((level, rank) => [level, rank] as const),
);

const projectAllocationSchema = z.object({
  path: z.string().refine(validProjectPath),
  accessLevel: accessLevelSchema,
});

const memberScopeSchema = z.object({
  userId: gitlabId,
  groupAccessLevel: accessLevelSchema,
  projects: z.array(projectAllocationSchema).default([]),
}).superRefine((allocation, context) => {
  const seenPaths = new Set<string>();
  allocation.projects.forEach((project, index) => {
    if (seenPaths.has(project.path)) {
      context.addIssue({
        code: "custom",
        message: "project path must be unique",
        path: ["projects", index, "path"],
      });
    }
    seenPaths.add(project.path);
    if (ACCESS_LEVEL_RANK.get(project.accessLevel)! <=
      ACCESS_LEVEL_RANK.get(allocation.groupAccessLevel)!) {
      context.addIssue({
        code: "custom",
        message: "project access level must raise group access level",
        path: ["projects", index, "accessLevel"],
      });
    }
  });
});

const membershipEvidenceSchema = z.strictObject({
  direct: membershipObservationSchema,
  effective: membershipObservationSchema,
});

const convergenceReasonSchema = z.enum([
  "gitlab-standing-unavailable", "gitlab-membership-pending",
  "gitlab-standing-differs", "gitlab-standing-matches",
]);

function summarize(rows: readonly {
  evidence: z.infer<typeof membershipEvidenceSchema>;
  desired: z.infer<typeof accessLevelSchema>;
}[]): z.infer<typeof convergenceReasonSchema> {
  const observations = rows.flatMap(({ evidence }) => [evidence.direct, evidence.effective]);
  if (observations.some(value => value.kind === "unavailable")) return "gitlab-standing-unavailable";
  if (observations.some(value => value.kind === "pending")) return "gitlab-membership-pending";
  if (rows.some(({ evidence: { direct, effective }, desired }) =>
    direct.kind !== "held" || direct.accessLevel !== desired || direct.customRoleId !== undefined ||
    effective.kind !== "held" || effective.accessLevel !== desired
  )) return "gitlab-standing-differs";
  return "gitlab-standing-matches";
}

const integration = new OrganizationIntegration({
  metadata: {
    category: "code-host",
    external_container: "group",
    member_allocation: "direct-attach-membership-with-project-elevations",
  },
  configurationSchema: z.object({
    groupPath: z.string().refine(validGroupPath),
  }),
  memberScopeSchema,
  outputSchema: z.strictObject({
    externalGroupId: gitlabId,
    externalGroupPath: z.string().min(1),
    externalPrincipalId: gitlabId.nullable(),
    externalGroupMembershipId: z.string().nullable(),
    groupAccessLevel: accessLevelSchema.nullable(),
    groupMembership: membershipEvidenceSchema.nullable(),
    convergenceStanding: z.enum(["pending", "converged"]),
    convergenceReason: convergenceReasonSchema,
    projectElevations: z.array(z.strictObject({
      ...membershipEvidenceSchema.shape,
      externalProjectId: gitlabId,
      projectPath: z.string().min(1),
      externalProjectMembershipId: z.string().nullable(),
      accessLevel: accessLevelSchema.nullable(),
    })),
  }),
});

function gitlabProvider(name: string, world: GitLabWorld) {
  return new gitlab.Provider(name, {
    token: pulumi.secret(world.GITLAB_TOKEN),
    baseUrl: world.GITLAB_BASE_URL ?? GITLAB_DEFAULT_BASE_URL,
  });
}

integration.implement(
  declaration,
  {
    stateSchema: z.object({
      groupId: gitlabId,
      groupPath: z.string().min(1),
    }),
    provision: async ({ $, configuration, state, provider, memberScopes }) => {
      const { groupPath } = configuration;
      if (typeof groupPath !== "string") throw new Error("gitlab-stewarded-group-mismatch");
      const deadline = AbortSignal.timeout(20000);
      const group = await resolveTopLevelGroup(provider, groupPath, deadline);
      if ((state.groupId !== undefined && state.groupId !== group.id) ||
        (state.groupPath !== undefined && state.groupPath !== group.path)) {
        throw new Error("gitlab-stewarded-group-mismatch");
      }
      const allocations = Object.values(memberScopes).map(
        allocation => memberScopeSchema.parse(allocation),
      );
      const paths = Array.from(new Set(
        allocations.flatMap(allocation => allocation.projects.map(project => project.path)),
      ));
      await resolveProjectsInGroup(provider, group, paths, deadline);

      gitlabProvider($`provider`, provider);
      state.groupId = group.id;
      state.groupPath = group.path;
      return {
        externalGroupId: pulumi.output(group.id),
        externalGroupPath: pulumi.output(group.path),
        externalPrincipalId: pulumi.output(null),
        externalGroupMembershipId: pulumi.output(null),
        groupAccessLevel: pulumi.output(null),
        groupMembership: pulumi.output(null),
        projectElevations: pulumi.output([]),
        convergenceStanding: pulumi.output("converged" as const),
        convergenceReason: pulumi.output("gitlab-standing-matches" as const),
      };
    },
    provisionMember: async ({ $, memberScope: allocation, state, provider }) => {
      const parsed = memberScopeSchema.parse(allocation);
      const deadline = AbortSignal.timeout(20000);
      if (typeof state.groupPath !== "string") throw new Error("gitlab-stewarded-group-mismatch");
      const group = await resolveTopLevelGroup(provider, state.groupPath, deadline);
      if (group.id !== state.groupId) throw new Error("gitlab-stewarded-group-mismatch");
      const projects = await resolveProjectsInGroup(
        provider, group, parsed.projects.map(project => project.path), deadline,
      );
      const resolved = projects.map((project, index) => ({
        ...project,
        accessLevel: parsed.projects[index]!.accessLevel,
      })).sort((left, right) => left.id - right.id);

      const gitlabWorld = gitlabProvider($`provider`, provider);
      const membership = new gitlab.GroupMembership($`member`, {
        groupId: group.id,
        userId: parsed.userId,
        accessLevel: parsed.groupAccessLevel,
      }, { provider: gitlabWorld });
      const projectMemberships = resolved.map(project =>
        new gitlab.ProjectMembership($`project-id-${project.id}`, {
          project: String(project.id),
          userId: parsed.userId,
          accessLevel: project.accessLevel,
        }, { provider: gitlabWorld, dependsOn: [membership] }),
      );

      const observation = pulumi.all([membership.id, ...projectMemberships.map(resource => resource.id)])
        .apply(async ([membershipId, ...projectMembershipIds]) => {
          const batch = AbortSignal.timeout(20000);
          const preview: MembershipObservation = { kind: "unavailable", reason: "gitlab-membership-preview" };
          const observe = async (kind: "groups" | "projects", id: number) => {
            if (pulumi.runtime.isDryRun()) return { direct: preview, effective: preview };
            const target = { kind, id };
            const [direct, effective] = await Promise.all([
              readMembership(provider, target, parsed.userId, "direct", batch),
              readMembership(provider, target, parsed.userId, "effective", batch),
            ]);
            return { direct, effective };
          };
          const groupMembership = await observe("groups", group.id);
          const projectElevations = await Promise.all(resolved.map(async (project, index) => {
            const evidence = await observe("projects", project.id);
            const held = evidence.direct.kind === "held";
            return {
              ...evidence,
              projectPath: project.path,
              externalProjectId: project.id,
              externalProjectMembershipId: held ? projectMembershipIds[index]! : null,
              accessLevel: evidence.direct.kind === "held" ? evidence.direct.accessLevel : null,
            };
          }));
          const convergenceReason = summarize([
            { evidence: groupMembership, desired: parsed.groupAccessLevel },
            ...projectElevations.map((evidence, index) => ({
              evidence, desired: resolved[index]!.accessLevel,
            })),
          ]);
          return {
            externalGroupMembershipId: groupMembership.direct.kind === "held" ? membershipId! : null,
            groupAccessLevel: groupMembership.direct.kind === "held" ? groupMembership.direct.accessLevel : null,
            groupMembership,
            projectElevations,
            convergenceStanding: convergenceReason === "gitlab-standing-matches" ? "converged" as const : "pending" as const,
            convergenceReason,
          };
        });
      return {
        externalGroupId: pulumi.output(group.id),
        externalGroupPath: pulumi.output(group.path),
        externalPrincipalId: pulumi.output(parsed.userId),
        externalGroupMembershipId: observation.apply(value => value.externalGroupMembershipId),
        groupAccessLevel: observation.apply(value => value.groupAccessLevel),
        groupMembership: observation.apply(value => value.groupMembership),
        projectElevations: observation.apply(value => value.projectElevations),
        convergenceStanding: observation.apply(value => value.convergenceStanding),
        convergenceReason: observation.apply(value => value.convergenceReason),
      };
    },
  },
  [
    "group-membership-administration",
    "project-access-administration",
  ] as const,
);

export default integration;
