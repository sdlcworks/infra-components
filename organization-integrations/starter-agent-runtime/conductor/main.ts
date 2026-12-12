import { readFile } from "node:fs/promises";
import { readCharge } from "./charge.ts";
import { Conductor } from "./conductor.ts";
import { InteriorStore } from "./interior.ts";
import { PlatformClient } from "./platform.ts";
import { StandingSeed } from "./wire.ts";

const EXIT_CHARGE_INCOMPLETE = 2;

async function main(): Promise<void> {
  const charged = readCharge(process.env);
  if (!charged.ok) {
    console.error(`missing charge: ${charged.missing.join(", ")}`);
    process.exit(EXIT_CHARGE_INCOMPLETE);
  }
  const { charge } = charged;
  const seed = StandingSeed.parse(JSON.parse(await readFile(charge.standingCredentialFile, "utf8")));
  const store = await InteriorStore.open(charge.interiorFile, seed);
  const controller = new AbortController();
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => controller.abort());
  await new Conductor({ charge, client: new PlatformClient({ address: charge.address }), store }).run(controller.signal);
}

void main();
