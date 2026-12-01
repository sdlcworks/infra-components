import { OrganizationIntegration } from "@sdlcworks/machine-components";
import { z } from "zod";
import aws from "../../providers/aws/index.ts";
import { memberAllocationSchema, offeringConfigurationSchema } from "./schemas.ts";

export default new OrganizationIntegration({
  metadata: { category: "dev-machine" },
  configurationSchema: offeringConfigurationSchema,
  memberAllocationSchema,
  outputSchema: z.strictObject({}),
}).implement(aws, {
  provision: async () => ({}),
  allocateMember: async () => ({}),
  world: "enactor-resident",
}, ["infrastructure"]);
