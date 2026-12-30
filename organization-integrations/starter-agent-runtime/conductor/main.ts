import { ActBridge } from "../bridge/bridge.ts";
import { SealedHarness } from "../harness/embodiment.ts";
import { startStarterCognition } from "../harness/starter-cognition.ts";
import { readCharge } from "./charge.ts";
import { Conductor } from "./conductor.ts";
import { InteriorStore } from "./interior.ts";
import { PlatformClient } from "./platform.ts";
import { serve } from "./serving.ts";

const EXIT_CHARGE_INCOMPLETE = 2;
const EXIT_UNACCOUNTED_FAULT = 1;
const SERVING_PORT = 8080;
const HARNESS_PORT = 3773;
const BRIDGE_PORT = 3774;
const STARTER_COGNITION_PORT = 3775;

const account = (line: string) => console.error(`${new Date().toISOString()} conductor: ${line}`);

async function main(): Promise<void> {
  const charged = readCharge(process.env);
  if (!charged.ok) {
    console.error("missing" in charged ? `missing charge: ${charged.missing.join(", ")}` : `unreadable charge: ${charged.unreadable}`);
    process.exit(EXIT_CHARGE_INCOMPLETE);
  }
  const { charge } = charged;
  const controller = new AbortController();
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => {
      account(`${signal} received, winding down`);
      controller.abort();
    });
  }
  process.on("uncaughtException", (error) => {
    account(`uncaught exception: ${error?.stack ?? String(error)}`);
    process.exit(EXIT_UNACCOUNTED_FAULT);
  });
  process.on("unhandledRejection", (reason) => {
    account(`unhandled rejection: ${reason instanceof Error ? reason.stack : String(reason)}`);
    process.exit(EXIT_UNACCOUNTED_FAULT);
  });
  account(`started pid=${process.pid}`);
  const store = await InteriorStore.open(charge.interiorFile, charge.standing, { log: account });
  const starterCognition = startStarterCognition(STARTER_COGNITION_PORT);
  const bridge = await ActBridge.start({ port: BRIDGE_PORT, log: account });
  const harness = new SealedHarness({
    ...charge.harness,
    port: HARNESS_PORT,
    starterCognitionUrl: starterCognition.url,
    ...(charge.openrouterWireModel ? { openrouterWireModel: charge.openrouterWireModel } : {}),
    log: account,
  });
  await harness.start();
  const conductor = new Conductor({ charge, client: new PlatformClient({ address: charge.address }), store, harness, bridge, log: account });
  const serving = serve({
    port: SERVING_PORT,
    standing: async () => ({ lastPendingOkAt: conductor.lastPendingOkAt, harnessHealthy: await harness.healthy() }),
  });
  await conductor.run(controller.signal);
  serving.stop();
  await harness.stop();
  await bridge.stop();
  await starterCognition.stop();
  account("stopped");
}

void main();
