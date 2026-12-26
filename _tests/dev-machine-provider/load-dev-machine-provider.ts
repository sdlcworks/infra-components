import { resolveOutput } from "../pulumi-cloud-mocks";

export { resolveOutput };

let entityModule: Promise<
  typeof import("../../organization-integrations/dev-machine-provider/index")
> | undefined;

export function loadEntity() {
  entityModule ??= import("../../organization-integrations/dev-machine-provider/index");
  return entityModule;
}
