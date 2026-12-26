import { defineProvider } from "@sdlcworks/components";
import type { ProviderCapabilityMap } from "@sdlcworks/providers";
import { z } from "zod";

const ANTHROPIC_MODELS_URL = "https://api.anthropic.com/v1/models?limit=1";
const ANTHROPIC_API_VERSION = "2023-06-01";

const schema = z.object({ ANTHROPIC_API_KEY: z.string().min(1) }).passthrough();
export type AnthropicWorld = z.infer<typeof schema>;

async function validateKey(world: AnthropicWorld) {
  let response: Response;
  try {
    response = await fetch(ANTHROPIC_MODELS_URL, {
      headers: {
        "x-api-key": world.ANTHROPIC_API_KEY,
        "anthropic-version": ANTHROPIC_API_VERSION,
      },
    });
  } catch (error) {
    return { outcome: "unable-to-answer" as const, detail: String(error) };
  }
  return response.ok
    ? { outcome: "satisfied" as const }
    : { outcome: "refused" as const, reason: `anthropic-key-verify-${response.status}` };
}

const capabilities = {
  reasoning: {
    description: "Invokes Anthropic reasoning models.",
    validate: ({ world }: { world: AnthropicWorld }) => validateKey(world),
  },
} satisfies ProviderCapabilityMap<AnthropicWorld>;

export default defineProvider<"anthropic", typeof schema, AnthropicWorld, typeof capabilities>({
  label: "anthropic",
  credentialRequirement: {
    schema,
    elements: {
      ANTHROPIC_API_KEY: { description: "Anthropic API key.", required: true, confidential: true },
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
