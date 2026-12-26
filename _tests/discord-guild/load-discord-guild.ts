import {
  captured,
  namingTag,
  resetCaptured,
  resolveOutput,
} from "../pulumi-cloud-mocks";

export { captured, namingTag, resetCaptured, resolveOutput };

let providerModule: Promise<typeof import("../../providers/discord/index")> | undefined;
let integrationModule: Promise<
  typeof import("../../organization-integrations/discord-guild/index")
> | undefined;

export function loadDiscordProvider() {
  providerModule ??= import("../../providers/discord/index");
  return providerModule;
}

export function loadDiscordGuild() {
  integrationModule ??= import(
    "../../organization-integrations/discord-guild/index"
  );
  return integrationModule;
}
