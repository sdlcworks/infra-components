import { setTimeout } from "node:timers/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { BrokerHttpRegistrar } from "./adapters/broker-http.ts";
import { FileStateStore } from "./adapters/file-state.ts";
import { createPlatformPorts, legacyScope, operatorConfig, platformConfig } from "./adapters/platform.ts";
import { PlatformHttp } from "./adapters/platform-http.ts";
import { OfferingCustodians, OfferingRoster, discoverOfferings, offeringDirectory } from "./discovery.ts";
import { assertPortsWired, unwiredPlatformPorts, type PlatformPorts } from "./adapters/unwired.ts";
import { S3LaneClient } from "./channel/s3-lane-client.ts";
import { OFFERING_STALL_SECONDS, STATE_DIR_ENV, TICK_SECONDS } from "./constants.ts";
import { converge, readWorld } from "./converge.ts";
import type { World } from "./model.ts";
import { PortRefusal, PortUnwired, type Ports } from "./ports.ts";

type RunOptions = Pick<World, "upgradeEnabled" | "brokerAddress" | "brokerMachineDomain"> & {
  signal?: AbortSignal;
  report?: (event: string) => void;
};

export async function runCustodian(ports: Ports, {
  signal, report = console.error, ...options
}: RunOptions = {}): Promise<void> {
  assertPortsWired(ports);
  while (!signal?.aborted) {
    try {
      await converge(ports, await readWorld(ports, options), report);
    } catch (error) {
      if (error instanceof PortUnwired || error instanceof PortRefusal) throw error;
      report("custodian-tick-retry");
    }
    try {
      await setTimeout(TICK_SECONDS * 1000, undefined, { signal });
    } catch (error) {
      if (!signal?.aborted) throw error;
    }
  }
}

export async function main(
  env: NodeJS.ProcessEnv = process.env, platform?: PlatformPorts,
): Promise<void> {
  const discovery = !platform && env.CUSTODIAN_DISCOVER_OFFERINGS === "true";
  if (!discovery) {
    platform ??= env.CUSTODIAN_PLATFORM_URL === undefined
      ? unwiredPlatformPorts()
      : createPlatformPorts(platformConfig(env));
    assertPortsWired(platform);
  }
  const adminUrl = env.BROKER_ADMIN_URL;
  const adminToken = env.BROKER_ADMIN_TOKEN;
  const directory = env[STATE_DIR_ENV];
  if (!adminUrl) throw new Error("custodian-broker-admin-url-absent");
  if (!adminToken) throw new Error("custodian-broker-admin-token-absent");
  if (!directory) throw new Error("custodian-state-dir-absent");

  const shared = {
    lane: new S3LaneClient(undefined, console.error),
    broker: new BrokerHttpRegistrar(adminUrl, adminToken),
    clock: { now: Date.now, sleep: (milliseconds: number) => setTimeout(milliseconds) },
  };
  const options = { upgradeEnabled: env.UPGRADE_ENABLED === "true", brokerMachineDomain: env.BROKER_MACHINE_DOMAIN };
  if (platform) {
    await runCustodian({ ...platform, ...shared, state: new FileStateStore(directory) }, options);
    return;
  }
  const config = operatorConfig(env);
  const http = new PlatformHttp(config.url, config.apiSecret);
  const legacyConfigured = [
    env.CUSTODIAN_ORGANIZATION_ID, env.CUSTODIAN_OFFERING_COMPONENT,
    env.CUSTODIAN_ANCHOR_PROJECT, env.CUSTODIAN_ANCHOR_PROJECT_ID,
  ].some(value => value !== undefined);
  const legacy = legacyConfigured || existsSync(join(directory, "state.json")) ? legacyScope(env) : undefined;
  const custodians = new OfferingCustodians(scope => {
    const ports = {
      ...createPlatformPorts({ ...config, ...scope }), ...shared,
      state: new FileStateStore(offeringDirectory(directory, scope, legacy)),
    };
    return async () => { await converge(ports, await readWorld(ports, options), console.error); };
  }, console.error, legacy);
  const roster = new OfferingRoster(directory, legacy);
  await roster.restore(custodians);
  let discovering = false;
  for (;;) {
    if (!discovering) {
      discovering = true;
      void discoverOfferings(http).then(scopes => roster.reconcile(custodians, scopes)).catch((error: unknown) => {
        console.error(error instanceof PortRefusal ? error.message : "custodian-discovery-retry");
      }).finally(() => { discovering = false; });
    }
    custodians.schedule();
    const stalled = custodians.stalled(Date.now(), OFFERING_STALL_SECONDS * 1000);
    if (stalled.length > 0) {
      console.error("custodian-offering-stalled:" + stalled.join(","));
      process.exit(70);
    }
    await setTimeout(TICK_SECONDS * 1000);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    console.error(error instanceof PortUnwired || error instanceof PortRefusal ? error.message : "custodian-startup-refused");
    process.exitCode = 1;
  });
}
