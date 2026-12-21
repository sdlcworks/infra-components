import { defineProvider } from "@sdlcworks/components";
import type { ProviderCapabilityMap } from "@sdlcworks/providers";
import { z } from "zod";

const schema = z.object({}).passthrough();
export type MachineLocalWorld = z.infer<typeof schema>;

const capabilities = {} satisfies ProviderCapabilityMap<MachineLocalWorld>;

export default defineProvider<"machine-local", typeof schema, MachineLocalWorld, typeof capabilities>({
  label: "machine-local",
  credentialRequirement: { schema, elements: {} },
  initialize: async (material) => {
    const parsed = schema.safeParse(material);
    if (!parsed.success) {
      return { outcome: "refused", reason: "credential-material-nonconforming" };
    }
    return { outcome: "initialized", world: parsed.data };
  },
  capabilities,
});
