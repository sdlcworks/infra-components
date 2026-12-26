import {
  captured,
  namingTag,
  resetCaptured,
  resolveOutput,
} from "../pulumi-cloud-mocks";

export { captured, namingTag, resetCaptured, resolveOutput };

let providerModule: Promise<typeof import("../../providers/slack/index")> | undefined;
let integrationModule: Promise<
  typeof import("../../organization-integrations/slack-workspace/index")
> | undefined;

export function loadSlackProvider() {
  providerModule ??= import("../../providers/slack/index");
  return providerModule;
}

export function loadSlackWorkspace() {
  integrationModule ??= import(
    "../../organization-integrations/slack-workspace/index"
  );
  return integrationModule;
}
