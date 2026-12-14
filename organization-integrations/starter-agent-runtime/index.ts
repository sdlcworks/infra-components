import * as pulumi from "@pulumi/pulumi";
import { OrganizationIntegration } from "@sdlcworks/components";
import { z } from "zod";
import starterDeclaration from "../../providers/starter/index.ts";
import { capacityCeilingSchema, starterBindConfigurationSchema } from "./catalogue.ts";

export const CONVERGED = {
  convergenceStanding: "converged" as const,
  convergenceReason: "declared-presence-realizes-no-world-resources",
};

const convergedOutputs = () => ({
  convergenceStanding: pulumi.output(CONVERGED.convergenceStanding),
  convergenceReason: pulumi.output(CONVERGED.convergenceReason),
});

const integration = new OrganizationIntegration({
  metadata: {
    category: "agent-runtime",
    runtime_module: "starter",
    external_container: "none",
    member_allocation: "none",
  },
  configurationSchema: z.object({}).strict(),
  memberScopeSchema: capacityCeilingSchema,
  organizationScopeSchema: capacityCeilingSchema,
  branchScopeSchema: capacityCeilingSchema,
  allocationUnit: "agent",
  outputSchema: z.object({
    convergenceStanding: z.literal("converged"),
    convergenceReason: z.string(),
  }),
  bindConfigurationSchema: starterBindConfigurationSchema,
});

integration.implement(
  starterDeclaration,
  {
    provision: async () => convergedOutputs(),
    provisionMember: async () => convergedOutputs(),
    provisionBranch: async () => convergedOutputs(),
  },
  [] as const,
  { cognition: { grain: "bind", capabilities: ["reasoning"], labels: ["anthropic", "openrouter", "starter"] } },
);

export default integration;
