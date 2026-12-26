import {
  captured,
  namingTag,
  resetCaptured,
  resolveOutput,
} from "../pulumi-cloud-mocks";

export { captured, namingTag, resetCaptured, resolveOutput };

let providerModule: Promise<typeof import("../../providers/gitlab/index")> | undefined;
let integrationModule: Promise<
  typeof import("../../organization-integrations/gitlab-group/index")
> | undefined;

export function loadGitlabProvider() {
  providerModule ??= import("../../providers/gitlab/index");
  return providerModule;
}

export function loadGitlabGroup() {
  integrationModule ??= import(
    "../../organization-integrations/gitlab-group/index"
  );
  return integrationModule;
}
