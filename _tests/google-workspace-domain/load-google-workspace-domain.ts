import {
  captured,
  namingTag,
  resetCaptured,
  resolveOutput,
} from "../pulumi-cloud-mocks";

export { captured, namingTag, resetCaptured, resolveOutput };

let providerModule: Promise<typeof import("../../providers/google-workspace/index")> | undefined;
let integrationModule: Promise<
  typeof import("../../organization-integrations/google-workspace-domain/index")
> | undefined;

export function loadGoogleWorkspaceProvider() {
  providerModule ??= import("../../providers/google-workspace/index");
  return providerModule;
}

export function loadGoogleWorkspaceDomain() {
  integrationModule ??= import(
    "../../organization-integrations/google-workspace-domain/index"
  );
  return integrationModule;
}
