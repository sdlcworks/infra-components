import { PortRefusal } from "../ports.ts";
import { PlatformTaskCustody } from "./platform-custody.ts";
import { PlatformHttp } from "./platform-http.ts";
import { platformOffering } from "./platform-offering.ts";
import { platformComposition, platformEntitlement, type OfferingScope } from "./platform-readback.ts";
import type { PlatformPorts } from "./unwired.ts";

export type MachineScope = Omit<OfferingScope, "witnessHorizonSeconds">;
type OperatorConfig = Pick<OfferingScope, "witnessHorizonSeconds"> & {
  url: string; apiSecret: string; compositionPackage: string;
};

function required(env: NodeJS.ProcessEnv, key: string): string {
  const value = env[key];
  if (!value?.trim()) throw new PortRefusal("platform-config-absent:" + key);
  return value;
}

export function operatorConfig(env: NodeJS.ProcessEnv): OperatorConfig {
  const witnessHorizonSeconds = Number(required(env, "CUSTODIAN_WITNESS_HORIZON_SECONDS"));
  if (!Number.isSafeInteger(witnessHorizonSeconds) || witnessHorizonSeconds <= 0) {
    throw new PortRefusal("witness-horizon-invalid");
  }
  return {
    url: required(env, "CUSTODIAN_PLATFORM_URL"),
    apiSecret: required(env, "CUSTODIAN_PLATFORM_API_SECRET"),
    compositionPackage: required(env, "CUSTODIAN_COMPOSITION_PACKAGE"),
    witnessHorizonSeconds,
  };
}

export function legacyScope(env: NodeJS.ProcessEnv): MachineScope {
  return {
    organizationId: required(env, "CUSTODIAN_ORGANIZATION_ID"),
    componentName: required(env, "CUSTODIAN_OFFERING_COMPONENT"),
    projectName: required(env, "CUSTODIAN_ANCHOR_PROJECT"),
    projectId: required(env, "CUSTODIAN_ANCHOR_PROJECT_ID"),
  };
}

export function platformConfig(env: NodeJS.ProcessEnv) {
  return { ...operatorConfig(env), ...legacyScope(env) };
}

export function createPlatformPorts(config: OperatorConfig & MachineScope): PlatformPorts {
  const http = new PlatformHttp(config.url, config.apiSecret);
  const { reader, withdrawalEvidence } = platformEntitlement(http, config);
  return {
    entitlement: reader,
    composition: platformComposition(http, config.compositionPackage),
    tasks: new PlatformTaskCustody(http, config.organizationId, withdrawalEvidence),
    ...platformOffering(http, config),
  };
}
