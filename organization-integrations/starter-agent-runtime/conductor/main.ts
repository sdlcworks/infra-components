import { readFile } from "node:fs/promises";
import { readCharge } from "./charge.ts";
import { Conductor } from "./conductor.ts";
import { InteriorStore } from "./interior.ts";
import { PlatformClient } from "./platform.ts";
import { StandingSeed } from "./wire.ts";

const EXIT_CHARGE_INCOMPLETE = 2;
const EXIT_UNACCOUNTED_FAULT = 1;

const account = (line: string) => console.error(`${new Date().toISOString()} conductor: ${line}`);

async function main(): Promise<void> {
  const charged = readCharge(process.env);
  if (!charged.ok) {
    console.error(`missing charge: ${charged.missing.join(", ")}`);
    process.exit(EXIT_CHARGE_INCOMPLETE);
  }
  const { charge } = charged;
  const seed = StandingSeed.parse(JSON.parse(await readFile(charge.standingCredentialFile, "utf8")));
  const store = await InteriorStore.open(charge.interiorFile, seed, { log: account });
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
  await new Conductor({ charge, client: new PlatformClient({ address: charge.address }), store }).run(controller.signal);
  account("stopped");
}

void main();
