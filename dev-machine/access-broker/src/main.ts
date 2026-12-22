import { PlatformAddressBook, EdgeCredential } from "./addresses.ts";
import { loadConfig } from "./config.ts";
import { discover } from "./discovery.ts";
import { PlatformOAuth } from "./registration.ts";
import { createPublicServer } from "./server.ts";

async function main(): Promise<void> {
  const config = loadConfig(process.env);
  const oauth = await PlatformOAuth.start(config);
  const credential = await EdgeCredential.load(
    config.edgeCredentialFile, config.stateDir, await discover(config.platformOrigin),
  );
  const addresses = new PlatformAddressBook(config.platformOrigin, credential);
  const server = createPublicServer(config, addresses, oauth);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(config.listenPort, () => {
      server.off("error", reject);
      resolve();
    });
  });
}

void main().catch((error: Error) => {
  console.error("machine-access-broker-start-refused", error.message);
  process.exitCode = 1;
});
