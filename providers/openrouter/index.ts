import { defineProvider } from "@sdlcworks/components";
import type { ProviderCapabilityMap } from "@sdlcworks/providers";
import { z } from "zod";

const OPENROUTER_KEY_URL = "https://openrouter.ai/api/v1/key";

const schema = z.object({ OPENROUTER_API_KEY: z.string().min(1) }).passthrough();
export type OpenrouterWorld = z.infer<typeof schema>;

async function validateKey(world: OpenrouterWorld) {
  let response: Response;
  try {
    response = await fetch(OPENROUTER_KEY_URL, {
      headers: { authorization: `Bearer ${world.OPENROUTER_API_KEY}` },
    });
  } catch (error) {
    return { outcome: "unable-to-answer" as const, detail: String(error) };
  }
  return response.ok
    ? { outcome: "satisfied" as const }
    : { outcome: "refused" as const, reason: `openrouter-key-verify-${response.status}` };
}

const capabilities = {
  reasoning: {
    description: "Invokes reasoning models routed through OpenRouter.",
    validate: ({ world }: { world: OpenrouterWorld }) => validateKey(world),
  },
} satisfies ProviderCapabilityMap<OpenrouterWorld>;

export default defineProvider<"openrouter", typeof schema, OpenrouterWorld, typeof capabilities>({
  label: "openrouter",
  credentialRequirement: {
    schema,
    elements: {
      OPENROUTER_API_KEY: { description: "OpenRouter API key.", required: true, confidential: true },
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
