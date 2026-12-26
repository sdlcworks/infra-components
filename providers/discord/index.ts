import { defineProvider } from "@sdlcworks/components";
import type { ProviderCapabilityMap } from "@sdlcworks/providers";
import { z } from "zod";

export const DISCORD_API_BASE_URL = "https://discord.com/api/v10/";
const USER_AGENT = "sdlcworks";
const CREDENTIAL_NONCONFORMING = "credential-material-nonconforming";
const AUTHENTICATION_UNAVAILABLE = "discord-authentication-unavailable";
const AUTHENTICATION_INVALID_RESPONSE = "discord-authentication-invalid-response";
const SNOWFLAKE_PATTERN = /^\d+$/;

const schema = z.object({
  DISCORD_BOT_TOKEN: z.string().min(1),
}).passthrough();

type DiscordMaterial = z.infer<typeof schema>;
export type DiscordWorld = DiscordMaterial & { authenticatedUserId: string };

async function probeAuthenticatedUser(material: DiscordMaterial): Promise<Response> {
  return fetch(new URL("users/@me", DISCORD_API_BASE_URL), {
    headers: {
      authorization: `Bot ${material.DISCORD_BOT_TOKEN}`,
      "user-agent": USER_AGENT,
    },
  });
}

async function observeAuthenticatedUser(material: DiscordMaterial): Promise<
  | { outcome: "observed"; authenticatedUserId: string }
  | { outcome: "refused"; reason: string }
  | { outcome: "unable" }
> {
  let response: Response;
  try {
    response = await probeAuthenticatedUser(material);
  } catch {
    return { outcome: "unable" };
  }
  if (!response.ok) {
    return {
      outcome: "refused",
      reason: `discord-bot-token-rejected-${response.status}`,
    };
  }
  try {
    const value: unknown = await response.json();
    if (
      typeof value !== "object" || value === null ||
      !("id" in value) || typeof value.id !== "string" ||
      !SNOWFLAKE_PATTERN.test(value.id)
    ) {
      return { outcome: "refused", reason: AUTHENTICATION_INVALID_RESPONSE };
    }
    return { outcome: "observed", authenticatedUserId: value.id };
  } catch {
    return { outcome: "refused", reason: AUTHENTICATION_INVALID_RESPONSE };
  }
}

async function validateBotAuthentication(world: DiscordWorld) {
  const observation = await observeAuthenticatedUser(world);
  if (observation.outcome === "observed") return { outcome: "satisfied" as const };
  if (observation.outcome === "unable") {
    return { outcome: "unable-to-answer" as const, detail: AUTHENTICATION_UNAVAILABLE };
  }
  return { outcome: "refused" as const, reason: observation.reason };
}

const capabilities = {
  "guild-role-stewardship": {
    description: "Declare, order, shape, and retire organization-owned guild roles beneath the acting presence.",
    validate: ({ world }: { world: DiscordWorld }) => validateBotAuthentication(world),
  },
  "guild-membership-stewardship": {
    description: "Observe guild presence, assert a present member's complete managed-role subset, and remove that member; never seat a principal.",
    validate: ({ world }: { world: DiscordWorld }) => validateBotAuthentication(world),
  },
} satisfies ProviderCapabilityMap<DiscordWorld>;

export default defineProvider<"discord", typeof schema, DiscordWorld, typeof capabilities>({
  label: "discord",
  credentialRequirement: {
    schema,
    elements: {
      DISCORD_BOT_TOKEN: {
        description: "Discord bot token for an acting presence already admitted to the guild.",
        required: true,
        confidential: true,
      },
    },
  },
  initialize: async (material) => {
    const parsed = schema.safeParse(material);
    if (!parsed.success) return { outcome: "refused", reason: CREDENTIAL_NONCONFORMING };
    const observation = await observeAuthenticatedUser(parsed.data);
    if (observation.outcome === "unable") {
      return { outcome: "refused", reason: AUTHENTICATION_UNAVAILABLE };
    }
    if (observation.outcome === "refused") return observation;
    return {
      outcome: "initialized",
      world: { ...parsed.data, authenticatedUserId: observation.authenticatedUserId },
    };
  },
  capabilities,
});
