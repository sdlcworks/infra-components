import { OrganizationIntegration } from "@sdlcworks/components";
import { z } from "zod";
import { memberAllocationSchema, offeringConfigurationSchema } from "./schemas.ts";

export default new OrganizationIntegration({
  metadata: { category: "dev-machine" },
  configurationSchema: offeringConfigurationSchema,
  memberAllocationSchema,
  outputSchema: z.strictObject({}),
});
