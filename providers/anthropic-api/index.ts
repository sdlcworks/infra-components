import { defineProvider } from "@sdlcworks/components";
import type { ProviderCapabilityMap } from "@sdlcworks/providers";
import { z } from "zod";

const schema = z.object({
  ANTHROPIC_API_KEY: z.string().min(1),
}).passthrough();

export type AnthropicApiWorld = z.infer<typeof schema>;

async function validate(world: AnthropicApiWorld) {
  const response = await fetch("https://api.anthropic.com/v1/models", {
    headers: { "x-api-key": world.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01" },
  });
  if (response.ok) return { outcome: "satisfied" as const };
  if (response.status === 401 || response.status === 403) {
    return { outcome: "refused" as const, reason: "credential-unaccepted" };
  }
  return { outcome: "unable-to-answer" as const, detail: "anthropic-answered-" + response.status };
}

const capabilities = {
  "provided-cognition": {
    description: "Funds the SDLC-provided Claude harness entries on provided development machines.",
    validate: ({ world }: { world: AnthropicApiWorld }) => validate(world),
  },
} satisfies ProviderCapabilityMap<AnthropicApiWorld>;

const apiKeyElement = {
  description: "Anthropic API key consumed by the provided Claude harness.",
  required: true,
  confidential: true,
  adeInstanceKey: true,
};

export default defineProvider<"anthropic_api", typeof schema, AnthropicApiWorld, typeof capabilities>({
  label: "anthropic_api",
  credentialRequirement: {
    schema,
    elements: {
      ANTHROPIC_API_KEY: apiKeyElement,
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
