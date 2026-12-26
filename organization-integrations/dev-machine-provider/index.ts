import * as pulumi from "@pulumi/pulumi";
import { OrganizationIntegration } from "@sdlcworks/components";
import { z } from "zod";
import starterDeclaration from "../../providers/starter/index.ts";
import {
  DEV_MACHINE_PROVIDER,
  judgeOffering,
  memberElectionSchema,
  offeringSchema,
  provisionTestimonySchema,
  type Offering,
  type OfferingJudgment,
} from "./offering.ts";

const testify = (judgment: OfferingJudgment) => ({
  convergenceStanding: pulumi.output(judgment.convergenceStanding),
  convergenceReason: pulumi.output(judgment.convergenceReason),
});

const integration = new OrganizationIntegration({
  metadata: {
    category: DEV_MACHINE_PROVIDER,
    external_container: "none",
    member_allocation: "none",
  },
  configurationSchema: z.object({}).strict(),
  memberScopeSchema: memberElectionSchema,
  organizationScopeSchema: offeringSchema,
  branchScopeSchema: offeringSchema,
  outputSchema: provisionTestimonySchema,
});

integration.implement(
  starterDeclaration,
  {
    provision: async (ctx) => testify(judgeOffering(ctx.organization as Offering | undefined)),
    provisionMember: async () => testify(judgeOffering(undefined)),
    provisionBranch: async (ctx) => testify(judgeOffering(ctx.branch as Offering)),
  },
  [] as const,
);

export default integration;
