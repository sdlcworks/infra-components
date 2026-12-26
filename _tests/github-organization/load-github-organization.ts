import {
  captured,
  namingTag,
  resetCaptured,
  resolveOutput,
} from "../pulumi-cloud-mocks";

export { captured, namingTag, resetCaptured, resolveOutput };

let providerModule: Promise<typeof import("../../providers/github/index")> | undefined;
let integrationModule: Promise<
  typeof import("../../organization-integrations/github-organization/index")
> | undefined;

export function loadGithubProvider() {
  providerModule ??= import("../../providers/github/index");
  return providerModule;
}

export function loadGithubOrganization() {
  integrationModule ??= import(
    "../../organization-integrations/github-organization/index"
  );
  return integrationModule;
}
