import { defineProvider } from "@sdlcworks/machine-components";
import type { ProviderCapabilityMap } from "@sdlcworks/providers";
import { z } from "zod";

const schema = z.object({
  OPENROUTER_API_KEY: z.string().min(1),
}).passthrough();

export type OpenRouterWorld = z.infer<typeof schema>;

async function validate(world: OpenRouterWorld) {
  const response = await fetch("https://openrouter.ai/api/v1/key", {
    headers: { authorization: "Bearer " + world.OPENROUTER_API_KEY },
  });
  if (response.ok) return { outcome: "satisfied" as const };
  if (response.status === 401 || response.status === 403) {
    return { outcome: "refused" as const, reason: "credential-unaccepted" };
  }
  return { outcome: "unable-to-answer" as const, detail: "openrouter-answered-" + response.status };
}

const capabilities = {
  "provided-cognition": {
    description: "Funds the SDLC-provided model group served through the OpenCode harness on provided development machines.",
    validate: ({ world }: { world: OpenRouterWorld }) => validate(world),
  },
} satisfies ProviderCapabilityMap<OpenRouterWorld>;

const apiKeyElement = {
  description: "OpenRouter API key consumed by the provided model group.",
  required: true,
  confidential: true,
  adeInstanceKey: true,
};

export default defineProvider<"openrouter", typeof schema, OpenRouterWorld, typeof capabilities>({
  label: "openrouter",
  credentialRequirement: {
    schema,
    elements: {
      OPENROUTER_API_KEY: apiKeyElement,
    },
  },
  initialize: async (material) => {
    const parsed = schema.safeParse(material);
    if (!parsed.success) {
      return { outcome: "refused", reason: "credential-material-nonconforming" };
    }
    return { outcome: "initialized", world: parsed.data };
  },
  capabilities,
});
