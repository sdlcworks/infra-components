import type { Server } from "node:http";
import { loadConfig } from "./config.ts";
import { createAdminServer, MachineRegistry } from "./machines.ts";
import { PlatformOAuth } from "./registration.ts";
import { createPublicServer } from "./server.ts";

async function listen(server: Server, port: number): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, () => {
      server.off("error", reject);
      resolve();
    });
  });
}

async function main(): Promise<void> {
  const config = loadConfig(process.env);
  const oauth = await PlatformOAuth.start(config);
  const machines = new MachineRegistry();
  const admin = createAdminServer(config, machines);
  await listen(admin, config.adminListenPort);
  try {
    await listen(createPublicServer(config, machines, oauth), config.listenPort);
  } catch (error) {
    admin.close();
    throw error;
  }
}

void main().catch((error: Error) => {
  console.error("machine-access-broker-start-refused", error.message);
  process.exitCode = 1;
});
