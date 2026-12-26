import {
  captured,
  namingTag,
  resetCaptured,
  resolveOutput,
} from "../pulumi-cloud-mocks";

export { captured, namingTag, resetCaptured, resolveOutput };

let providerModule: Promise<typeof import("../../providers/starter/index")> | undefined;
let entityModule: Promise<
  typeof import("../../organization-integrations/starter-agent-runtime/index")
> | undefined;

export function loadStarterProvider() {
  providerModule ??= import("../../providers/starter/index");
  return providerModule;
}

export function loadStarterEntity() {
  entityModule ??= import("../../organization-integrations/starter-agent-runtime/index");
  return entityModule;
}
