import {
  captured,
  namingTag,
  resetCaptured,
  resolveOutput,
} from "../pulumi-cloud-mocks";

export { captured, namingTag, resetCaptured, resolveOutput };

let providerModule: Promise<typeof import("../../providers/tailscale/index")> | undefined;
let integrationModule: Promise<
  typeof import("../../organization-integrations/tailscale-tailnet/index")
> | undefined;

export function loadTailscaleProvider() {
  providerModule ??= import("../../providers/tailscale/index");
  return providerModule;
}

export function loadTailscaleTailnet() {
  integrationModule ??= import(
    "../../organization-integrations/tailscale-tailnet/index"
  );
  return integrationModule;
}
