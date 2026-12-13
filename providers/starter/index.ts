import { defineProvider } from "@sdlcworks/components";
import type { ProviderCapabilityMap } from "@sdlcworks/providers";
import { z } from "zod";

const schema = z.object({}).passthrough();
export type StarterWorld = z.infer<typeof schema>;

const capabilities = {
  reasoning: {
    description: "Reasons by echo on the starter wire, without an external cognition provider.",
    validate: async () => ({ outcome: "satisfied" as const }),
  },
} satisfies ProviderCapabilityMap<StarterWorld>;

export default defineProvider<"starter", typeof schema, StarterWorld, typeof capabilities>({
  label: "starter",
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
